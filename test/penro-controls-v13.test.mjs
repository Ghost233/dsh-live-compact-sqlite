import assert from "node:assert/strict";
import { createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { CommandRuntime } from "@deepseek-ai/dsh-commands";
import { test } from "node:test";
import fs from "node:fs";
import { join } from "node:path";
import Engine from "../index.js";
import { owns } from "../penro-host.js";
import { outerCall, persist, setup } from "./helpers/hybrid.mjs";
import { bindStats, firstStepStatus, observeNativeStep, recordLocalCut, restoreStats } from "../penro-history.js";
import { readControls, changeControls, controlStatus, observePrompt } from "../penro-controls.js";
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

test("session counters survive real ingress, state eviction and a persisted log reopen", async t => {
  const x = await setup(t, { localCut: false });
  const run = await commands(x);
  x.begin();
  const callId = "call_01|fc_01";
  const raw = "large payload\n".repeat(14000);
  const exec = { agent: x.agent, name: "bash", arguments: { command: "pwd" }, callId, signal: x.signal };
  const out = await x.tools.ctx.waterfall("tools/post-execute", exec,
    { content: [{ type: "text", text: raw }], isError: false }, () => ({ kind: "accept" }));
  const preview = out.content[0].text;
  x.round(callId, preview);
  x.round("unrelated", preview); // Quoting another tool result is not a second archive.
  x.end();
  const read = async invoke => JSON.parse((await invoke("status")).text.slice("Live Compact ".length));
  const first = await read(run);
  assert.equal(first.offloads, 1);
  assert.ok(first.savedTokens > 0);
  x.engine.dropSessionState(x.session.id);
  const again = await Promise.all([read(run), read(run)]);
  for (const result of again) {
    assert.equal(result.offloads, 1);
    assert.equal(result.savedTokens, first.savedTokens);
  }
  if (x.engine.answeredRoute != null) {
    const storage = await persist(x);
    const reader = await storage.backend().open(x.session.id, "read");
    let saved;
    try { saved = { header: reader.header, inheritedEventCount: 0, ...await reader.read() }; }
    finally { await reader.close(); }
    const y = await setup(t, { localCut: false }, saved);
    const reopened = await read(await commands(y));
    assert.equal(reopened.offloads, 1);
    assert.equal(reopened.savedTokens, first.savedTokens);
  }
});

test("history is bounded to the session prefix and merged once while live usage advances", async () => {
  const prompt = (seq, inputTokens, cacheReadTokens) => ({ seq, type: "assistant/message",
    data: { usage: { inputTokens, cacheReadTokens } } });
  const events = [prompt(0, 9900, 1000), prompt(1, 50, 450), prompt(2, 600, undefined),
    { ...prompt(3, 9999, 1), data: { interrupted: true, usage: { inputTokens: 9999, cacheReadTokens: 1 } } }];
  let reads = 0, resolve;
  const session = { id: "child", inheritedEventCount: 1, seq: events.length, readEvents(start, end) {
    reads++;
    return new Promise(done => { resolve = () => done(events.slice(start, end)); });
  } };
  const state = { key: session.id };
  bindStats(state, session);
  assert.equal(reads, 0);
  const restore = () => restoreStats(state, session, {});
  const a = restore(), b = restore();
  const next = prompt(session.seq++, 400, 100);
  events.push(next);
  observePrompt(state, next);
  resolve();
  assert.ok(await a && await b && await restore());
  assert.equal(reads, 1);
  assert.deepEqual([state.cacheReads, state.promptTokens, state.peakTokens], [550, 1000, 600]);
  const reopened = { id: session.id, seq: 2, inheritedEventCount: 1, snapshotEvents: () => events.slice(0, 2) };
  bindStats(state, reopened);
  assert.ok(await restoreStats(state, reopened, {}));
  assert.deepEqual([state.cacheReads, state.promptTokens, state.peakTokens], [450, 500, 500]);
});

test("first-step cache joins a split admission once, never crossing a failed step or a rewritten surface", async () => {
  const at = { turn: 1, step: 1 };
  const user = kind => ({ type: "user/message", data: { kind }, surfaceOp: "append" });
  const start = [{ type: "turn/start", data: at }, { type: "step/start", data: at },
    user("agent-instructions"), user("skill-catalog")];
  const task = user("task");
  const reply = { type: "assistant/message", surfaceOp: "append",
    data: { ...at, usage: { inputTokens: 60, cacheReadTokens: 120, cacheWriteTokens: 20 } } };
  const retry = { type: "assistant/attempt", data: { ...at, usage: { inputTokens: 1, cacheReadTokens: 999 } } };
  const replace = { ...user("compact-checkpoint"), surfaceOp: { op: "replace", startSeq: 2, endSeq: 4 } };
  const expected = { state: "observed", instructions: true, skills: true, cacheReadTokens: 120, measuredPromptTokens: 200 };
  const unknown = { state: "unavailable" };
  for (const [middle, result] of [
    [[task, retry, reply], expected],
    [[task, retry, replace, reply], unknown],
    [[task, { ...reply, data: { ...reply.data, interrupted: true } }], unknown],
    [[reply], unknown], // A later task cannot complete an earlier response.
    [[task], unknown],
  ]) {
    const events = [...start, ...middle, { type: "step/end", data: at }, task,
      { ...reply, data: { ...reply.data, step: 2 } }].map((e, seq) => ({ ...e, seq }));
    for (let split = 0; split <= events.length; split++) {
      const session = { id: "split", header: { isSeeded: false }, seq: split, inheritedEventCount: 0,
        readEvents: async (from, to) => events.slice(from, to) };
      const state = { key: session.id };
      bindStats(state, session, data => data.kind);
      const loading = restoreStats(state, session, {});
      for (const event of events.slice(split)) {
        session.seq++;
        observePrompt(state, event, session);
      }
      assert.ok(await loading);
      assert.deepEqual(firstStepStatus(state), result, "history boundary " + split);
    }
  }
});

test("first-step cache keeps real misses, missing counters, callback gaps and different session objects distinct", () => {
  const state = { key: "s" };
  const fresh = () => {
    const session = { id: state.key, header: { isSeeded: false }, inheritedEventCount: 0, seq: 0 };
    bindStats(state, session, data => data.kind);
    return session;
  };
  const emit = (s, type, data) => observePrompt(state, { seq: s.seq++, type, data, surfaceOp: "append" }, s);
  const send = (s, usage) => {
    emit(s, "user/message", { kind: "agent-instructions" });
    emit(s, "user/message", { kind: "task" });
    emit(s, "assistant/message", { turn: 1, step: 1, usage });
    return firstStepStatus(state);
  };
  const old = fresh();
  assert.equal(send(old, { inputTokens: 120, cacheReadTokens: 0 }).cacheReadTokens, 0);
  const current = fresh();
  send(old, { inputTokens: 1, cacheReadTokens: 2 });
  assert.equal(firstStepStatus(state).state, "pending");
  current.seq++; // A missed callback while another engine owned the session.
  assert.equal(firstStepStatus(state).state, "unavailable");
  assert.equal(send(current, { inputTokens: 1, cacheReadTokens: 2 }).state, "unavailable");
  for (const [isSeeded, inheritedEventCount] of [[true, 0], [false, 7]]) {
    const session = { id: state.key, header: { isSeeded }, inheritedEventCount, seq: inheritedEventCount };
    bindStats(state, session, data => data.kind);
    assert.equal(send(session, { inputTokens: 1, cacheReadTokens: 2 }).state, "unavailable");
  }
  for (const usage of [undefined, { inputTokens: 100 }, { cacheReadTokens: 70 },
    { inputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: -5 },
    { inputTokens: Number.MAX_SAFE_INTEGER, cacheReadTokens: 1 }]) {
    const status = send(fresh(), usage);
    assert.equal(status.state, "observed");
    assert.equal(status.measuredPromptTokens, null);
    assert.equal(status.cacheReadTokens, null);
  }
});

test("cut totals stay separate for reopened sessions with the same ID during history recovery", async () => {
  let finish;
  const session = { id: "again", seq: 1, readEvents: () => new Promise(resolve => { finish = resolve; }) };
  const reopened = { id: session.id, seq: 0 };
  const reader = { key: session.id }, writer = { key: session.id }, other = { key: reopened.id };
  bindStats(reader, session);
  bindStats(writer, session);
  bindStats(other, reopened);
  const loads = [restoreStats(reader, session, {}), restoreStats(reader, session, {})];
  recordLocalCut(writer, session, 700);
  recordLocalCut(other, reopened, 900);
  finish([{ seq: 0, type: "step/end" }]);
  assert.deepEqual(await Promise.all(loads), [true, true]);
  assert.deepEqual([reader.localCutCount, reader.cutSavedTokens], [1, 700]);
  assert.deepEqual([other.localCutCount, other.cutSavedTokens], [1, 900]);
  assert.ok(await restoreStats(reader, session, {}));
  assert.equal(reader.localCutCount, 1);
});

test("only committed linked checkpoints count; incomplete pages never partially merge", async () => {
  const events = Array.from({ length: 1023 }, (_, seq) => ({ seq, type: "step/end" }));
  const replace = (kind, summary, local = false) => {
    const seq = events.length, compactionId = "c" + seq;
    events.push({ seq, type: summary ? "compaction/summary" : "compaction/prune", data: { compactionId,
      shadowedSeqs: [1], shadowedRange: { start: 1, end: 1 }, shadowedTokenCount: 150,
      ...(local ? { provider: "local", model: "spine-extract" } : {}) } });
    events.push({ seq: seq + 1, type: "user/message", surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 },
      sourceEventSeqs: summary ? [seq - 1, seq, 1] : [seq, 1], data: { source: { kind, compactionId, foldId: compactionId } } });
  };
  replace("spine-checkpoint", false); // Price and replacement fall on different pages.
  replace("spine-checkpoint", true, true);
  replace("spine-fold", false);
  replace("compact-checkpoint", true);
  replace("spine-checkpoint", false);
  events.at(-1).sourceEventSeqs = [0, 1];
  events.push({ seq: events.length, type: "compaction/summary", data: {} });
  events[2] = { seq: 2, type: "assistant/message", data: { usage: { inputTokens: 10, cacheReadTokens: 5 } } };
  let badPage = true;
  const session = { id: "a", seq: events.length, readEvents: async (from, to) =>
    from && badPage ? [] : events.slice(from, to) };
  const state = { key: "a", localCutCount: 1 };
  bindStats(state, session);
  const restore = () => restoreStats(state, session, { estimateMessage: () => 30 });
  assert.equal(await restore(), false);
  assert.equal(state.cacheReads, undefined);
  assert.equal(state.localCutCount, 1);
  badPage = false;
  assert.ok(await restore());
  assert.equal(state.cacheReads, 5);
  assert.deepEqual([state.localCutCount, state.cutSavedTokens, state.stageFoldCount, state.foldSavedTokens,
    state.nativeCompactions], [3, 240, 1, 120, 1]);
});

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
  assert.match((await run("status")).text, /"frozen": true/);
  assert.equal(x.controller().policy.settings.preset, "experimental");
  assert.equal((await run("unfreeze")).kind, "success");
  assert.ok((await ingress()).content);
  assert.equal((await run("preset vnext")).kind, "success");
  assert.equal(x.controller().policy.settings.preset, "latest");
  assert.deepEqual(readControls(x.session.id), { enabled: true, frozen: false, preset: "latest" });
});

