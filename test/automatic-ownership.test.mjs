import assert from "node:assert/strict";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Spine from "../index.js";
import { createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { setup } from "./helpers/hybrid.mjs";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { rewritePresetConfig } from "../gate.js";
import Entry from "../shell.js";
import { owns, ownsAutomatic } from "../penro-host.js";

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

test("#194 pressure alone uses the 15% reserve while protected", async t => {
  const x = await fixture(t);
  for (const total of [69000, 84000, 105000, 113899]) assert.equal(await x.pressure(total), null);
  assert.equal(x.calls.length, 0);
  assert.ok(await x.pressure(113900));
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].maxTokens, 20100);
  assert.equal(x.engine.config.maxTokens, 65536);
  assert.equal(x.engine.config.headroomTokens, 65536);
  const log = decisions().find(row => row.reason === "protected-replay-headroom");
  assert.deepEqual([log.previousThresholdTokens, log.thresholdTokens, log.headroomTokens, log.messageBudgetTokens],
    [68464, 113900, 20100, 134000]);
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
  assert.ok(log.some(row => row.thresholdTokens === 113900));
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
    assert.ok(await x.pressure(69000));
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
  assert.deepEqual([log.thresholdTokens, log.headroomTokens], [77520, 16384]);
});

test("#194 invalid message, pressure and retention budgets reach the original host error", async t => {
  for (const [window, config, detail] of [
    [128000, {}, /no message budget/],
    [193536, {}, /no pressure budget/],
    [262000, { retainTail: true, retainTokens: 70000 }, /retainTokens/],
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
      else await x.step(69000, { modelSelection });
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
  assert.ok(await x.pressure(72000));
  assert.equal(x.calls.length, 1);
  const [options] = x.calls;
  const prices = options.messages.map(message => x.meter.estimateMessage(message));
  assert.deepEqual(prices.slice(0, 5), Array(5).fill(12000));
  assert.ok(prices.length > 5 && prices.at(-1) > 0, "include the appended summary instruction");
  assert.ok(options.maxTokens > 0 && options.maxTokens <= 16384);
  assert.ok(prices.reduce((sum, tokens) => sum + tokens, 0) + options.maxTokens < 96000);
  assert.equal(x.engine.config.maxTokens, 65536);
  assert.equal(decisions().find(row => row.reason === "protected-replay-headroom").thresholdTokens, 71424);
});

test("#194 implicit headroom respects explicit global and route summary limits", async t => {
  for (const [name, config, max] of [
    ["explicit old default", { maxTokens: 65536 }, 65536],
    ["route override", { modelPolicies: [{ ...reasoningRoute, maxTokens: 32768 }] }, 32768],
  ]) await t.test(name, async t => {
    const x = await fixture(t, config);
    assert.ok(await x.pressure(113900));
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
  assert.equal(decisions().find(row => row.reason === "protected-replay-headroom").thresholdTokens, 113900);
  assert.equal(x.calls.length, 0);
});

test("#194 ingress agrees with protected pressure at 113900 instead of 68464", async t => {
  const x = await fixture(t);
  const request = { ...reasoningRoute, contextWindow: 262000 };
  for (const [used, expected] of [[67000, false], [112000, true], [113100, false]]) {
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
    assert.ok(await x.pressure(113900));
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
  await x.pressure(113900);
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
      await assert.rejects(x.pressure(113900), /ownership lost/);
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
    await assert.rejects(x.pressure(113900), /ownership lost/);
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
    await assert.rejects(x.pressure(113900), /ownership lost/);
    assert.ok(switched);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(x.session.surface.replaceGeneration, 0);
  });
}
