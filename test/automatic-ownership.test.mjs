import assert from "node:assert/strict";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Spine from "../index.js";
import { usesWindowPressure } from "../adapter.js";
import { createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { setup } from "./helpers/hybrid.mjs";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { rewritePresetConfig } from "../gate.js";
import Entry from "../shell.js";
import { owns, ownsAutomatic } from "../penro-host.js";

// A 262k window, a 128k output reservation and 65,536 default headroom.
// Keep the trigger expectations independent of the plugin's calculations.
const windowPressure = usesWindowPressure();
const [baseLine, protectedLine, adjustedRoom] = windowPressure
  ? [196464, 209600, 21846] : [68464, 113900, 20100];

const mini = { provider: "minimax-cn", model: "MiniMax-M4", maxTokens: 32000 };
const reasoningRoute = { provider: "openai", model: "reasoning-model", maxTokens: 128000 };
const policy = { provider: mini.provider, model: mini.model,
  summarizationProvider: "deepseek-official", summarizationModel: "deepseek-flash" };
const preset = { thresholdRatio: 0.9, headroomTokens: 0, maxTokens: 16000,
  retainRatio: 0.12, modelPolicies: [policy] };

function decisions() {
  const file = join(process.env.SPINE_SHADOW_DIR, "spine-decisions.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
}

// Real Cordis listeners, DSH Session, range selection, summary assembly and
// replacement. Only route capacity, token prices and the provider are fixtures.
async function fixture(t, config = {}, route = reasoningRoute, window = 262000, seed) {
  const x = await setup(t, { auto: true, appendOnlyReasoningGuard: "on", ...config });
  const { agent, session, ctx, engine, meter, llm, signal } = x;
  const calls = [], warnings = [];
  ctx.logger.warn = message => warnings.push(message);
  Object.assign(agent.options, route);
  agent.status = "running";
  agent.inbox = { nextStep: [], nextTurn: [] };
  if (seed) seed(x);
  else x.begin();
  x.append("request/context", { provider: route.provider, model: route.model, contextWindow: window });
  if (!seed) for (let i = 1; i <= 4; i++) x.round("step-" + i, "useful output\n".repeat(200));
  let total = 69000;
  const generation = session.surface.replaceGeneration;
  const measure = meter.measure.bind(meter);
  meter.measure = (s, ...args) => {
    const result = measure(s, ...args);
    if (s !== session || s.surface.replaceGeneration !== generation) return result;
    const each = Math.floor(total / result.nodes.length);
    const nodes = result.nodes.map((node, i) => ({ ...node, tokens: each + (i ? 0 : total % result.nodes.length) }));
    return { ...result, nodes, totalTokens: total, surfaceTokens: total };
  };
  llm.resolveModelInfo = async () => ({ context: { contextWindow: window } });
  llm.stream = async function* (options) {
    calls.push(options);
    yield { type: "text-delta", index: 0, text: "Completed the first phase and preserved the request." };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const price = tokens => { total = tokens; };
  const pressure = (tokens, trigger = "pressure") => {
    price(tokens);
    return engine.compactIfNeeded(agent, trigger, signal);
  };
  const step = (tokens, extra = {}) => {
    price(tokens);
    return ctx.waterfall("agent/pre-step", { agent, signal, turn: 1, step: 5, modelSelection: route, messages: [], ...extra },
      async () => ({ kind: "enter" }));
  };
  return { ...x, calls, warnings, pressure, step };
}

test("#195 only the isolated engine prices and summarizes a scoped preset", async t => {
  const row = { name: "@deepseek-ai/dsh-compaction-basic", id: "compaction-basic", config: preset };
  const group = { group: true, isolate: { compaction: true } };
  const [entry] = rewritePresetConfig([row], true, Entry.Config({ takeoverPresets: true }), group);
  assert.equal(entry.name, "dsh-live-compact");
  const x = await fixture(t, { ...entry.config, retainTokens: undefined, appendOnlyReasoningGuard: "off" }, mini, 320000);
  const { ctx, engine, agent, session, calls, step, warnings } = x;
  const root = new Spine(ctx, { takeoverPresets: true });
  await root.answeredRoute;
  assert.deepEqual([root.config.thresholdRatio, root.config.headroomTokens, root.config.maxTokens], [0.8, 65536, 65536]);
  assert.equal(root.config.modelPolicies.length, 0);
  const original = Symbol.for("cordis.original");
  agent.ctx = { get: name => name === "agentPresets" ? {
    serviceFor: (a, key) => a === agent && key === "compaction" ? { [original]: engine } : undefined,
  } : name === "compaction" ? root : ctx.get(name) };
  ctx.emit("agent/created", { agent });
  ctx.emit("session/event", session, session.eventAt(session.seq - 1));
  assert.equal(root.sessionState.size, 0);
  t.mock.method(root, "waitForMaintenance", () => assert.fail("global listener ran"));
  const ownerCheck = t.mock.method(engine, "compactIfNeeded");
  const rootCheck = t.mock.method(root, "compactIfNeeded");
  assert.equal((await step(225000)).kind, "enter");
  assert.equal(calls.length, 0);
  assert.equal(ownerCheck.mock.callCount(), 1);
  assert.equal(rootCheck.mock.callCount(), 0);
  const records = decisions().filter(row => row.phase === "engine");
  assert.equal(records.length, 1, JSON.stringify(warnings));
  assert.deepEqual([records[0].thresholdRatio, records[0].headroomTokens, records[0].maxTokens], [0.9, 0, 16000]);
  assert.equal(records[0].thresholdTokens, 288000);
  assert.equal((await step(289000)).kind, "enter");
  assert.equal(calls.length, 1, JSON.stringify(warnings));
  assert.equal(ownerCheck.mock.callCount(), 2);
  assert.equal(rootCheck.mock.callCount(), 0);
  const summaries = session.snapshotEvents().filter(e => e.type === "compaction/summary");
  assert.equal(summaries.length, 1, JSON.stringify(warnings));
  const summary = summaries[0].data;
  assert.deepEqual([summary.maxTokens, summary.provider, summary.model], [16000, "deepseek-official", "deepseek-flash"]);
  assert.equal(decisions().filter(row => row.phase === "engine").length, 1);
  assert.equal(root.sessionState.size, 0);
  assert.equal(engine.stateFor(agent).nativeCompactions, 1);
});

test("#190 foreign engines keep all automatic hooks, including overflow and switch", async t => {
  const { agent, engine, session, ctx, step, signal, calls } = await fixture(t);
  const foreign = {};
  agent.ctx = { compaction: foreign };
  engine.dropSessionState(session.id);
  const track = t.mock.method(engine, "noteEvent");
  ctx.emit("agent/created", { agent });
  ctx.emit("agent/status", { agent, status: "idle" });
  ctx.emit("session/event", session, session.eventAt(session.seq - 1));
  await ctx.parallel("agent/turn-stopping", { agent, signal, turn: 1 });
  await step(250000, { modelSelection: mini });
  const failure = { code: "CONTEXT_WINDOW_EXCEEDED" };
  for (const event of ["agent/request-error", "agent/request-finish", "agent/step-failed"]) {
    const result = await ctx.waterfall(event, { agent, signal, failure, reason: { kind: "error", failure } }, () => "peer");
    assert.equal(result, "peer");
  }
  assert.equal(engine.overflowAgents?.has(session), false);
  assert.equal(engine.overflowRetries?.has(agent), false);
  assert.equal(await engine.compactIfNeeded(agent, "context-overflow", signal), null);
  assert.equal(await engine.compactPressure(agent, { config: mini }, signal, true), null);
  assert.equal(track.mock.callCount(), 0);
  assert.equal(engine.sessionState.size, 0);
  assert.equal(calls.length, 0);
});

// Keep a large recent message outside the selected prefix. Appending small
// tool results changes session.seq, but not the work sent for summarization.
async function unchangedPrefix(t, config = {}) {
  const caps = BasicCompactionEngine.Config.dict.maxPressureFailures ? { maxPressureFailures: 6, retainTail: true } : {};
  const x = await setup(t, { auto: true, appendOnlyReasoningGuard: "on", retainTokens: 8192, ...caps, ...config });
  const { agent, llm, session, engine, signal } = x;
  const route = { ...reasoningRoute, maxTokens: 32000 };
  // The host may finish loading its provider catalog between pressure checks.
  // Keep this fixture stable unless the endpoint-change test overrides it.
  engine.providerRoute = (_, target) => ({ ...target, baseURL: "https://fixture.invalid" });
  agent.model = { current: () => undefined };
  Object.assign(agent.options, route);
  agent.status = "running";
  agent.inbox = { nextStep: [], nextTurn: [] };
  const context = { ...route, contextWindow: 146000 };
  llm.resolveModelInfo = async () => ({ context });
  const calls = [];
  llm.stream = async function* (options) {
    calls.push(options.maxTokens);
    yield { type: "text-delta", index: 0, text: "test".repeat(11000) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  x.begin();
  x.round("prior", "test".repeat(10000));
  // 0.4 keeps tool replies unread until the next assistant answer. Give
  // every host the same fully answered prefix before testing tail growth.
  const pair = x.nextStep();
  x.append("step/start", pair);
  x.append("assistant/message", { ...pair, stream: [], message: createAssistantMessage({
    source: route, content: [{ type: "text", text: "Noted." }],
  }) }, { surfaceOp: "append" });
  x.append("step/end", pair);
  x.end();
  x.begin("test".repeat(107000));
  x.append("request/context", context);
  const pressure = (trigger = "pressure") => engine.compactIfNeeded(agent, trigger, signal);
  return { ...x, calls, pressure, route, context, starts: () =>
    session.snapshotEvents().filter(event => event.type === "compaction/start").length };
}

test("no-shrink: a rejected prefix is not sent again on each step and the hold expires", async t => {
  const x = await unchangedPrefix(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const before = x.session.surface.replaceGeneration;
  await assert.rejects(x.pressure(), /summary is not smaller/);
  for (let i = 1; i <= 4; i++) {
    x.round("small-" + i, "test".repeat(1000));
    assert.equal(await x.pressure(), null);
  }
  now += 29999;
  assert.equal(await x.pressure(), null);
  assert.equal(x.calls.length, 1);
  assert.equal(x.starts(), 1, "no duplicate transaction or archive for the same rejected prefix");
  assert.equal(x.session.surface.replaceGeneration, before);
  const records = decisions().filter(row => row.reason === "pressure-no-shrink");
  assert.equal(records.length, 1, "skips must not extend the original deadline");
  assert.equal(records[0].retryNotBefore, new Date(now + 1).toISOString());
  now++;
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(x.calls.length, 2);
});

test("no-shrink: Thunder holds the same dispatch, not a changed mode or prefix", async t => {
  const prior = new Map(["SPINE_THUNDER", "SPINE_THUNDER_MODEL"].map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.SPINE_THUNDER = "1";
  process.env.SPINE_THUNDER_MODEL = "flash";
  const x = await unchangedPrefix(t);
  const requests = [];
  const stream = x.llm.stream;
  x.llm.stream = function (options) {
    requests.push(options.messages.length);
    return stream.call(this, options);
  };
  const state = x.engine.stateFor(x.agent);
  await assert.rejects(x.pressure(), /summary is not smaller/);
  for (let i = 0; i < 4; i++) {
    x.round("added-" + i, "test".repeat(1000));
    assert.equal(await x.pressure(), null);
  }
  assert.equal(x.calls.length, 1);
  assert.equal(x.starts(), 1);
  state.lastPrefix = "Analyze the service";
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(await x.pressure(), null);
  assert.ok(requests[1] > requests[0], "attach must send the original selected prefix");
  process.env.SPINE_THUNDER_MODEL = "27b";
  state.lastPrefixTokens = 80001;
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(requests[2], requests[0], "the 27b budget picks send-less");
  assert.equal(await x.pressure(), null);
  delete process.env.SPINE_THUNDER;
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(x.calls.length, 4);
  assert.equal(x.session.surface.replaceGeneration, 0);
});

test("no-shrink: newly eligible work can be summarized before the timeout", async t => {
  const x = await unchangedPrefix(t);
  await assert.rejects(x.pressure(), /summary is not smaller/);
  x.round("enough-to-move-the-tail", "test".repeat(9000));
  assert.ok(await x.pressure());
  assert.equal(x.calls.length, 2);
  assert.equal(x.session.surface.replaceGeneration, 1);
});

test("no-shrink: route, budget, content, and overflow can invalidate a hold", async t => {
  for (const change of ["endpoint", "reserve", "window", "replace", "overflow", "model", "tools"]) await t.test(change, async t => {
    const x = await unchangedPrefix(t);
    let endpoint = "https://first.invalid";
    x.engine.providerRoute = (_, target) => ({ ...target, baseURL: endpoint });
    await assert.rejects(x.pressure(), /summary is not smaller/);
    if (change === "endpoint") endpoint = "https://second.invalid";
    if (change === "reserve") x.append("request/header", { header: { config: { ...x.route, maxTokens: 33000 } }, reason: "change" });
    if (change === "window") x.llm.resolveModelInfo = async () => ({ context: { ...x.context, contextWindow: 145000 } });
    if (change === "model") x.append("request/header", { header: { config: { ...x.route, model: "changed" } }, reason: "change" });
    if (change === "tools") x.append("request/header", { header: { config: x.route, tools: [
      { name: "status", description: "Read status", parameters: { type: "object", properties: {} } },
    ] }, reason: "change" });
    if (change === "replace") {
      const seq = x.session.surface.nodes[0], event = x.session.eventAt(seq);
      x.append(event.type, createUserMessage({ content: [{ type: "text", text: "updated" }], source: { kind: "user" } }),
        { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    }
    await assert.rejects(x.pressure(change === "overflow" ? "context-overflow" : "pressure"), /summary is not smaller/);
    assert.equal(x.calls.length, 2);
  });
});

test("no-shrink: a provider error with identical wording still uses the transport backoff", async t => {
  const x = await unchangedPrefix(t);
  const failure = new Error("summary is not smaller than the shadowed content (from provider)");
  let calls = 0;
  x.llm.stream = async function* () { calls++; throw failure; };
  await assert.rejects(x.pressure(), error => error === failure);
  x.round("changed", "test".repeat(9000));
  assert.equal(await x.pressure(), null);
  assert.equal(calls, 1);
  assert.equal(x.engine.stateFor(x.agent).officialPressureBackoff.consecutiveFailures, 1);
});

test("no-shrink: an aborted recheck cannot dispatch or extend the hold", async t => {
  const x = await unchangedPrefix(t);
  await assert.rejects(x.pressure(), /summary is not smaller/);
  const controller = new AbortController();
  const original = x.engine.officialSummaryWindow.bind(x.engine);
  const read = t.mock.method(x.engine, "officialSummaryWindow", async (...args) => {
    const window = await original(...args);
    controller.abort();
    return window;
  });
  await assert.rejects(x.engine.compactIfNeeded(x.agent, "pressure", controller.signal), /abort/i);
  read.mock.restore();
  assert.equal(await x.pressure(), null);
  assert.equal(x.calls.length, 1);
  assert.equal(x.starts(), 1);
});

test("#199 protected pressure uses only the prepared request that survived model lookup", async t => {
  for (const change of ["stable", "reserve", "in-place", "cleared", "budget", "away and back", "content", "replace",
    "sequence", "guard", "ownership", "route", "pending switch", "abort"]) await t.test(change, async t => {
    const x = await fixture(t, { appendOnlyReasoningGuard: "auto" });
    const { engine, agent, session, llm } = x;
    const state = engine.stateFor(agent);
    const prepare = (maxTokens = reasoningRoute.maxTokens) => engine.appendOnlyGuard(agent, {
      ...reasoningRoute, maxTokens, contextWindow: 262000,
      messages: [{ role: "assistant", content: [{ type: "thinking", signature: "fixture" }] }],
    });
    assert.ok(prepare());
    const controller = new AbortController();
    const info = Promise.withResolvers();
    const resolve = t.mock.method(llm, "resolveModelInfo", () => info.promise);
    const pending = engine.protectedPressureReceiver(agent, session.requestHeader().config, controller.signal, state);
    assert.equal(resolve.mock.callCount(), 1);
    if (change === "reserve") prepare(140000);
    if (change === "in-place") state.guardedRequest.maxTokens = 140000;
    if (change === "cleared") delete state.guardedRequest.maxTokens;
    if (change === "budget") state.guardedRequest.messageBudgetTokens = 122000;
    if (change === "away and back") { prepare(140000); prepare(); }
    if (change === "content") x.round("appended");
    if (change === "replace") {
      const seq = session.surface.nodes[0], event = session.eventAt(seq);
      x.append(event.type, event.data, { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    }
    if (change === "sequence") x.append("request/context", { ...reasoningRoute, contextWindow: 262000 });
    if (change === "guard") t.mock.method(engine, "appendOnlyGuard", () => false);
    if (change === "ownership") agent.ctx = { compaction: {} };
    if (change === "route") x.append("request/header", { header: { config: mini }, reason: "change" });
    if (change === "pending switch") agent.model = { current: () => mini };
    if (change === "abort") controller.abort();
    info.resolve({ context: { contextWindow: 262000 } });
    if (change === "abort") return assert.rejects(pending, /abort/i);
    const receiver = await pending;
    if (change === "stable") {
      assert.equal(receiver.adjustedPressure, true);
      assert.equal(receiver.config.headroomTokens, adjustedRoom);
      assert.deepEqual(receiver.pressureBudget, [262000, 128000]);
      assert.equal(decisions().find(row => row.result === "adjusted")?.thresholdTokens, protectedLine);
      return;
    }
    if (["ownership", "route", "pending switch"].includes(change)) assert.equal(receiver, null);
    else assert.ok(receiver === engine, "stale pressure must fall back to the host");
    assert.equal(decisions().some(row => row.result === "adjusted"), false);
  });
});

test("#199 protected pressure rechecks the receiver after asynchronous no-shrink lookup", async t => {
  for (const change of ["stable", "reserve", "in-place", "reprepared", "budget", "content", "replace",
    "session", "ownership", "pending switch", "abort"]) await t.test(change, async t => {
    const x = await fixture(t);
    const { engine, agent, session } = x;
    const state = engine.stateFor(agent);
    const prepare = maxTokens => engine.appendOnlyGuard(agent, { ...reasoningRoute, contextWindow: 262000, maxTokens });
    assert.ok(prepare(128000));
    state.noShrink = { key: "prior", until: Date.now() + 60000 };
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    t.mock.method(engine, "officialSummaryWindow", async () => {
      entered.resolve();
      return resume.promise;
    });
    const receivers = [];
    t.mock.method(BasicCompactionEngine.prototype, "compactIfNeeded", async function () {
      receivers.push(this);
      return null;
    });
    const controller = new AbortController();
    const pending = engine.compactIfNeeded(agent, "pressure", controller.signal);
    await entered.promise;
    assert.equal(state.guardedRequest.maxTokens, 128000);
    assert.equal(receivers.length, 0);
    if (change === "reserve") prepare(140000);
    if (change === "in-place") state.guardedRequest.maxTokens = 140000;
    if (change === "reprepared") prepare(128000);
    if (change === "budget") state.guardedRequest.messageBudgetTokens = 122000;
    if (change === "content") x.round("during-window");
    if (change === "replace") {
      const seq = session.surface.nodes[0], event = session.eventAt(seq);
      x.append(event.type, event.data, { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    }
    if (change === "session") agent.session = { id: session.id };
    if (change === "ownership") agent.ctx = { compaction: {} };
    if (change === "pending switch") agent.model = { current: () => mini };
    if (change === "abort") controller.abort();
    resume.resolve(262000);
    if (change === "abort") await assert.rejects(pending, /abort/i);
    else assert.equal(await pending, null);
    assert.equal(decisions().some(row => row.result === "adjusted"), change === "stable");
    if (["session", "ownership", "pending switch", "abort"].includes(change)) assert.equal(receivers.length, 0);
    else {
      assert.equal(receivers.length, 1);
      if (change === "stable") assert.deepEqual(receivers[0].pressureBudget, [262000, 128000]);
      else assert.ok(receivers[0] === engine, "stale headroom must fall back to ordinary host pressure");
    }
  });
});

for (const [change, window, reserve] of [
  ["default reserve", 262000, 140000], ["context window", 225000, 128000], ["pending switch", 262000, 128000],
]) {
  test("#199 no prepared request: recheck " + change + " on same-route retry", async t => {
    const route = { provider: reasoningRoute.provider, model: reasoningRoute.model };
    const x = await fixture(t, {}, route);
    const { agent, engine, llm } = x;
    const state = engine.stateFor(agent);
    assert.ok(!state.guardedRequest);
    state.noShrink = { key: "prior", until: Date.now() + 60000 };
    let lookups = 0;
    llm.resolveModelInfo = async (provider, model) => {
      assert.deepEqual({ provider, model }, route);
      if (++lookups === 1) return { context: { contextWindow: 262000 }, defaultMaxTokens: 128000 };
      if (change === "pending switch") agent.model = { current: () => mini };
      return { context: { contextWindow: window }, defaultMaxTokens: reserve };
    };
    const receivers = [];
    t.mock.method(BasicCompactionEngine.prototype, "compactIfNeeded", async function () {
      receivers.push(this);
      return null;
    });
    assert.equal(await x.pressure(baseLine), null);
    assert.equal(lookups, 2);
    if (change === "pending switch") assert.equal(receivers.length, 0);
    else {
      assert.equal(receivers.length, 1);
      const [receiver] = receivers;
      if (receiver.adjustedPressure) {
        assert.deepEqual(receiver.pressureBudget, [window, reserve]);
        const minimum = windowPressure ? 21846 : 16384;
        assert.equal(receiver.config.headroomTokens, Math.max(minimum, Math.floor((window - reserve) * 0.15)));
      } else assert.ok(receiver === engine);
    }
  });
}

test("#199 an already pending switch without preparation keeps the host's own policy", async t => {
  const x = await fixture(t);
  x.agent.model = { current: () => mini };
  assert.ok(!x.engine.stateFor(x.agent).guardedRequest);
  const receivers = [];
  t.mock.method(BasicCompactionEngine.prototype, "compactIfNeeded", async function () {
    receivers.push(this);
    return null;
  });
  assert.equal(await x.pressure(baseLine), null);
  assert.equal(receivers.length, 1);
  assert.ok(receivers[0] === x.engine);
  assert.ok(!decisions().some(row => row.result === "adjusted"));
});

test("#199 a changed prepared reserve resumes ordinary host pressure at its original threshold", async t => {
  const x = await fixture(t);
  const prepare = maxTokens => x.engine.appendOnlyGuard(x.agent, { ...reasoningRoute, contextWindow: 262000, maxTokens });
  prepare(128000);
  const resolve = x.llm.resolveModelInfo;
  x.llm.resolveModelInfo = async (...args) => {
    x.llm.resolveModelInfo = resolve;
    prepare(140000);
    return resolve(...args);
  };
  assert.ok(await x.pressure(baseLine));
  assert.equal(x.calls.length, 1);
  assert.equal(decisions().some(row => row.result === "adjusted"), false);
});

test("#194 pressure alone adjusts the reserve while protected", async t => {
  const x = await fixture(t);
  for (const total of [69000, 84000, 105000, protectedLine - 1]) assert.equal(await x.pressure(total), null);
  assert.equal(x.calls.length, 0);
  assert.ok(await x.pressure(protectedLine));
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].maxTokens, adjustedRoom);
  assert.equal(x.engine.config.maxTokens, 65536);
  assert.equal(x.engine.config.headroomTokens, 65536);
  const log = decisions().find(row => row.reason === "protected-replay-headroom");
  assert.deepEqual([log.previousThresholdTokens, log.thresholdTokens, log.headroomTokens, log.messageBudgetTokens],
    [baseLine, protectedLine, adjustedRoom, 134000]);
});

test("#194 signed replay under auto uses an inherited implicit reserve, even after Schemastery", async t => {
  const config = rewritePresetConfig({
    id: "standard", plugins: [{ name: "@deepseek-ai/dsh-compaction-basic" }],
  }, true, Entry.Config({ takeoverPresets: true })).plugins[0].config;
  const x = await fixture(t, { ...config, appendOnlyReasoningGuard: "auto" });
  x.engine.liveConfig = Entry.Config(config);
  const pair = x.nextStep();
  x.append("step/start", pair);
  x.append("assistant/message", {
    ...pair, stream: [], message: createAssistantMessage({
      source: { provider: reasoningRoute.provider, model: reasoningRoute.model, replayState: {
        response: { kind: "pi-ai", version: 2, api: "openai-responses",
          provider: reasoningRoute.provider, model: reasoningRoute.model, stopReason: "stop" },
        blocks: [{ type: "reasoning", thinkingSignature: "opaque-fixture" }],
      } },
      content: [{ type: "reasoning", text: "ordinary text" }],
    }),
  }, { surfaceOp: "append" });
  x.append("step/end", pair);
  const resolve = t.mock.method(x.llm, "resolveModelInfo");
  assert.equal(await x.pressure(105000), null);
  assert.equal(resolve.mock.callCount(), 1);
  assert.equal(x.engine.stateFor(x.agent).appendOnlyReason, "protected-replay");
  assert.equal(x.calls.length, 0);
  const log = decisions();
  assert.ok(log.some(row => row.thresholdTokens === protectedLine));
  assert.doesNotMatch(JSON.stringify(log), /opaque-fixture/);
});

test("#194 explicit global, route and environment headroom win, including 65536", async t => {
  const target = { provider: reasoningRoute.provider, model: reasoningRoute.model };
  for (const [name, config] of Object.entries({
    global: { headroomTokens: 65536 },
    policy: { modelPolicies: [{ ...target, headroomTokens: 65536 }] },
    environment: {},
    unguarded: { appendOnlyReasoningGuard: "off" },
  })) await t.test(name, async t => {
    if (name === "environment") {
      const key = "SPINE_HEADROOM_TOKENS", previous = process.env[key];
      process.env[key] = "65536";
      t.after(() => { if (previous == null) delete process.env[key]; else process.env[key] = previous; });
    }
    const x = await fixture(t, config);
    assert.equal(await x.pressure(baseLine - 1), null);
    assert.ok(await x.pressure(baseLine));
    assert.equal(x.calls.length, 1);
    assert.equal(decisions().some(row => row.result === "adjusted"), false);
  });
});

test("#194 a route-specific threshold and the 16K floor remain effective", async t => {
  const route = { provider: reasoningRoute.provider, model: reasoningRoute.model };
  const x = await fixture(t, { modelPolicies: [{ ...route, thresholdRatio: 0.34 }] }, reasoningRoute, 228000);
  assert.equal(await x.pressure(77519), null);
  assert.ok(await x.pressure(77520));
  const log = decisions().find(row => row.reason === "protected-replay-headroom");
  if (windowPressure) assert.equal(log, undefined, "the ratio already wins on RC");
  else assert.deepEqual([log.thresholdTokens, log.headroomTokens], [77520, 16384]);
});

test("#194 invalid message, pressure and retention budgets reach the original host error", async t => {
  for (const [window, config, detail] of [
    [128000, windowPressure ? { retainTail: true, retainTokens: undefined, retainRatio: 0.1 } : {}, /no message budget/],
    [windowPressure ? 65536 : 193536, {}, /no pressure budget/],
    [262000, { retainTail: true, retainTokens: windowPressure ? 200000 : 70000 }, /retainTokens/],
  ]) await t.test(detail.source, async t => {
    if (!BasicCompactionEngine.Config.dict.retainTail) delete config.retainTail;
    const x = await fixture(t, config, reasoningRoute, window);
    await assert.rejects(x.pressure(70000), error =>
      error.constructor.name === "TargetPressureConfigError" && detail.test(error.message));
    assert.equal(x.calls.length, 0);
    assert.equal(decisions().some(row => row.result === "adjusted"), false);
  });
});

test("#194 recovery, manual compact and model switch keep their host budgets", async t => {
  for (const mode of ["context-overflow", "manual", "switch"]) await t.test(mode, async t => {
    if (mode === "switch" && !BasicCompactionEngine.prototype.compactPressure) return t.skip("host has no switch hook");
    const x = await fixture(t);
    if (mode === "manual") {
      x.end();
      x.agent.status = "idle";
      await x.engine.compactNow(x.agent, x.signal);
      assert.equal(x.engine.stateFor(x.agent).nativeCompactions, 1);
    } else if (mode === "switch") {
      const modelSelection = { ...reasoningRoute, model: "alternate" };
      if (x.engine.answeredRoute == null)
        await x.ctx.waterfall("agent/request", { agent: x.agent, signal: x.signal }, () => modelSelection);
      else await x.step(baseLine, { modelSelection });
    } else await x.pressure(69000, mode);
    assert.equal(x.calls.length, 1, JSON.stringify(x.warnings));
    assert.equal(decisions().some(row => row.result === "adjusted"), false);
  });
});

test("#191 peer hooks keep the host envelope and fall back on exceptions or invalid outputs", async t => {
  for (const mode of ["valid", "throw", "reject", "invalid"]) await t.test(mode, async t => {
    const x = await fixture(t);
    const instruction = "Summarize in nine sections";
    const hook = fn => (...args) => {
      if (mode === "throw") throw Error("sensitive error text");
      if (mode === "reject") return Promise.reject(Error("sensitive error text"));
      return mode === "invalid" ? {} : fn(...args);
    };
    x.engine.peerSummaryProfile = {
      instruction,
      replaceInstruction: hook(messages => [...messages.slice(0, -1), {
        role: "user", content: [{ type: "text", text: instruction + "!" }],
      }]),
      extract: hook(() => [{ type: "text", text: "Extracted" }]),
    };
    const result = await x.engine.summarizeOfficial({
      messages: [{ role: "user", content: [{ type: "text", text: "Original" }] }], inputTokens: 100,
    }, x.agent, x.signal);
    assert.equal(x.calls.length, 1);
    const request = x.calls[0];
    assert.equal(request.messages[0].content[0].text, "Original");
    assert.equal(request.messages.at(-1).content[0].text, instruction + (mode === "valid" ? "!" : ""));
    assert.equal(result.summary[0].text, mode === "valid" ? "Extracted" : "Completed the first phase and preserved the request.");
    assert.equal(x.warnings.filter(w => /summary .* hook/.test(w)).length, mode === "valid" ? 0 : 2);
    assert.doesNotMatch(x.warnings.join(" "), /sensitive error text/);
  });
});

test("#191 a loaded claude-code profile preserves a prepared registration and the guarded route", async t => {
  const x = await fixture(t);
  const name = join(x.root, "summary-peer.cjs");
  writeFileSync(name, `module.exports = {
    CLAUDE_CODE_COMPACTION_INSTRUCTION: "Peer instruction",
    replaceTrailingCompactionInstruction(messages, text) {
      return [...messages.slice(0, -1), { role: "user", content: [{ type: "text", text }] }];
    },
    extractSummaryBlocks(blocks) { return [{ type: "text", text: blocks[0].text.toUpperCase() }]; }
  };`);
  const preset = rewritePresetConfig({ id: "standard", plugins: [{ name }] }, true, {
    presetEngines: [{ name, summary: "claude-code" }], forceCurrentModel: true,
  });
  x.engine.liveConfig = Entry.Config(preset.plugins[0].config);
  const prepared = Object.freeze({ registration: "fixture" });
  const dispatch = t.mock.method(x.llm, "streamWithRegistration", async function* (options, received) {
    assert.equal(received, prepared);
    assert.equal(options.messages.at(-1).content[0].text, "Peer instruction");
    yield { type: "text-delta", text: "peer result" };
  });
  t.mock.method(BasicCompactionEngine.prototype, "summarize", async function (input) {
    const options = { ...reasoningRoute, ...input, maxTokens: 16000 };
    const summary = [];
    for await (const chunk of this.ctx.llm.streamWithRegistration(options, prepared)) {
      summary.push({ type: "text", text: chunk.text });
    }
    return { summary };
  });
  const messages = [{ role: "user", content: [{ type: "text", text: "Host instruction" }] }];
  const result = await x.engine.summarizeOfficial({ messages }, x.agent, x.signal);
  assert.equal(dispatch.mock.callCount(), 1);
  assert.equal(result.summary[0].text, "PEER RESULT");
  assert.equal(messages[0].content[0].text, "Host instruction");
  if (x.engine.answeredRoute != null) {
    await assert.rejects(x.engine.summarizeOfficial({ messages, provider: "different" }, x.agent, x.signal),
      /unexpected summary route/);
    assert.equal(dispatch.mock.callCount(), 1);
  }
});

test("#195 a shared pruner defers pending backups for either owner and detaches only the disposed engine", async t => {
  const { ctx, agent, session, engine, begin, round } = await setup(t);
  const scope = ctx.isolate("compaction");
  const other = new Spine(scope, { auto: false });
  await other.answeredRoute;
  const pruner = ctx.get("toolResultPruner");
  const original = t.mock.fn();
  pruner.pruneSession = original;
  ctx.emit("agent/created", { agent });
  begin();
  round("still-saving");
  engine.inflightSessionSaves = new Map([[session.id, 1]]);
  engine.ensurePruneGuard();
  const guarded = pruner.pruneSession;
  pruner.pruneSession(session);
  assert.equal(original.mock.callCount(), 0);
  other.ensurePruneGuard();
  assert.equal(pruner.pruneSession, guarded);
  const capture = t.mock.method(engine, "captureSession");
  const foreignCapture = t.mock.method(other, "captureSession");
  pruner.pruneSession(session);
  assert.equal(original.mock.callCount(), 0);
  engine.inflightSessionSaves.clear();
  pruner.pruneSession(session);
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(foreignCapture.mock.callCount(), 0);
  assert.equal(original.mock.callCount(), 1);
  const previous = agent.ctx;
  agent.ctx = scope;
  other.inflightSessionSaves = new Map([[session.id, 1]]);
  pruner.pruneSession(session);
  assert.equal(original.mock.callCount(), 1);
  agent.ctx = previous;
  other.restorePruneGuard();
  assert.equal(pruner.pruneSession, guarded);
  engine.inflightSessionSaves.set(session.id, 1);
  pruner.pruneSession(session);
  assert.equal(original.mock.callCount(), 1);
  await ctx.fiber.dispose();
  assert.equal(pruner.pruneSession, original);
});

test("#194 six 12K messages at 96K keep the complete summary request inside the window", async t => {
  const content = i => [{ type: "text", text: "Twelve thousand tokens " + i }];
  const user = i => createUserMessage({ source: { kind: "user" }, content: content(i) });
  const seed = x => {
    x.begin([user(1), user(2), user(3), user(4)]);
    // DSH 0.4 requires the selected prefix to end in an answered step.
    const pair = x.nextStep();
    x.append("step/start", pair);
    x.append("assistant/message", { ...pair, stream: [],
      message: createAssistantMessage({ source: x.agent.options, content: content(5) }) }, { surfaceOp: "append" });
    x.append("step/end", pair);
    x.append("user/message", user(6), { surfaceOp: "append" });
  };
  const config = { retainTokens: 8192 };
  if (BasicCompactionEngine.Config.dict.retainTail) config.retainTail = true;
  const x = await fixture(t, config, { ...reasoningRoute, maxTokens: 8192 }, 96000, seed);
  const estimate = x.meter.estimateMessage.bind(x.meter);
  x.meter.estimateMessage = message => message.content[0]?.text?.startsWith("Twelve thousand tokens ") ? 12000 : estimate(message);
  // At 96k the RC output margin needs at least 21,846 tokens of room.
  const line = windowPressure ? 74154 : 71424;
  assert.equal(await x.pressure(line - 1), null);
  assert.ok(await x.pressure(windowPressure ? line : 72000));
  assert.equal(x.calls.length, 1);
  const [options] = x.calls;
  const prices = options.messages.map(message => x.meter.estimateMessage(message));
  assert.deepEqual(prices.slice(0, 5), Array(5).fill(12000));
  assert.ok(prices.length > 5 && prices.at(-1) > 0, "include the appended summary instruction");
  assert.ok(options.maxTokens > 0 && options.maxTokens <= (windowPressure ? 21846 : 16384));
  assert.ok(prices.reduce((sum, tokens) => sum + tokens, 0) + options.maxTokens < 96000);
  assert.equal(x.engine.config.maxTokens, 65536);
  assert.equal(decisions().find(row => row.reason === "protected-replay-headroom").thresholdTokens, line);
});

test("#194 implicit headroom respects explicit global and route summary limits", async t => {
  for (const [name, config, max] of [
    ["explicit old default", { maxTokens: 65536 }, 65536],
    ["route override", { modelPolicies: [{ ...reasoningRoute, maxTokens: 32768 }] }, 32768],
  ]) await t.test(name, async t => {
    const x = await fixture(t, config);
    assert.ok(await x.pressure(protectedLine));
    assert.equal(x.calls[0].maxTokens, max);
  });
});

test("#194 invalid SPINE_HEADROOM_TOKENS is absent for config and protected pressure", async t => {
  const previous = process.env.SPINE_HEADROOM_TOKENS;
  process.env.SPINE_HEADROOM_TOKENS = "invalid";
  t.after(() => {
    if (previous == null) delete process.env.SPINE_HEADROOM_TOKENS;
    else process.env.SPINE_HEADROOM_TOKENS = previous;
  });
  const x = await fixture(t);
  assert.equal(x.engine.config.headroomTokens, 65536);
  assert.equal(await x.pressure(69000), null);
  assert.equal(decisions().find(row => row.reason === "protected-replay-headroom").thresholdTokens, protectedLine);
  assert.equal(x.calls.length, 0);
});

test("#194 ingress agrees with the host protected pressure boundary", async t => {
  const x = await fixture(t);
  const request = { ...reasoningRoute, contextWindow: 262000 };
  for (const [used, expected] of [[67000, false], [protectedLine - 1900, true], [protectedLine - 800, false]]) {
    t.mock.method(x.meter, "measure", () => ({ totalTokens: used }));
    assert.equal(x.engine.avoidsGuardedPressure(x.agent, request, 4000, 800), expected, String(used));
    t.mock.restoreAll();
  }
});

test("#191 malformed hook elements fall back before dispatch and checkpoint pricing", async t => {
  for (const [name, messages, summary] of [
    ["missing content and mixed null", [{ role: "user" }], [{ type: "text", text: "OK" }, null]],
    ["invalid role and malformed block", [{ role: "other", content: "Bad role" }], ["OK", {}]],
    ["empty content and undefined", [{ role: "user", content: [] }], ["OK", undefined]],
    ["missing role and invalid text", [{ content: "OK" }], ["OK", { type: "text", text: 1 }]],
    ["bad block and sparse list", [{ role: "user", content: [null] }], ["OK", , "OK"]],
    ["empty string and incomplete tool call", [{ role: "user", content: " " }], ["OK", { type: "tool-call" }]],
  ]) await t.test(name, async t => {
    const x = await fixture(t);
    x.engine.peerSummaryProfile = {
      instruction: "Fallback instruction", replaceInstruction: () => messages, extract: () => summary,
    };
    assert.ok(await x.pressure(protectedLine));
    assert.equal(x.calls[0].messages.at(-1).content[0].text, "Fallback instruction");
    const event = x.session.snapshotEvents().find(event => event.type === "compaction/summary");
    assert.match(event.data.summary[0].text, /Completed the first phase/);
    assert.equal(x.warnings.filter(message => /invalid summary .* hook/.test(message)).length, 2);
    assert.equal(x.session.surface.replaceGeneration, 1);
  });
});

test("#195 service replacement moves the guard and keeps a pending backup protected", async t => {
  const x = await setup(t);
  const first = x.ctx.get("toolResultPruner");
  const unguarded = first.pruneSession;
  const second = { pruneSession: t.mock.fn() };
  const original = second.pruneSession;
  x.engine.ensurePruneGuard();
  const ctx = x.engine.ctx;
  Object.defineProperty(x.engine, "ctx", { configurable: true, value: Object.create(ctx, {
    get: { value: name => name === "toolResultPruner" ? second : ctx.get(name) },
  }) });
  x.engine.inflightSessionSaves = new Map([[x.session.id, 1]]);
  x.engine.ensurePruneGuard();
  assert.equal(first.pruneSession, unguarded);
  second.pruneSession(x.session);
  assert.equal(original.mock.callCount(), 0);
  x.engine.restorePruneGuard();
  assert.equal(second.pruneSession, original);
});

test("#195 a detached host with no provider can still capture and compact", async t => {
  const x = await fixture(t);
  delete x.agent.ctx;
  assert.equal(owns(x.engine, x.agent), false);
  const batch = t.mock.method(x.engine, "captureNewBatch");
  const task = x.engine.scheduleCaptureCatchup(x.agent, x.session.snapshotEvents(), {});
  await task.promise;
  assert.ok(batch.mock.callCount() > 0);
  assert.equal(task.failed, false);
  await x.pressure(protectedLine);
  assert.equal(x.calls.length, 1);
  assert.equal(x.session.surface.replaceGeneration, 1);
});

test("#195 a binding observed by strict ownership survives agent wrappers and permits rebinding", () => {
  const engine = { standDown: () => false };
  const session = { id: "bound" };
  const agent = { session, ctx: { compaction: engine } };
  assert.equal(owns(engine, agent), true);
  agent.ctx.compaction = undefined;
  assert.equal(ownsAutomatic(engine, agent), false);
  assert.equal(ownsAutomatic(engine, { session }), false);
  assert.equal(ownsAutomatic(engine, { session: { id: session.id } }), true);
  agent.ctx.compaction = engine;
  assert.equal(ownsAutomatic(engine, agent), true);
});

test("#195 a pending session/event capture cannot fall back to detached mode when the agent disappears", async t => {
  const x = await setup(t);
  x.begin();
  const event = x.round("pending-result");
  const capture = t.mock.method(x.engine, "captureOne");
  x.ctx.emit("session/event", x.session, event);
  assert.equal(x.engine.pendingCaptures.size, 1);
  x.agent.ctx = { get: () => undefined };
  x.engine.dropSessionState(x.session.id);
  await x.engine.flushPendingCaptures();
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(x.engine.pendingCaptures.size, 0);
});

test("#195 unbinding to undefined while awaiting the answered route stops summary pricing", async t => {
  const x = await fixture(t);
  const pricing = t.mock.method(x.llm, "resolveModelInfo");
  const route = Promise.withResolvers();
  const entered = Promise.withResolvers();
  x.engine.answeredRoute = route.promise;
  const window = x.engine.officialSummaryWindow.bind(x.engine);
  t.mock.method(x.engine, "officialSummaryWindow", (...args) => {
    const pending = window(...args);
    entered.resolve();
    return pending;
  });
  const summary = x.engine.summarize({ messages: [] }, x.agent, x.signal);
  await entered.promise;
  x.agent.ctx = { get: () => undefined };
  route.resolve({ stateOf: () => undefined });
  await assert.rejects(summary, /ownership lost/);
  assert.equal(pricing.mock.callCount(), 0);
  assert.equal(x.calls.length, 0);
  assert.equal(x.engine.stateFor(x.agent).pendingOfficialBackupPaths.size, 0);
});

async function switchingPreset(t, unbind = false) {
  const x = await fixture(t);
  const next = unbind ? undefined : new Spine(x.ctx.isolate("compaction"), { auto: false });
  await next?.answeredRoute;
  let active = x.engine;
  const presets = { serviceFor: (agent, key) => agent === x.agent && key === "compaction" ? active : undefined };
  x.agent.ctx = { get: key => key === "agentPresets" ? presets : key === "compaction" ? undefined : x.ctx.get(key) };
  const detach = x.ctx.sessions.enter(x.session);
  t.after(detach);
  x.ctx.sessions.announce(x.session);
  return { ...x, switchOwner() { active = next; } };
}

for (const unbind of [false, true]) {
  const loss = unbind ? "unbinding to undefined" : "preset handover";
  test(`#195 ${loss} stops queued capture and maintenance retries`, async t => {
    const x = await setup(t);
    x.begin();
    const batch = t.mock.method(x.engine, "captureNewBatch");
    const capture = t.mock.method(x.engine, "captureOne");
    const retry = t.mock.method(x.engine, "scheduleMaintenanceRetry");
    const task = x.engine.scheduleCaptureCatchup(x.agent, x.session.snapshotEvents(), {}, { maintenanceRequested: true });
    assert.equal(task.scheduled, true);
    x.agent.ctx = { compaction: unbind ? undefined : {} };
    x.round("after-queue");
    await task.promise;
    assert.equal(batch.mock.callCount(), 0);
    assert.equal(capture.mock.callCount(), 0);
    assert.equal(retry.mock.callCount(), 0);
    assert.equal(x.engine.pendingCatchupJobs.size, 0);
  });

  test(`#195 ${loss} during a capture flush stops maintenance`, async t => {
    const x = await setup(t);
    x.begin();
    x.round("owned-before-await");
    x.end();
    const entered = Promise.withResolvers(), pending = Promise.withResolvers();
    t.mock.method(x.engine, "flushPendingCaptures", async () => {
      entered.resolve();
      await pending.promise;
    });
    const capture = t.mock.method(x.engine, "captureNew");
    const finish = x.engine.finishTurn(x.agent);
    await entered.promise;
    x.agent.ctx = { compaction: unbind ? undefined : {} };
    x.round("while-waiting");
    pending.resolve();
    assert.equal(await finish, false);
    assert.equal(capture.mock.callCount(), 0);
  });

  // 0.4 prices the host request before our final envelope check.
  const stages = ["summary window", "final capacity check"];
  if (typeof BasicCompactionEngine.prototype.compactRange === "function") stages.splice(1, 0, "host capacity check");
  for (const [index, stage] of stages.entries()) {
    test(`#195 ${loss} during resolveModelInfo for the ${stage} prevents dispatch`, async t => {
      const x = await switchingPreset(t, unbind);
      const stream = t.mock.method(x.llm, "stream");
      const registered = t.mock.method(x.llm, "streamWithRegistration");
      const resolve = x.llm.resolveModelInfo;
      let checks = 0;
      x.llm.resolveModelInfo = async (...args) => {
        const info = await resolve(...args);
        if (x.session.snapshotEvents().some(e => e.type === "compaction/start") &&
            ++checks === index + 1) x.switchOwner();
        return info;
      };
      await assert.rejects(x.pressure(protectedLine), /ownership lost/);
      assert.equal(checks, index + 1);
      assert.equal(stream.mock.callCount(), 0);
      assert.equal(registered.mock.callCount(), 0);
      assert.equal(x.session.surface.replaceGeneration, 0);
      assert.equal(x.session.snapshotEvents().some(e => e.type === "compaction/summary"), false);
    });
  }

  test(`#195 synchronous ${loss} in compaction/summary prevents Basic's replacement`, async t => {
    const x = await switchingPreset(t, unbind);
    const before = x.session.append;
    const stream = t.mock.method(x.llm, "stream");
    const registered = t.mock.method(x.llm, "streamWithRegistration");
    let switched = false, stale = 0;
    x.ctx.on("session/event", (session, event) => {
      if (session !== x.session) return;
      if (!switched && event.type === "compaction/summary") {
        stream.mock.resetCalls();
        registered.mock.resetCalls();
        x.switchOwner();
        switched = true;
      }
      if (switched && event.surfaceOp?.op === "replace") stale++;
    });
    await assert.rejects(x.pressure(protectedLine), /ownership lost/);
    assert.equal(switched, true);
    assert.equal(x.calls.length, 1, "only the request preceding compaction/summary was dispatched");
    assert.equal(stream.mock.callCount(), 0);
    assert.equal(registered.mock.callCount(), 0);
    assert.equal(stale, 0);
    assert.equal(x.session.surface.replaceGeneration, 0);
    assert.equal(x.engine.stateFor(x.agent).nativeCompactions ?? 0, 0);
    assert.equal(x.session.append, before);
    const events = x.session.snapshotEvents();
    assert.equal(events.at(-1).type, "compaction/end");
    assert.ok(events.at(-1).data.error);
  });
}

for (const change of ["preset handover", "Session replacement", "unbinding to undefined"]) {
  test(`#195 ${change} during final capacity pricing prevents registered dispatch`, async t => {
    const x = await switchingPreset(t, change === "unbinding to undefined");
    const dispatch = t.mock.method(x.llm, "streamWithRegistration");
    let pricing = false, switched = false;
    const resolve = x.llm.resolveModelInfo;
    x.llm.resolveModelInfo = async (...args) => {
      const result = await resolve(...args);
      if (pricing) {
        if (change === "Session replacement") x.agent.session = { id: x.session.id };
        else x.switchOwner();
        switched = true;
      }
      return result;
    };
    t.mock.method(BasicCompactionEngine.prototype, "summarize", async function (input) {
      pricing = true;
      const options = { ...input, ...reasoningRoute, maxTokens: 16000 };
      for await (const chunk of this.ctx.llm.streamWithRegistration(options, {})) assert.fail(chunk);
      assert.fail("stale registered stream completed");
    });
    await assert.rejects(x.pressure(protectedLine), /ownership lost/);
    assert.ok(switched);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(x.session.surface.replaceGeneration, 0);
  });
}

if (BasicCompactionEngine.Config.dict.minSummaryTokens) {
  test("#194 an implicit cap cannot undercut the minimum summary output", async t => {
    const minSummaryTokens = 32768;
    const peer = { summarizationProvider: "summary", summarizationModel: "fast" };
    const target = { provider: reasoningRoute.provider, model: reasoningRoute.model };
    for (const [name, config, provider] of [
      ["same model", { minSummaryTokens }, target.provider],
      ["dedicated", { ...peer, minSummaryTokens }, peer.summarizationProvider],
      ["forced current model", { ...peer, minSummaryTokens, forceCurrentModel: true }, target.provider],
      ["model policy", { modelPolicies: [{ ...target, ...peer, minSummaryTokens }] }, peer.summarizationProvider],
    ]) await t.test(name, async t => {
      const x = await fixture(t, config);
      // When a cap is too small Basic may attempt to shorten tool results
      // before reporting SummaryTooLargeError. The fixture has no pruner.
      x.ctx.get("toolResultPruner").pruneContent = () => null;
      assert.ok(await x.pressure(210000));
      assert.equal(x.calls.length, 1);
      assert.equal(x.calls[0].provider, provider);
      assert.ok(x.calls[0].maxTokens >= minSummaryTokens);
      assert.equal(x.engine.config.maxTokens, 65536);
    });
  });
}

test("#237 no-shrink hold follows effective limits on the same dedicated summary endpoint", async t => {
  const minimum = BasicCompactionEngine.Config.dict.minSummaryTokens;
  const policies = (minimum ? ["large", "small", "minimum"] : ["large", "small"]).map((model, i) => ({
    ...policy, provider: "fixture", model, maxTokens: i ? 1024 : 8192,
    ...(minimum ? { minSummaryTokens: i === 2 ? 512 : 256 } : {}),
  }));
  const x = await unchangedPrefix(t, { modelPolicies: policies });
  let active = 0;
  x.agent.model.current = () => ({ provider: "fixture", model: policies[active].model });
  for (active = 0; active < policies.length; active++) {
    await assert.rejects(x.pressure(), /summary is not smaller/);
    assert.equal(await x.pressure(), null, "an identical policy still defers");
    assert.equal(x.starts(), active + 1);
  }
  if (!minimum) {
    // Older Basic schemas lack the minimum. Exercise the resolved route
    // boundary directly while keeping the maximum fixed.
    active = 1;
    const resolve = x.engine.summaryRoute.bind(x.engine);
    x.engine.summaryRoute = (...args) => ({ ...resolve(...args), minSummaryTokens: 256 });
    await assert.rejects(x.pressure(), /summary is not smaller/);
    assert.equal(await x.pressure(), null);
  }
  assert.deepEqual(x.calls, [8192, 1024, 1024]);
});

test("#237 normal pressure hold cannot suppress a new Thunder dispatch", async t => {
  const prior = process.env.SPINE_THUNDER;
  t.after(() => { if (prior === undefined) delete process.env.SPINE_THUNDER; else process.env.SPINE_THUNDER = prior; });
  delete process.env.SPINE_THUNDER;
  const x = await unchangedPrefix(t);
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(await x.pressure(), null);
  process.env.SPINE_THUNDER = "1";
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(await x.pressure(), null);
  assert.equal(x.calls.length, 2);
});

for (const change of ["window", "reserve"]) test("#237 dedicated summary retries after live main " + change, async t => {
  const x = await unchangedPrefix(t, { summarizationProvider: "separate", summarizationModel: "summary" });
  const { provider, model } = x.route;
  x.append("request/header", { header: { config: { provider, model } }, reason: "change" });
  const main = { context: { contextWindow: 146000 }, defaultMaxTokens: 32000 };
  x.llm.resolveModelInfo = async p => p === provider ? main : { context: { contextWindow: 262000 } };
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(await x.pressure(), null);
  if (change === "window") main.context.contextWindow = 145000;
  else main.defaultMaxTokens = 33000;
  await assert.rejects(x.pressure(), /summary is not smaller/);
  assert.equal(await x.pressure(), null);
  assert.equal(x.calls.length, 2);
});