test("preset inherit persists the absence of an override across eviction while keeping freeze", async t => {
  const x = await setup(t);
  const run = await commands(x);
  x.begin();
  x.engine.liveConfig.penroPreset = "paper-v1";
  assert.equal((await run("preset latest")).kind, "success");
  assert.equal(x.controller().policy.settings.preset, "latest");
  assert.equal((await run("freeze")).kind, "success");
  assert.equal((await run("preset inherit")).kind, "success");
  assert.equal(x.controller().policy.settings.preset, "paper-v1");
  assert.deepEqual(readControls(x.session.id), { enabled: true, frozen: true, preset: undefined });
  x.engine.sessionState.delete(x.session.id);
  const restored = await run("status");
  assert.match(restored.text, /"frozen": true/);
  assert.match(restored.text, /"preset": "paper-v1"/);
  assert.doesNotMatch(restored.text, /presetOverride|defaultPreset/);
  assert.equal((await run("preset inherit extra")).kind, "error");
});

test("per-session state resists sanitized ID collisions and failed writes", async t => {
  const x = await setup(t);
  const a = { key: "same.a" }, b = { key: "samea" };
  changeControls(a, null, "freeze");
  changeControls(b, null, "preset", "paper-v1");
  assert.equal(readControls(a.key).frozen, true);
  assert.deepEqual(readControls(b.key), { enabled: true, frozen: false, preset: "paper-v1" });
  const blocked = join(x.root, "blocked");
  fs.writeFileSync(blocked, "file");
  process.env.SPINE_SHADOW_DIR = blocked;
  assert.throws(() => changeControls(a, null, "unfreeze"));
  assert.equal(a.frozen, true);
});

