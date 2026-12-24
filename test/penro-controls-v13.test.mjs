import assert from "node:assert/strict";
import { CommandRuntime } from "@deepseek-ai/dsh-commands";
import { test } from "node:test";
import fs from "node:fs";
import { join } from "node:path";
import { setup } from "./helpers/hybrid.mjs";
import { readControls, changeControls, observePrompt } from "../penro-controls.js";
import { hybridSettings, engineConfig } from "../settings.js";
import { resolveEngine } from "../plan.js";

test("volatile Penro settings and engine alias preserve explicit configuration precedence", () => {
  const env = { SPINE_PENRO_PRESET: "experimental", PENRO_PRESET: "paper-v1", SPINE_ACTIVE_WORK_HYSTERESIS: "3.5" };
  const config = { penroPreset: { get: () => "vnext" }, activeWorkHysteresis: { get: () => 1.25 } };
  assert.equal(hybridSettings(config, env).penroPreset, "latest");
  assert.equal(hybridSettings(config, env).activeWorkHysteresis, 1.25);
  assert.equal(hybridSettings({}, env).penroPreset, "experimental");
  assert.equal(hybridSettings({}, env).activeWorkHysteresis, 3.5);
  assert.equal(hybridSettings({}, { PENRO_PRESET: "paper-v1" }).penroPreset, "paper-v1");
  for (const n of ["-1", "0", "Infinity", "NaN"]) {
    assert.equal(hybridSettings({}, { SPINE_ACTIVE_WORK_HYSTERESIS: n }).activeWorkHysteresis, 2);
  }
  for (const key of Object.keys(config)) assert.ok(!(key in engineConfig(config, env)));
  const alias = { SPINE_ENGINE_MODE: "CLOUD" };
  assert.deepEqual(resolveEngine({ env: alias }), { engine: "cloud", source: "env" });
  assert.equal(resolveEngine({ env: { ...alias, SPINE_ENGINE: "local" } }).engine, "local");
  assert.equal(resolveEngine({ env: alias, engineMode: "local" }).source, "config");
});

