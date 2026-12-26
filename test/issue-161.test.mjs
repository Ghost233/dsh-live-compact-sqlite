import assert from "node:assert/strict";
import test from "node:test";
import Engine from "../index.js";
import Entry from "../shell.js";
import { engineConfig, hybridSettings } from "../settings.js";
import { readControls } from "../penro-controls.js";
import { archive } from "../penro-vault.js";
import { setup } from "./helpers/hybrid.mjs";

async function controls(x) {
  let run;
  const routes = new Map();
  x.ctx.provide("commands", { register(def) {
    run = rawInput => def.handler({ agent: x.agent, rawInput });
    return () => {};
  } });
  x.ctx.provide("webServer", { register(def) {
    routes.set(def.path, def);
    return () => routes.delete(def.path);
  } });
  await new Promise(resolve => setImmediate(resolve));
  const web = async action => {
    const sessionId = x.session.id;
    const path = "/api/live-compact/" + (action ? "action" : "status");
    const req = { url: path + "?sessionId=" + sessionId, method: action ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      async *[Symbol.asyncIterator]() { yield JSON.stringify({ sessionId, action }); } };
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text); } };
    await routes.get(path).handler(req, res, { principal: { kind: "owner" } });
    assert.equal(res.statusCode, 200);
    return res.body;
  };
  return { run, web };
}

function ingress(x, callId) {
  const exec = { agent: x.agent, callId, name: "bash", signal: x.signal, arguments: { command: "pwd" } };
  const result = { content: [{ type: "text", text: "large output\n".repeat(18000) }] };
  return x.tools.ctx.waterfall("tools/post-execute", exec, result, () => ({ kind: "accept" }));
}

test("#161 hidden status pill is a volatile display setting independent of compaction and commands", async t => {
  assert.equal(hybridSettings({}).showStatusPill, true);
  assert.equal(hybridSettings(Entry.Config({ showStatusPill: false })).showStatusPill, false);
  assert.equal(Entry.Config.dict.showStatusPill.meta.volatile, true);
  assert.ok(!("showStatusPill" in engineConfig({ showStatusPill: false })));
  const x = await setup(t, { showStatusPill: false });
  x.begin();
  const { run, web } = await controls(x);
  assert.equal((await web()).showStatusPill, false);
  assert.equal((await run("status")).kind, "success");
  assert.ok((await ingress(x, "visible-output")).content);
});

test("#161 disable invalidates grants and bypasses all layers while preserving read/find and native history", async t => {
  const x = await setup(t);
  const { run, web } = await controls(x);
  x.begin();
  for (let i = 0; i < 4; i++) x.round("log" + i, "useful evidence\n".repeat(1000));
  x.end();
  x.begin("continue");
  const urgent = { contextWindow: 3000 };
  assert.ok(x.notice(urgent).messages.length);
  const state = x.engine.stateFor(x.agent);
  const abort = state.maintenanceAbort = new AbortController();
  archive(x.engine, x.agent, "ingress:proof", "original output");
  const before = x.session.snapshotEvents();
  assert.equal((await run("disable extra")).kind, "error");
  assert.match((await run("disable")).text, /"enabled": false/);
  assert.ok(abort.signal.aborted);
  assert.equal(state.penro.grant, null);
  assert.equal((await web()).enabled, false);
  assert.equal((await ingress(x, "large")).content, undefined);
  assert.equal(await x.engine.tryMidTurnCut({ agent: x.agent, signal: x.signal }), false);
  assert.equal(await x.engine.runTurnStoppingMaintenance(x.agent, x.signal, 2), false);
  assert.equal(x.engine.scheduleTurnEndMaintenance(x.agent, x.session.seq), false);
  assert.equal(await x.engine.finishTurn(x.agent), false);
  assert.equal(await x.engine.commitSelectedSpan(x.agent, {}), false);
  assert.deepEqual(x.notice(urgent).messages, []);
  await assert.rejects(x.context({ action: "fold", changes: [] }), /disabled/);
  assert.equal((await x.context({ action: "read", target: "ingress:proof" })).lines[0].text, "original output");
  assert.ok((await x.context({ action: "find", queries: ["useful evidence"] })).matches.length);
  assert.deepEqual(x.session.snapshotEvents(), before);
  assert.equal((await run("preset paper-v1")).kind, "success");
  await run("freeze");
  x.engine.dropSessionState(x.session.id);
  assert.deepEqual(readControls(x.session.id), { enabled: false, frozen: true, preset: "paper-v1" });
  assert.match((await run("status")).text, /"enabled": false/);
  assert.equal((await web("enable")).frozen, true);
  assert.equal((await ingress(x, "still-frozen")).content, undefined);
  await run("unfreeze");
  assert.ok((await ingress(x, "active")).content);
  assert.ok(x.notice(urgent).messages.length);
  assert.equal((await web("disable")).enabled, false);
  assert.match((await run("enable")).text, /"enabled": true/);
  assert.equal(readControls(x.session.id).enabled, true);
});

test("#161 disable also stops sibling engines but leaves other sessions alone", async t => {
  const x = await setup(t);
  const { run } = await controls(x);
  const scope = x.ctx.isolate("compaction");
  const sibling = new Engine(scope, { auto: false });
  t.after(() => scope.fiber.dispose());
  const other = sibling.stateFor({ session: { id: "other", seq: 0 } });
  const state = sibling.stateFor(x.agent);
  const abort = state.maintenanceAbort = new AbortController();
  await run("disable");
  assert.equal(state.enabled, false);
  assert.ok(abort.signal.aborted);
  assert.equal(await sibling.commitSelectedSpan(x.agent, {}), false);
  assert.equal(other.enabled, true);
  await run("enable");
  assert.equal(state.enabled, true);
});