test("status distinguishes L3 requests, policy decisions, notices and actual checkpoints", async t => {
  const x = await setup(t);
  const run = await commands(x);
  const report = async () => JSON.parse((await run("status")).text.slice("Live Compact ".length));
  x.begin();
  const empty = { requests: 0, evaluations: 0, notices: 0, submissions: 0, commits: 0 };
  x.llm.stream({ sessionId: x.session.id, messages: [] });
  assert.deepEqual((await report()).l3SinceAttach, empty);
  for (let i = 0; i < 3; i++) x.round("work" + i, "completed verification\n".repeat(600));
  x.end();
  x.begin("next phase");
  const opts = { contextWindow: 3000 };
  await run("freeze");
  assert.equal(x.notice(opts).messages.length, 0);
  await run("unfreeze");
  assert.deepEqual((await report()).l3SinceAttach, { ...empty, requests: 1 });
  const notice = x.notice(opts).messages.at(-1).content[0].text;
  assert.match(notice, /<live_compact_notice>/);
  const offered = { ...empty, requests: 2, evaluations: 1, notices: 1 };
  assert.deepEqual((await report()).l3SinceAttach, offered);
  const ids = [...x.controller().grant.spans.keys()];
  const outer = outerCall(x);
  const fold = changes => x.context({ action: "fold", changes }, outer.exec);
  await assert.rejects(fold([{ start_id: "no-such-group", text: "invalid" }]));
  assert.deepEqual((await report()).l3SinceAttach, { ...offered, submissions: 1 });
  await fold([{ start_id: ids[0], end_id: ids.at(-1), text: "Completed verification." }]);
  outer.finish();
  const done = await report();
  assert.deepEqual(done.l3SinceAttach, { ...offered, submissions: 2, commits: 1 });
  assert.equal(done.folds, 1);
  x.engine.dropSessionState(x.session.id);
  const restored = await report();
  assert.deepEqual(restored.l3SinceAttach, empty);
  assert.equal(restored.folds, 1);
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

async function dock(x) {
  const routes = new Map();
  x.ctx.provide("webServer", { register(def) {
    assert.equal(def.auth, "required");
    assert.equal(routes.has(def.path), false);
    routes.set(def.path, def);
    return () => routes.delete(def.path);
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...routes.keys()].sort(), ["action", "capacity", "status"].map(name => "/api/live-compact/" + name));
  async function request(action, preset, sessionId = x.session.id, principal = { kind: "owner" }) {
    const path = "/api/live-compact/" + (action ? "action" : "status");
    const req = { method: action ? "POST" : "GET", url: path + "?sessionId=" + sessionId,
      headers: { "content-type": "application/json" },
      async *[Symbol.asyncIterator]() { yield JSON.stringify({ sessionId, action, preset }); } };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await routes.get(path).handler(req, res, { principal });
    return res;
  }
  return { request, routes };
}

test("stored sessions keep a read-only dock without waking an agent or replaying history", async t => {
  const x = await setup(t);
  const { request } = await dock(x);
  const id = x.session.id;
  let active, reads = 0, snapshot = { header: { id, cwd: process.cwd() } };
  const host = x.engine.hostService.bind(x.engine);
  x.engine.hostService = key => key === "agents" ? { get: () => active } :
    key === "sessionPersistence" ? { stat: async () => { reads++; return snapshot; } } : host(key);
  x.engine.dropSessionState(id);
  assert.equal((await request(null, null, id, { kind: "guest" })).statusCode, 403);
  assert.equal((await request("freeze")).statusCode, 404);
  assert.equal(reads, 0);
  const stored = await request();
  assert.equal(stored.statusCode, 200);
  assert.deepEqual(stored.body, { sessionId: id, cold: true });
  assert.equal(x.engine.sessionState.has(id), false);
  const valid = snapshot;
  for (snapshot of [undefined, { header: { id } }, { header: { ...valid.header, id: "other" } },
    { header: { ...valid.header, origin: "subagent" } }, { ...valid, formatStatus: "migration-required" }]) {
    assert.equal((await request()).statusCode, 404);
  }
  snapshot = valid;
  x.engine.liveConfig = { showStatusPill: false };
  assert.equal((await request()).statusCode, 404);
  x.engine.liveConfig = {};
  active = x.agent;
  assert.equal((await request()).body.sessionTotals, true);
  active = undefined; // A weak reference may still point to the disposed agent.
  assert.equal((await request()).body.cold, true);
  assert.equal((await request("disable")).statusCode, 404);
  assert.equal(x.engine.stateFor(x.agent).enabled, true);
});

test("owner dock inspects direct children on demand, verifies both ends, and never activates a stored agent", async t => {
  const x = await setup(t, { firstStepPrefix: true });
  const { request } = await dock(x);
  const user = source => ({ type: "user/message", surfaceOp: "append", data: {
    role: "user", id: "sample", content: [{ type: "text", text: "private" }], source,
  } });
  const session = (id, cacheReadTokens, extra = {}) => {
    const header = { id, createdAt: 12, cwd: process.cwd(), isSeeded: false,
      ...(id === "parent" ? {} : { parentSession: "parent", origin: "subagent" }), ...extra };
    const events = [
      user({ kind: "skill-catalog", form: "catalog", entries: [{ name: "example", description: "private" }] }),
      user(id === "parent" ? { kind: "user" } : { kind: "agent-message", form: "relay", senderSessionId: "parent" }),
      { type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, usage: { inputTokens: 20, cacheReadTokens } } },
    ].map((e, seq) => ({ ...e, seq }));
    return { id, header, events, revision: "r1", seq: events.length, inheritedEventCount: 0,
      readEvents: async (from, to) => events.slice(from, to) };
  };
  const parent = session("parent", 0), child = session("c1", 80), live = session("c2", 0);
  const stored = new Map([parent, child, session("foreign", 999, { parentSession: "elsewhere" }),
    session("fork", 999, { isSeeded: true }), session("reused", 999, { createdAt: 23 }), session("missing", undefined),
    session("broken", 999)].map(s => [s.id, s]));
  function add(childId, mode = "continuable") {
    parent.events.push({ seq: parent.events.length, type: "subagent/catalog",
      data: { version: 3, childId, childCreatedAt: 12, mode, name: "agent" + parent.events.length, label: "private" } });
  }
  for (const id of ["c1", "c2", "c1", "foreign", "fork", "reused", "broken", "missing", "../other"]) add(id);
  add("external", "external");
  let opens = 0, closes = 0, lookups = 0;
  const storage = {
    stat: async id => { lookups++; return stored.get(id); },
    open: async (id, access) => {
      const item = stored.get(id);
      assert.equal(access, "read");
      opens++;
      return { header: item.header, inheritedEventCount: 0, read: async (from, length) => {
        if (id === "broken") throw Error("private");
        return { events: item.events.slice(from, from + length) };
      }, close: async () => { closes++; } };
    },
  };
  const host = x.engine.hostService.bind(x.engine);
  x.engine.hostService = key => key === "sessionPersistence" ? storage :
    key === "agents" ? new Map() : key === "sessions" ? new Map([["c2", live]]) : host(key);
  const get = (id, principal) => request(null, null, id, principal);
  assert.equal((await get("parent&details=1", { kind: "guest" })).statusCode, 403);
  assert.equal((await get("parent&details=0")).statusCode, 400);
  assert.equal((await get("parent&details=1&details=1")).statusCode, 400);
  assert.equal(lookups, 0);
  assert.equal((await get("c1")).body.storedChild, true);
  assert.equal((await get("parent")).body.inspectStored, true);
  assert.equal(opens, 0);
  const summary = (await get("parent&details=history")).body;
  assert.equal(summary.childCount, 7);
  assert.equal(summary.children, undefined);
  assert.equal(opens, 1, "opening the parent alone does not touch its children");
  const view = (await get("parent&details=1")).body;
  assert.equal(view.readOnly, true);
  assert.equal(view.childCount, 7);
  assert.equal(view.firstStepPrefix.cacheReadTokens, 0);
  assert.equal(view.measuredPromptTokens, 20);
  assert.deepEqual(view.children.map(r => r.state), ["observed", "observed", "unavailable", "inherited",
    "unavailable", "unavailable", "observed"]);
  assert.deepEqual(view.children.map(r => r.cacheReadTokens), [80, 0, undefined, undefined, undefined, undefined, null]);
  assert.doesNotMatch(JSON.stringify(view), /private|elsewhere|c1|999/);
  assert.equal(opens, 5);
  const single = (await get("c1&details=1")).body;
  assert.equal(single.readOnly, true);
  assert.equal(single.childCount, undefined);
  assert.equal(single.firstStepPrefix.cacheReadTokens, 80);
  child.events[2].data.usage.cacheReadTokens = 30;
  child.revision = "r2";
  assert.equal((await get("parent&details=1")).body.children[0].cacheReadTokens, 30);
  child.events.length = 4097;
  child.revision = "r3";
  const long = (await get("c1&details=1")).body;
  assert.equal(long.partial, true);
  assert.equal(long.firstStepPrefix.cacheReadTokens, 30);
  assert.equal(long.measuredPromptTokens, undefined);
  assert.equal(long.savedTokens, undefined);
  assert.equal(long.folds, undefined);
  const registered = (await get("parent&details=history")).body;
  assert.equal(registered.children, undefined);

  x.engine.liveConfig = { firstStepPrefix: true, showStatusPill: false };
  assert.equal((await get("parent&details=1")).statusCode, 404);
  assert.equal((await get("c1&details=1")).statusCode, 404);
  x.engine.liveConfig = { firstStepPrefix: true };
  assert.equal(opens, closes);
  assert.equal((await request("freeze", null, "c1")).statusCode, 404);
  assert.equal(x.engine.sessionState.has("c1"), false);
});

test("a large stable catalog does not force repeated opens or hide a changed child", async () => {
  const { prefixInspector } = await import("../penro-subagents.js");
  const inspector = prefixInspector(() => "task");
  const list = new Map(Array.from({ length: 160 }, (_, i) => [String(i), { id: String(i), createdAt: i }]));
  let opened = 0, closed = 0, active = 0, changed = false;
  const header = id => ({ id, origin: "subagent", parentSession: "p", createdAt: Number(id), isSeeded: false });
  const store = {
    async stat(id) { return { header: header(id), revision: id === "8" && changed ? "new" : "same" }; },
    async open(id, access) {
      assert.equal(access, "read");
      opened++;
      assert.ok(++active <= 3);
      return { header: header(id), inheritedEventCount: 0,
        async read() { return { events: [] }; }, async close() { active--; closed++; } };
    },
  };
  const engine = { hostService: key => key === "sessionPersistence" ? store : undefined };
  const read = async () => {
    const rows = await inspector.children(engine, "p", list);
    assert.ok(rows.length === 160 && rows.every(row => row.state === "pending"));
    assert.equal(closed, opened);
  };
  await read();
  await read();
  assert.equal(opened, 160);
  changed = true;
  await read();
  assert.equal(opened, 161);
});

test("a resident child outside this preset exposes only its own bounded, read-only receipts", async t => {
  const x = await setup(t, { firstStepPrefix: true });
  const { request } = await dock(x);
  const id = "child-cold-preset";
  const header = { id, origin: "subagent", parentSession: x.session.id, createdAt: 15,
    isSeeded: false, cwd: process.cwd() };
  const events = [
    { type: "user/message", data: { role: "user", id: "catalog", content: [{ type: "text", text: "private" }],
      source: { kind: "skill-catalog", form: "catalog",
      entries: [{ name: "example", description: "private" }] } } },
    { type: "user/message", data: { role: "user", id: "task", content: [{ type: "text", text: "private" }],
      source: { kind: "agent-message", form: "relay", senderSessionId: x.session.id } } },
    { type: "assistant/message", data: { turn: 1, step: 1, usage: { inputTokens: 20, cacheReadTokens: 80 } } },
  ].map((event, seq) => ({ ...event, seq, surfaceOp: "append" }));
  let reads = 0, end, wait;
  const session = { id, header, seq: events.length, inheritedEventCount: 0,
    async readEvents(from, to) { reads++; end = to; await wait; return events.slice(from, to); } };
  const agents = new Map([[id, { session, ctx: { get: () => ({}) } }]]);
  const sessions = new Map([[id, session]]);
  const host = x.engine.hostService.bind(x.engine);
  x.engine.hostService = key => key === "agents" ? agents : key === "sessions" ? sessions :
    key === "sessionPersistence" ? undefined : host(key);
  const get = () => request(null, null, id + "&details=1");
  assert.equal((await request(null, null, id, { kind: "guest" })).statusCode, 403);
  assert.equal((await request("freeze", null, id)).statusCode, 404);
  assert.equal((await request(null, null, id)).body.inspectStored, true);
  assert.equal(reads, 0);
  const view = (await get()).body;
  assert.equal(view.sessionId, id);
  assert.equal(view.readOnly, true);
  assert.equal(view.firstStepPrefix.cacheReadTokens, 80);
  assert.equal(view.measuredPromptTokens, 100);
  assert.equal(view.childCount, undefined);
  assert.doesNotMatch(JSON.stringify(view), /private|senderSessionId|parentSession|cwd/);
  assert.equal((await get()).body.cacheReadTokens, 80);
  assert.equal(reads, 1);
  assert.equal(x.engine.sessionState.has(id), false);
  agents.delete(id); // Session can remain resident longer than its Agent.
  while (events.length < 257) events.push({ seq: events.length, type: "turn/end" });
  session.seq = 5000;
  const partial = (await get()).body;
  assert.equal(partial.partial, true);
  assert.equal(partial.firstStepPrefix.cacheReadTokens, 80);
  assert.ok(end <= 257);
  assert.equal(partial.measuredPromptTokens, undefined);
  session.seq = 4;
  let finish;
  wait = new Promise(resolve => { finish = resolve; });
  const delay = get();
  sessions.set(id, { ...session, header: { ...header, createdAt: 16 } });
  finish();
  assert.equal((await delay).statusCode, 404);
  sessions.set(id, session);
  x.engine.liveConfig = { showStatusPill: false };
  assert.equal((await get()).statusCode, 404);
  x.engine.liveConfig = { firstStepPrefix: true };
  header.parentSession = id;
  assert.equal((await get()).statusCode, 404);
});

test("a live takeover wins a pending storage lookup, without taking controls from another engine", async t => {
  const x = await setup(t);
  const { request } = await dock(x);
  let active, finish;
  const host = x.engine.hostService.bind(x.engine);
  x.engine.hostService = key => key === "agents" ? { get: () => active } :
    key === "sessionPersistence" ? { stat: () => new Promise(resolve => { finish = resolve; }) } : host(key);
  const pending = request();
  active = x.agent;
  finish(undefined);
  assert.equal((await pending).body.sessionTotals, true);
  active = { ...x.agent, ctx: { get: () => ({}) } };
  assert.equal((await request()).statusCode, 404);
});

test("polls do not replay an unreadable prefix forever; explicit status can retry", async () => {
  let attempts = 0;
  const session = { id: "stored", seq: 1, readEvents: async () => ++attempts === 1 ? [] : [{ seq: 0 }] };
  const state = { key: session.id };
  bindStats(state, session);
  const poll = () => restoreStats(state, session, {}, null, { dock: true });
  assert.equal(await poll(), false);
  assert.equal(await poll(), false);
  assert.equal(attempts, 1);
  assert.equal(await restoreStats(state, session, {}), true);
  assert.equal(await poll(), true);
  assert.equal(attempts, 2);
});

test("large dock restores yield, share work, and merge live updates without blocking first paint", async t => {
  const x = await setup(t, { localCut: false });
  x.begin();
  for (let i = 0; i < 500; i++) x.round("long-" + i, "small");
  x.end();
  const { request } = await dock(x);
  x.engine.dropSessionState(x.session.id);
  const state = x.engine.stateFor(x.agent);
  const measure = x.meter.measure.bind(x.meter);
  const read = x.session.readEvents?.bind(x.session) ??
    ((from, to) => x.session.snapshotEvents().slice(from, to));
  let reads = 0, prices = 0, yielded = false;
  x.session.readEvents = (...args) => {
    if (++reads === 1) setImmediate(() => { yielded = true; });
    else assert.ok(yielded);
    return read(...args);
  };
  x.meter.measure = (...args) => { prices++; return measure(...args); };
  const [a, b] = await Promise.all([request(), request()]);
  assert.equal(a.body.restoring, true);
  assert.deepEqual(a.body, b.body);
  assert.equal(a.body.offloads, undefined);
  assert.equal(prices, 0);
  assert.equal(reads, 0);
  recordLocalCut(state, x.session, 198);
  assert.ok(await state.statsPrefix.pending);
  const done = (await request()).body;
  assert.ok(yielded);
  assert.equal(reads, Math.ceil(state.statsPrefix.end / 1024));
  assert.equal(done.sessionTotals, true);
  assert.equal(done.cuts, 1);
  assert.equal(done.savedByLayer.cuts, 198);
  const scanned = reads;
  await request();
  assert.equal(reads, scanned);
});

test("#193: native totals follow the Session across writers, polls and history replay", async t => {
  const x = await setup(t, { localCut: false });
  const run = await commands(x);
  const { request } = await dock(x);
  const scope = x.ctx.isolate("compaction");
  const writer = new Engine(scope, { auto: false, localCut: false });
  t.after(() => scope.fiber.dispose());
  await writer.answeredRoute;
  writer.engineFor = () => ({ engine: "cloud", source: "fixture" });
  writer.listedProviders = () => [{ id: "fixture", visibleModels: ["gpt-5.4"], baseURL: "https://offline.invalid" }];
  writer.providerLayers = writer.configurableProviders = writer.catalogProviders = () => [];
  writer.profilePatchText = () => "";
  x.llm.stream = async function* () {
    yield { type: "text-delta", index: 0, text: "Summary of completed task." };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  // The isolated writer owns its agent. Both agents share the same Session.
  const writerAgent = { ...x.agent, ctx: scope };
  const state = writer.stateFor(writerAgent);
  const check = async count => {
    const [web, slash] = await Promise.all([request(), run("status")]);
    assert.equal(web.body.sessionTotals, true);
    const status = JSON.parse(slash.text.slice("Live Compact ".length));
    assert.deepEqual([web.body.nativeCompactions, status.nativeCompactions, web.body.cuts], [count, count, 0]);
  };
  const attached = { key: x.session.id }, append = x.session.append.bind(x.session);
  t.mock.method(x.session, "append", (...args) => {
    const event = append(...args);
    if (event.data?.source?.kind === "compact-checkpoint") bindStats(attached, x.session);
    return event;
  });
  x.begin();
  await check(0);
  for (let i = 0; i < 2; i++) {
    const from = x.session.surface.nodes.length;
    const { seq: end } = x.round("official-" + i, "report line\n".repeat(1500));
    const start = x.session.surface.nodes[from];
    x.round("tail-" + i, "recent");
    x.end();
    x.begin("continue");
    await writer.compactRegion(start, end, writerAgent, x.signal);
    assert.equal(state.nativeCompactions, i + 1);
    await check(i + 1);
  }
  await check(2);
  assert.equal(await restoreStats(attached, x.session, x.meter), true);
  assert.equal(attached.nativeCompactions, 2);
  x.engine.dropSessionState(x.session.id);
  x.engine.stateFor(x.agent);
  await check(2);
});

test("dock and slash share live cut totals across engines on the same session (#157)", async t => {
  const x = await setup(t);
  const run = await commands(x);
  const { request } = await dock(x);
  const scope = x.ctx.isolate("compaction");
  const other = new Engine(scope, { auto: false, retainTokens: 100 });
  t.after(() => scope.fiber.dispose());
  await other.answeredRoute;
  other.engineFor = () => ({ engine: "cloud", source: "fixture" });
  other.stateFor(x.agent);
  assert.equal(owns(x.engine, x.agent), true);
  assert.equal(owns(other, x.agent), false);

  x.begin();
  const spans = Array.from({ length: 10 }, (_, i) => {
    const from = x.session.surface.nodes.length;
    const { seq: end } = x.round("cut-" + i, "stable response\n".repeat(550 + i));
    const seqs = x.session.surface.nodes.slice(from);
    const tokens = seqs.reduce((sum, seq) =>
      sum + x.meter.estimateMessage(x.session.deriveEventMessage(x.session.eventAt(seq))), 0);
    return { start: seqs[0], end, tokens, card: { ok: true, text: "Read completed" } };
  });
  x.round("remaining", "tail");
  x.end();
  x.capture();
  for (const event of x.session.snapshotEvents()) {
    other.noteEvent(x.session, event);
    if (event.type === "tool/result") other.captureOne(x.session, event);
  }
  other.captureSession(x.session);

  const check = async (cuts, saved) => {
    const [web, slash] = await Promise.all([request(), run("status")]);
    const status = JSON.parse(slash.text.slice("Live Compact ".length));
    assert.equal(web.body.sessionTotals, true);
    assert.deepEqual([web.body.cuts, status.cuts], [cuts, cuts]);
    assert.deepEqual([web.body.savedByLayer.cuts, web.body.savedTokens, status.savedTokens], [saved, saved, saved]);
  };
  await check(0, 0);
  const previous = x.agent.ctx;
  x.agent.ctx = scope;
  assert.equal(owns(other, x.agent), true);
  try {
    for (const span of spans.slice(0, 9)) await other.commitSelectedSpan(x.agent, span, x.signal);
  } finally {
    x.agent.ctx = previous;
  }
  const cards = () => x.session.snapshotEvents().filter(e => e.data?.source?.kind === "spine-checkpoint");
  const saved = () => cards().reduce((sum, e, i) => sum + spans[i].tokens - x.meter.estimateMessage(e.data), 0);
  assert.equal(cards().length, 9);
  assert.ok(saved() > 0);
  await check(9, saved());
  await x.engine.commitSelectedSpan(x.agent, spans[9], x.signal);
  assert.equal(cards().length, 10);
  await check(10, saved());
  await check(10, saved());
  x.engine.dropSessionState(x.session.id);
  x.engine.stateFor(x.agent);
  await check(10, saved());
});

test("authenticated dock and slash command share one live session and clean up routes", async t => {
  const x = await setup(t);
  x.begin();
  const run = await commands(x);
  const { request, routes } = await dock(x);
  assert.equal((await request("freeze", undefined, x.session.id, null)).statusCode, 401);
  assert.equal((await request("freeze", undefined, "unknown")).statusCode, 404);
  const initial = (await request()).body;
  assert.equal(initial.presetOverride, false);
  assert.equal(initial.defaultPreset, initial.preset);
  assert.equal(initial.sessionTotals, true);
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
  assert.match(receipt, /"frozen": true/);
  assert.doesNotMatch(receipt, /savedByLayer|measuredPromptTokens|cacheReadTokens/);
  await run("preset paper-v1");
  const pinned = (await request()).body;
  assert.equal(pinned.preset, "paper-v1");
  assert.equal(pinned.presetOverride, true);
  const inherited = (await request("preset", "inherit")).body;
  assert.equal(inherited.presetOverride, false);
  assert.equal(inherited.preset, initial.defaultPreset);
  assert.equal(inherited.frozen, pinned.frozen);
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

test("the first completed request after either native summary survives every replay boundary", async () => {
  const events = [];
  function append(type, data, options) {
    events.push({ seq: events.length, type, data, ...options });
  }
  const reply = (read, interrupted = false) => append("assistant/message", {
    interrupted, usage: { inputTokens: 9, cacheWriteTokens: 1, cacheReadTokens: read },
  }, { surfaceOp: "append" });
  const checkpoint = (kind, provider = "host", mismatch = false) => {
    const id = "c-" + events.length;
    append("compaction/start", { compactionId: id });
    append("compaction/summary", { compactionId: id, provider, model: provider === "local" ? "spine-extract" : "llm",
      shadowedSeqs: [0], shadowedRange: { start: 0, end: 0 }, usage: { inputTokens: 2, cacheReadTokens: 999 } });
    append("user/message", { source: { kind, compactionId: mismatch ? "wrong" : id } },
      { surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 }, sourceEventSeqs: [events.length - 2, events.length - 1, 0] });
  };
  const verify = async (expected, count) => {
    for (let split = 0; split <= events.length; split++) {
      const session = { id: "split", seq: split, inheritedEventCount: 0, eventAt: n => events[n],
        readEvents: async (from, to) => events.slice(from, to) };
      const state = { key: session.id };
      bindStats(state, session);
      const restoring = restoreStats(state, session, { estimateMessage: () => 1 });
      for (const event of events.slice(split)) {
        session.seq++;
        observeNativeStep(state, session, event);
      }
      assert.ok(await restoring);
      assert.deepEqual(state.statsPrefix.afterCompact, expected, "binding at event " + split);
      if (split === events.length) assert.equal(state.nativeCompactions, count);
    }
  };
  append("user/message", {}, { surfaceOp: "append" });
  checkpoint("compact-checkpoint");
  reply(0);
  await verify({ state: "observed", cacheReadTokens: 0, measuredPromptTokens: 10 }, 1);
  checkpoint("spine-checkpoint");
  reply(120, true);
  await verify({ state: "pending" }, 2);
  reply(90);
  checkpoint("spine-checkpoint", "local");
  reply(1);
  checkpoint("spine-checkpoint", "host", true);
  reply(2);
  await verify({ state: "observed", cacheReadTokens: 90, measuredPromptTokens: 100 }, 2);
  checkpoint("compact-checkpoint");
  reply(undefined);
  reply(50);
  await verify({ state: "observed", cacheReadTokens: null, measuredPromptTokens: null }, 3);
});

test("afterCompact recovers the first completed reply missed during stand-down", t => checkNativeGap(t, "reply"));
test("afterCompact immediately recovers a missed reply through turn/end", t => checkNativeGap(t, "turn"));
test("afterCompact immediately replaces 90% after a missed checkpoint through turn/end", t => checkNativeGap(t, "checkpoint"));

async function checkNativeGap(t, gap) {
  const x = await setup(t, { localCut: false, firstStepPrefix: true });
  const publish = (type, data, options) => x.ctx.emit("session/event", x.session, x.append(type, data, options));
  const reply = (step, cacheReadTokens) => publish("assistant/message", {
    turn: 1, step, stream: [], usage: { inputTokens: 10, cacheReadTokens },
    message: createAssistantMessage({ source: x.agent.options, content: [{ type: "text", text: "ok" }] }),
  }, { surfaceOp: "append" });
  const status = async () => {
    x.notice();
    return (await controlStatus(x.engine, x.agent, x.controller(), { dock: true })).afterCompact;
  };
  publish("user/message", createUserMessage({
    source: { kind: "user" }, content: [{ type: "text", text: "task" }],
  }), { surfaceOp: "append" });
  const checkpoint = start => {
    const seq = x.session.seq, compactionId = "native-" + seq;
    publish("compaction/start", { compactionId });
    publish("compaction/summary", { compactionId, provider: "host", model: "llm",
      shadowedSeqs: [start], shadowedRange: { start, end: start } });
    publish("user/message", createUserMessage({
      source: { kind: "compact-checkpoint", compactionId }, content: [{ type: "text", text: "summary" }],
    }), { surfaceOp: { op: "replace", startSeq: start, endSeq: start }, sourceEventSeqs: [seq, seq + 1, start] });
    return seq + 2;
  };
  const summary = checkpoint(0);
  assert.deepEqual(await status(), { state: "pending" });
  publish("step/start", { turn: 1, step: 1 });
  if (gap === "checkpoint") {
    reply(1, 90);
    publish("step/end", { turn: 1, step: 1 });
    assert.deepEqual(await status(), { state: "observed", cacheReadTokens: 90, measuredPromptTokens: 100 });
  }
  const down = t.mock.method(x.engine, "standDown", () => true);
  if (gap === "checkpoint") {
    checkpoint(summary);
    publish("step/start", { turn: 1, step: 2 });
  }
  const step = gap === "checkpoint" ? 2 : 1;
  reply(step, 0);
  if (gap === "reply") down.mock.restore();
  publish("step/end", { turn: 1, step });
  if (gap === "reply") {
    publish("step/start", { turn: 1, step: 2 });
    reply(2, 90);
  } else {
    publish("turn/end", { turn: 1, reason: { kind: "completed" } });
    down.mock.restore();
  }
  const live = await status();
  x.engine.dropSessionState(x.session.id);
  x.engine.stateFor(x.agent);
  const replayed = await status();
  assert.deepEqual(replayed, { state: "observed", cacheReadTokens: 0, measuredPromptTokens: 10 });
  assert.deepEqual(live, replayed);
}

test("afterCompact defers long gaps and never substitutes a reply across an unreadable event", async () => {
  const events = Array.from({ length: 2050 }, (_, seq) => ({ seq, type: "step/end" }));
  const reply = (seq, read) => ({ seq, type: "assistant/message", surfaceOp: "append",
    data: { usage: { inputTokens: 10, cacheReadTokens: read } } });
  events[1025] = reply(1025, 0);
  events[2049] = reply(2049, 90);
  let reads = 0, missing = true;
  const session = { id: "gap", seq: 0, eventAt(seq) {
    reads++;
    return missing && seq === 1025 ? undefined : events[seq];
  } };
  const state = { key: session.id };
  bindStats(state, session);
  state.statsPrefix.afterCompact = { state: "pending" };
  session.seq = events.length;
  observeNativeStep(state, session, events.at(-1));
  assert.equal(reads, 0, "a long ownership gap must not stall the event callback");
  assert.equal(await restoreStats(state, session, {}), false);
  assert.deepEqual(state.statsPrefix.afterCompact, { state: "pending" });
  missing = false;
  assert.equal(await restoreStats(state, session, {}), true);
  assert.deepEqual(state.statsPrefix.afterCompact, { state: "observed", cacheReadTokens: 0, measuredPromptTokens: 10 });
});

test("#190 tool and command agree about an external engine and leave state alone", async t => {
  const x = await setup(t);
  const run = await commands(x);
  const other = {};
  x.agent.ctx = { compaction: other };
  const state = t.mock.method(x.engine, "stateFor");
  await assert.rejects(x.context({ action: "find", queries: ["item"] }), /other-compaction-engine/);
  assert.match((await run("status")).text, /other-compaction-engine/);
  assert.equal(state.mock.callCount(), 0);
});

test("#218 subagent writes require a continuable child with a writable controller", async t => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const run = await commands(x);
  const controller = x.controller();
  const header = { ...x.session.header, id: x.session.id, origin: "subagent", parentSession: "parent" };
  Object.defineProperty(x.session, "header", { configurable: true, value: header });
  for (const mode of ["one-shot", "unknown", undefined, "continuable"]) {
    x.agent.subagent = { address: { mode, childSessionId: x.session.id, parentSessionId: "parent" } };
    controller.writable = mode !== "continuable";
    assert.equal((await run("freeze")).kind, "error");
    assert.ok(!controller.state.frozen);
  }
  controller.writable = true;
  assert.equal((await run("freeze")).kind, "success");
  assert.equal(controller.state.frozen, true);
});

test("#218 only a child's own continuable descriptor grants writes without an address", async t => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const run = await commands(x);
  const { session, engine } = x;
  const header = { ...session.header, id: session.id, origin: "subagent", parentSession: "parent" };
  Object.defineProperty(session, "header", { configurable: true, value: header });
  const host = engine.hostService.bind(engine);
  const identity = { mode: "continuable", seq: 0 };
  const projections = { getProjections: (s, keys) => s === session && keys.includes("subagent")
    ? { values: { subagent: identity } } : undefined };
  t.mock.method(engine, "hostService", name => name === "sessionProjections" ? projections : host(name));
  Object.defineProperty(session, "isOwnSeq", { configurable: true, value: seq => seq === 1 });
  assert.equal((await run("freeze")).kind, "error", "inherited descriptor");
  identity.seq = 1;
  identity.mode = "one-shot";
  assert.equal((await run("freeze")).kind, "error");
  x.agent.subagent = { address: { mode: "continuable", childSessionId: session.id, parentSessionId: "parent" } };
  assert.equal((await run("freeze")).kind, "error", "conflicting modes");
  delete x.agent.subagent;
  assert.ok(!x.controller().state.frozen);
  identity.mode = "continuable";
  assert.equal((await run("freeze")).kind, "success");
  assert.equal(x.controller().state.frozen, true);
});