async function commands(x) {
  let command;
  x.ctx.provide("commands", { register(def) {
    assert.equal(def.name, "live-compact");
    command = def;
    return () => { command = undefined; };
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(command, "late commands service was not bound");
  return async (rawInput, agent = x.agent) => command.handler({ agent, rawInput });
}

test("slash controls survive state eviction, preserve history and block all three layers during freeze", async t => {
  const x = await setup(t);
  const run = await commands(x);
  x.begin();
  x.round("existing");
  x.end();
  const before = x.session.snapshotEvents();
  assert.equal((await run("preset wrong")).kind, "error");
  assert.equal((await run("freeze extra")).kind, "error");
  assert.equal((await run("status", null)).kind, "error");
  assert.equal((await run("preset experimental")).kind, "success");
  assert.equal(x.controller().policy.settings.preset, "experimental");
  const state = x.engine.stateFor(x.agent);
  const abort = state.maintenanceAbort = new AbortController();
  assert.equal((await run("freeze")).kind, "success");
  assert.equal(abort.signal.aborted, true);
  assert.equal(await x.engine.finishTurn(x.agent), false);
  assert.equal(await x.engine.commitSelectedSpan(x.agent, {}), false);
  assert.equal((await x.notice({ contextWindow: 256 })).messages.length, 0);
  await assert.rejects(x.context({ action: "fold", changes: [{ start_id: "x1", text: null }] }), /frozen/i);
  const exec = { agent: x.agent, callId: "large", name: "shell", signal: x.signal, arguments: { command: "pwd" } };
  const result = { content: [{ type: "text", text: "large output\n".repeat(15000) }] };
  const ingress = () => x.ctx.waterfall("tools/post-execute", exec, result, () => ({ kind: "accept" }));
  assert.equal((await ingress()).content, undefined);
  assert.deepEqual(x.session.snapshotEvents(), before);
  x.engine.sessionState.delete(x.session.id);
  assert.match((await run("status")).text, /"frozen":true/);
  assert.equal(x.controller().policy.settings.preset, "experimental");
  assert.equal((await run("unfreeze")).kind, "success");
  assert.ok((await ingress()).content);
  assert.equal((await run("preset vnext")).kind, "success");
  assert.equal(x.controller().policy.settings.preset, "latest");
  assert.deepEqual(readControls(x.session.id), { frozen: false, preset: "latest" });
});

test("per-session state resists sanitized ID collisions and failed writes", async t => {
  const x = await setup(t);
  const a = { key: "same.a" }, b = { key: "samea" };
  changeControls(a, null, "freeze");
  changeControls(b, null, "preset", "paper-v1");
  assert.equal(readControls(a.key).frozen, true);
  assert.deepEqual(readControls(b.key), { frozen: false, preset: "paper-v1" });
  const blocked = join(x.root, "blocked");
  fs.writeFileSync(blocked, "file");
  process.env.SPINE_SHADOW_DIR = blocked;
  assert.throws(() => changeControls(a, null, "unfreeze"));
  assert.equal(a.frozen, true);
});

test("status combines real prompt counters and does not leak other sessions", async t => {
  const x = await setup(t);
  x.begin();
  const run = await commands(x);
  const state = x.engine.stateFor(x.agent);
  const status = async () => JSON.parse((await run("status")).text.slice("Live Compact ".length));
  assert.equal((await status()).cacheHitRate, null);
  for (const [inputTokens, cacheReadTokens, cacheWriteTokens] of [[250, 500, 250], [1000, 0, 0]]) {
    observePrompt(state, { type: "assistant/message", data: { usage: { inputTokens, cacheReadTokens, cacheWriteTokens } } });
  }
  assert.equal((await status()).cacheHitRate, 0.25);
  assert.ok((await status()).peakTokens >= 1000);
  assert.ok((await status()).activeTokens > 0);
  const peer = x.ctx.plugin({ name: "penro-loop", apply() {} });
  await peer.await();
  assert.equal((await run("freeze")).kind, "error");
  assert.equal(state.frozen, false);
  await peer.dispose();
  assert.equal((await run("status")).kind, "success");
});

test("authenticated dock and slash command share one live session and clean up routes", async t => {
  const x = await setup(t);
  x.begin();
  const run = await commands(x);
  const routes = new Map();
  x.ctx.provide("webServer", { register(def) {
    assert.equal(def.auth, "required");
    assert.equal(routes.has(def.path), false);
    routes.set(def.path, def);
    return () => routes.delete(def.path);
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(routes.size, 2);
  async function request(action, preset, sessionId = x.session.id, principal = { kind: "owner" }) {
    const path = "/api/live-compact/" + (action ? "action" : "status");
    const req = { method: action ? "POST" : "GET", url: path + "?sessionId=" + sessionId,
      headers: { "content-type": "application/json" },
      async *[Symbol.asyncIterator]() { yield JSON.stringify({ sessionId, action, preset }); } };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await routes.get(path).handler(req, res, { principal });
    return res;
  }
  assert.equal((await request("freeze", undefined, x.session.id, null)).statusCode, 401);
  assert.equal((await request("freeze", undefined, "unknown")).statusCode, 404);
  const initial = (await request()).body;
  assert.equal(initial.frozen, false);
  assert.equal(initial.cacheReadTokens, null);
  assert.equal(initial.measuredPromptTokens, null);
  const state = x.engine.stateFor(x.agent);
  Object.assign(state, { ingressSavedTokens: 1200, cutSavedTokens: 450, foldSavedTokens: 2100 });
  for (const usage of [{ inputTokens: 400 }, { inputTokens: 60, cacheReadTokens: 120, cacheWriteTokens: 20 },
    { inputTokens: 100, cacheReadTokens: 0 }]) {
    observePrompt(state, { type: "assistant/message", data: { usage } });
  }
  const measured = (await request()).body;
  assert.equal(measured.cacheReadTokens, 120);
  assert.equal(measured.measuredPromptTokens, 300);
  assert.equal(measured.cacheHitRate, 0.4);
  assert.deepEqual(measured.savedByLayer, { offloads: 1200, cuts: 450, folds: 2100 });
  assert.equal(measured.savedTokens, 3750);
  const frozen = (await request("freeze")).body;
  assert.equal(frozen.frozen, true);
  assert.deepEqual(frozen.savedByLayer, measured.savedByLayer);
  const receipt = (await run("status")).text;
  assert.match(receipt, /"frozen":true/);
  assert.doesNotMatch(receipt, /savedByLayer|measuredPromptTokens|cacheReadTokens/);
  await run("preset paper-v1");
  assert.equal((await request()).body.preset, "paper-v1");
  await run("unfreeze");
  assert.equal((await request("preset", "experimental")).body.frozen, false);
  assert.match((await run("status")).text, /experimental/);
  x.engine.removeControls();
  assert.equal(routes.size, 0);
});

test("a late native CommandRuntime is initialized before slash registration", async t => {
  const x = await setup(t);
  x.begin();
  const runtime = new CommandRuntime(x.ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.list(x.agent).filter(d => d.name === "live-compact").length, 1);
  const command = runtime.find(x.agent, "live-compact");
  const result = await command.handler({ agent: x.agent, rawInput: "freeze" });
  assert.equal(result.kind, "success");
  assert.equal(x.engine.stateFor(x.agent).frozen, true);
  x.engine.removeControls();
  assert.equal(runtime.find(x.agent, "live-compact"), undefined);
});

test("freezing during capture catch-up leaves no waiting flag or scheduled retry", async t => {
  const x = await setup(t);
  const state = x.engine.stateFor(x.agent);
  state.pendingMaintenance = state.warming = true;
  changeControls(state, x.agent, "freeze");
  x.engine.finishCaptureCatchup({ agent: x.agent, key: state.key, resolve() {}, maintenanceRequested: true });
  assert.equal(state.warming, false);
  assert.equal(state.pendingMaintenance, false);
  assert.ok(!state.retryScheduled);
  changeControls(state, x.agent, "unfreeze");
  assert.equal(state.frozen, false);
});
