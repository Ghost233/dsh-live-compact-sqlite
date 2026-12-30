import assert from "node:assert/strict";
import test from "node:test";
import Entry, { preflightConfig } from "../shell.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessage, createToolResultMessage } from "@deepseek-ai/dsh-llm";
import { usesWindowPressure } from "../adapter.js";
import { appendOnlyReason } from "../penro-route.js";
import { outerCall, setup } from "./helpers/hybrid.mjs";

test("Responses requires both the right adapter and a reasoning model", () => {
  const session = {}, agent = { session };
  const check = (model, api) => appendOnlyReason({}, agent, "auto", { model, api });
  for (const model of ["gpt-6.2", "gpt-6.3-pro", "gpt-6.10", "org/gpt-7-mini", "o3", "o4-mini"]) {
    for (const api of ["responses", "magpie-responses", "openai-responses"]) {
      assert.equal(check(model, api), "responses", model + "/" + api);
    }
    assert.equal(check(model, "openai-completions"), null);
  }
  for (const model of ["gpt-6.1", "deepseek", "glm", "step", "hy", "qwen"]) {
    assert.equal(check(model, "responses"), null);
  }
  const config = { providers: { proxy: { api: "magpie-responses" } } };
  const engine = { providerLayers: () => [{ override: config }] };
  assert.equal(appendOnlyReason(engine, agent, "auto", { provider: "proxy", model: "gpt-6.3" }), "responses");
});

test("only active signed or encrypted assistant items protect the surface", () => {
  for (const block of [
    { type: "reasoning", encrypted_content: "cipher" },
    { type: "reasoning", encryptedContent: "cipher" },
    { type: "thinking", signature: "sig" },
    { type: "redacted_thinking", data: "payload" },
  ]) {
    const message = { role: "assistant", content: [block] };
    const surface = { nodes: [1], contentGeneration: 0 };
    const session = { surface, eventAt: () => ({ type: "assistant/message", data: { message } }) };
    const check = mode => appendOnlyReason({}, { session }, mode);
    assert.equal(check("auto"), "protected-replay");
    assert.equal(check("off"), null);
    surface.nodes = [];
    surface.contentGeneration++;
    assert.equal(check("auto"), null);
    assert.equal(check("on"), "forced");
    assert.equal(appendOnlyReason({}, { session }, "auto", { messages: [message] }), "protected-replay");
    assert.equal(appendOnlyReason({}, { session }, "auto", { messages: [
      { ...message, role: "user" }, { role: "assistant", content: [{ type: "reasoning", text: "plain" }] },
    ] }), null);
  }
});

// DSH keeps pi-ai replay metadata on the source, not in the text block.
function replaySource(route, block, api = "openai-responses") {
  return { ...route, replayState: {
    response: { kind: "pi-ai", version: 2, api, provider: route.provider, model: route.model, stopReason: "stop" },
    blocks: [{ type: "reasoning", ...block }],
  } };
}

test("auto recognizes signed and redacted pi-ai reasoning in prepared messages only when aligned", () => {
  const route = { provider: "bridge", model: "gpt-5.4" };
  const check = (source, type = "reasoning", role = "assistant") => appendOnlyReason({}, { session: {} }, "auto", {
    ...route, messages: [{ role, source: { kind: "model", ...source }, content: [{ type, text: "plain" }] }],
  });
  for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses", "anthropic-messages"]) {
    const signed = replaySource(route, { thinkingSignature: "fixture" }, api);
    assert.equal(check(signed), "protected-replay", api);
    assert.equal(check(replaySource(route, { redacted: true }, api)), "protected-replay");
    assert.equal(check(signed, "text"), null);
    assert.equal(check(signed, "reasoning", "user"), null);
    assert.equal(check({ ...signed, model: "other" }), null);
    assert.equal(check({ ...signed, provider: "other" }), null);
    assert.equal(check({ ...signed, replayState: { ...signed.replayState, blocks: [] } }), null);
  }
  assert.equal(check(replaySource(route, { thinkingSignature: "", redacted: false })), null);
  assert.equal(check(replaySource(route, { type: "text", textSignature: "id" }), "text"), null);
  assert.equal(check(replaySource(route, { type: "tool-call", thoughtSignature: "id" }), "tool-call"), null);
  assert.equal(check(replaySource(route, { thinkingSignature: "fixture" }, "openai-completions")), null);
  assert.equal(check({ ...route, replayState: { blocks: [] } }), null);
});

test("a signed replay in the live surface blocks L2 and invalidates an outstanding L3 grant", async t => {
  const x = await setup(t, { appendOnlyReasoningGuard: "auto" });
  x.begin();
  for (let i = 0; i < 12; i++) x.round("work" + i, "seed evidence\n" + "ok evidence\n".repeat(1700));
  x.end();
  x.begin("continue");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "ok");
  x.notice({ contextWindow: 40000 });
  assert.ok(x.controller().grant);
  const { matches } = await x.context({ action: "find", queries: ["seed evidence"] });
  const args = { action: "fold", changes: [{ start_id: matches[0].id, text: "Completed one check." }] };
  const pair = x.nextStep(), callId = "fold-request";
  const call = { name: "live_compact_context", arguments: JSON.stringify(args) };
  const source = replaySource(x.agent.options, { thinkingSignature: "synthetic" });
  source.replayState.blocks.push({ type: "tool-call" });
  x.append("step/start", pair);
  x.append("assistant/message", { ...pair, stream: [], message: createAssistantMessage({
    source, content: [{ type: "reasoning", text: "ordinary text" }, { type: "tool-call", id: callId, ...call }],
  }) }, { surfaceOp: "append" });
  x.append("tool/call", { ...pair, callId, ...call });
  const before = x.session.seq;
  await assert.rejects(x.context(args, { callId }), /Append-only/);
  assert.equal(x.controller().grant, null);
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), false);
  assert.equal(x.session.seq, before);
  assert.equal(x.engine.stateFor(x.agent).appendOnlyReason, "protected-replay");
  const log = readFileSync(join(process.env.SPINE_SHADOW_DIR, "spine-decisions.jsonl"), "utf8");
  assert.doesNotMatch(log, /synthetic/);
});

test("a late append-only stop preserves a committed cut without hiding a failed follow-up", async t => {
  for (const stop of ["guard", "failure"]) {
    const x = await setup(t, { appendOnlyReasoningGuard: "auto" });
    x.begin();
    for (let i = 0; i < 15; i++) x.round("work" + i);
    x.end();
    x.capture();
    let attempts = 0;
    const commit = x.engine.commitSelectedSpan.bind(x.engine);
    x.engine.commitSelectedSpan = async (...args) => {
      if (++attempts === 2 && stop === "failure") return false;
      return commit(...args);
    };
    const summarize = x.engine.summarize.bind(x.engine);
    x.engine.summarize = async (...args) => {
      const card = await summarize(...args);
      if (attempts === 2) x.engine.liveConfig = { ...x.engine.liveConfig, appendOnlyReasoningGuard: "on" };
      return card;
    };
    const observation = {};
    const completed = await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true, observation });
    assert.equal(attempts, 2);
    assert.equal(x.engine.stateFor(x.agent).localCutCount, 1);
    assert.equal(observation.cuts, 1);
    assert.equal(completed, stop === "guard");
    if (stop === "guard") {
      assert.notEqual(observation.reason, "commit-returned-false");
      const rows = readFileSync(join(process.env.SPINE_SHADOW_DIR, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
      assert.ok(rows.some(r => r.phase === "cut-skip" && r.reason === "append-only"));
    } else {
      assert.equal(observation.reason, "commit-returned-false");
    }
  }
});

test("DeepSeek to Responses to DeepSeek keeps ingress, read and find while pausing cut and fold", async t => {
  const x = await setup(t);
  const deep = { provider: "deepseek", model: "deepseek-chat", api: "openai-completions" };
  const gpt = { provider: "magpie-responses", model: "gpt-6.3" };
  Object.assign(x.agent.options, deep);
  x.begin();
  for (let i = 0; i < 12; i++) x.round("work" + i, "seed evidence " + i + "\n" + "ok evidence\n".repeat(1700));
  x.end();
  x.begin("continue");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "protected");
  const request = route => x.notice({ ...route, contextWindow: 40000 });
  assert.match(request(deep).messages.at(-1).content[0].text, /<live_compact_notice>/);
  assert.ok(x.controller().grant);
  const switchTo = route => x.append("request/header", { header: { config: route }, reason: "change" });
  switchTo(gpt);
  assert.deepEqual(request({ ...gpt, api: "magpie-responses" }).messages, []);
  assert.equal(x.controller().grant, null);
  const before = [...x.session.surface.nodes];
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents()), false);
  const { matches } = await x.context({ action: "find", queries: ["seed evidence"] });
  assert.ok(matches.length);
  await assert.rejects(x.context({ action: "fold", changes: [{ start_id: matches[0].id, text: "new" }] }), /Append-only/);
  const output = await x.tools.ctx.waterfall("tools/post-execute",
    { agent: x.agent, name: "bash", arguments: { command: "pwd" }, callId: "guarded", signal: x.signal },
    { content: [{ type: "text", text: "exact first line\n" + "hello world\n".repeat(15000) }], isError: false },
    async () => ({ kind: "accept" }));
  assert.match(output.content[0].text, /shadow:ingress:guarded/);
  assert.equal((await x.context({ action: "read", target: "ingress:guarded#L1" })).lines[0].text, "exact first line");
  assert.deepEqual([...x.session.surface.nodes], before);
  switchTo(deep);
  assert.match(request(deep).messages.at(-1).content[0].text, /<live_compact_notice>/);
  assert.equal(x.engine.appendOnlyGuard(x.agent), false);
  const rows = readFileSync(join(process.env.SPINE_SHADOW_DIR, "spine-decisions.jsonl"), "utf8")
    .trim().split("\n").map(JSON.parse).filter(r => r.phase === "append-only");
  assert.deepEqual(rows.map(r => r.appendOnlyGuard), [true, false]);
});

const guarded = { provider: "magpie-responses", model: "gpt-6.3", maxTokens: 8192 };
const buildLog = "first line\n" + "build ready ok\n".repeat(1200) + "last line";

async function nearPressure(t, { input = 797000, route = guarded, config = {}, window = 1000000, tool = "bash" } = {}) {
  const x = await setup(t, { auto: true, thresholdRatio: 0.8, headroomTokens: 65536, ...config });
  Object.assign(x.agent.options, route);
  x.begin();
  const context = { provider: route.provider, model: route.model, contextWindow: window };
  x.append("request/context", context);
  x.notice({ ...route, contextWindow: window, priceRates: [1, 1, 1] });
  const pair = x.nextStep();
  const id = "build|fc_test", call = { name: tool, arguments: JSON.stringify({ command: "npm run build" }) };
  x.append("step/start", pair);
  const event = x.append("assistant/message", {
    ...pair, stream: [], message: createAssistantMessage({ source: route, content: [{ type: "tool-call", id, ...call }] }),
    usage: { inputTokens: input, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: input + 100 },
  }, { surfaceOp: "append" });
  if (!x.controller().latestFromUsage) x.controller().observe(event, x.session);
  x.append("tool/call", { ...pair, callId: id, ...call });
  const ingress = (callId = id, name = "bash", extra = {}, text = buildLog) => x.tools.ctx.waterfall("tools/post-execute",
    { agent: x.agent, name, arguments: { command: "npm run build" }, callId, signal: x.signal },
    { content: [{ type: "text", text }], isError: false, value: { kind: "foreground", exitCode: 0 }, ...extra },
    async () => ({ kind: "accept" }));
  return { ...x, ingress, id, pair };
}

test("guarded ingress avoids a pressure crossing without rewriting prior messages", async t => {
  const x = await nearPressure(t);
  const before = x.session.snapshotEvents(), nodes = [...x.session.surface.nodes];
  const tokens = () => x.meter.measure(x.session).totalTokens;
  assert.ok(tokens() < 800000 && tokens() + x.controller().estimate(buildLog) >= 800000);
  const result = await x.ingress();
  assert.ok(result.content, "the normal carry cost leaves this log inline");
  assert.match(result.content[0].text, /shadow:ingress:build[|]fc_test/);
  assert.ok(result.content[0].text.endsWith("[exit code: 0]"));
  assert.deepEqual(x.session.snapshotEvents(), before);
  x.append("tool/result", { ...x.pair, message: createToolResultMessage({
    callId: x.id, content: result.content, isError: false,
  }) }, { surfaceOp: "append" });
  x.append("step/end", x.pair);
  assert.ok(tokens() < 800000);
  assert.deepEqual(x.session.surface.nodes.slice(0, nodes.length), nodes);
  const page = await x.context({ action: "read", target: "ingress:" + x.id, offset: 600, limit: 1 });
  assert.equal(page.lines[0].text, buildLog.split("\n")[599]);
  assert.equal(x.engine.stateFor(x.agent).ingressOffloadCount, 1);
  const log = readFileSync(join(process.env.SPINE_SHADOW_DIR, "spine-decisions.jsonl"), "utf8");
  assert.match(log, /"reason":"append-only-pressure"/);
  assert.equal(await x.engine.finishTurn(x.agent), false);
  assert.equal(x.session.snapshotEvents().some(e => e.surfaceOp?.op === "replace"), false);
});

test("the pressure exception needs a protected route and room for the complete preview", async t => {
  for (const options of [
    { input: 780000 }, // Both versions fit.
    { input: 799800 }, // Even the preview crosses the line.
    { config: { auto: false } },
    { config: { appendOnlyReasoningGuard: "off" } },
    { config: { penroPreset: "paper-v1" } },
    { config: { penroPreset: "experimental" } },
    { config: { modelPolicies: [{ provider: guarded.provider, model: guarded.model, thresholdRatio: 0.85 }] } },
    { route: { ...guarded, provider: "openai-completions" } },
    { route: { provider: guarded.provider, model: guarded.model } },
  ]) {
    const x = await nearPressure(t, options);
    assert.equal((await x.ingress()).content, undefined, JSON.stringify(options));
  }
  const x = await nearPressure(t);
  // A prepared request can lead its durable header or capacity snapshot.
  x.notice({ ...guarded, model: "gpt-7", contextWindow: 1000000, priceRates: [1, 1, 1] });
  assert.equal((await x.ingress()).content, undefined);
  x.notice({ ...guarded, contextWindow: 2000000, priceRates: [1, 1, 1] });
  assert.equal((await x.ingress()).content, undefined);
  x.notice({ ...guarded, contextWindow: 1000000, priceRates: [1, 1, 1] });
  x.agent.model = { current: () => ({ provider: "next", model: "other" }) };
  assert.equal((await x.ingress()).content, undefined);
  delete x.agent.model;
  x.session.requestContext = () => ({ ...guarded, model: "stale", contextWindow: 1000000 });
  assert.equal((await x.ingress()).content, undefined);
});

test("a model-specific headroom limit can trigger guarded ingress before the ratio", async t => {
  const policy = { provider: guarded.provider, model: guarded.model, headroomTokens: 91808 };
  // RC subtracts headroom from the window; earlier versions also reserve 8192 for completion.
  const line = usesWindowPressure() ? 708192 : 700000;
  const config = { thresholdRatio: 0.95, modelPolicies: [policy] };
  const x = await nearPressure(t, { input: line - 3000, window: 800000, config });
  assert.ok((await x.ingress()).content);
});

test("guarded ingress respects user limits, errors, reads, attachments and existing archives", async t => {
  const x = await nearPressure(t);
  const state = x.engine.stateFor(x.agent);
  state.frozen = true;
  assert.equal((await x.ingress()).content, undefined);
  state.frozen = false;
  x.engine.liveConfig = { ingressOffload: false };
  assert.equal((await x.ingress()).content, undefined);
  x.engine.liveConfig = { ingressMinTokens: x.controller().estimate(buildLog) };
  assert.equal((await x.ingress()).content, undefined);
  x.engine.liveConfig = {};
  for (const extra of [
    { isError: true }, { value: { kind: "foreground", exitCode: 1 } },
    { value: { kind: "foreground", exitCode: 0, timedOut: true } }, { value: { kind: "promoted" } },
    { content: [{ type: "text", text: buildLog }, { type: "image", data: "test" }] },
  ]) assert.equal((await x.ingress(x.id, "bash", extra)).content, undefined);
  assert.equal((await x.ingress(x.id, "read")).content, undefined);
  assert.equal((await x.ingress(x.id, "live_compact_context")).content, undefined);
  assert.ok((await x.ingress()).content);
  assert.equal((await x.ingress(x.id, "bash", {}, "new data\n".repeat(1800))).content, undefined);
  assert.equal(state.ingressOffloadCount, 1);
});

test("only completed, successful PTC searches qualify for the pressure exception", async t => {
  const x = await nearPressure(t, { tool: "run_code" });
  const dispatch = (root, name, settled, isError = false) => {
    const data = { rootCallId: root, parentCallId: root, subCallId: root + ":ptc:1", name, arguments: {} };
    x.append("tool/ptc-dispatch-start", data);
    if (settled) x.append("tool/ptc-dispatch", { ...data, isError, content: [{ type: "text", text: "done" }] });
  };
  for (const [id, name, settled, error] of [["read-one", "read", true], ["failed", "grep", true, true], ["pending", "glob", false]]) {
    dispatch(id, name, settled, error);
    assert.equal((await x.ingress(id, "run_code")).content, undefined);
  }
  for (const id of ["duplicate", "reused", "mismatch"]) {
    dispatch(id, "grep", id === "reused");
    if (id === "mismatch") x.append("tool/ptc-dispatch", { rootCallId: id, parentCallId: id,
      subCallId: id + ":ptc:1", name: "glob", isError: false, content: [] });
    else dispatch(id, "grep", true);
    assert.equal((await x.ingress(id, "run_code")).content, undefined);
  }
  dispatch(x.id, "grep", true);
  assert.ok((await x.ingress(x.id, "run_code")).content);
});

test("append-only configuration overrides the environment", async t => {
  const key = "SPINE_APPEND_ONLY_GUARD", prior = process.env[key];
  t.after(() => { if (prior == null) delete process.env[key]; else process.env[key] = prior; });
  process.env[key] = "on";
  for (const [mode, expected] of [[undefined, true], ["auto", false], ["off", false], ["on", true]]) {
    const x = await setup(t, { appendOnlyReasoningGuard: mode });
    x.begin();
    assert.equal(x.engine.appendOnlyGuard(x.agent), expected);
  }
});

test("prepared request protects a delayed commit before its durable header catches up", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ provider: "proxy", model: "gpt-7", api: "responses" });
  assert.equal(x.engine.appendOnlyGuard(x.agent), true);
  x.notice({ provider: "proxy", model: "gpt-7", api: "openai-completions" });
  assert.equal(x.engine.appendOnlyGuard(x.agent), false);
  x.notice({ provider: "proxy", model: "gpt-7", api: "responses" });
  x.append("request/header", { header: { config: { provider: "other", model: "glm" } }, reason: "change" });
  assert.equal(x.engine.appendOnlyGuard(x.agent), false);
});

const responses = { provider: "magpie-responses", model: "project/gpt-6.3" };
const replayConfig = { bigGate: 100000, appendOnlyReasoningGuard: "auto", statelessResponsesRoutes: [responses] };

async function replayFixture(t, config = replayConfig) {
  const x = await setup(t, config);
  Object.assign(x.agent.options, responses);
  x.begin();
  x.append("request/context", { ...responses, contextWindow: 40000 });
  const send = (extra = {}) => x.notice({
    ...responses, api: "magpie-responses", contextWindow: 40000, messages: x.session.deriveMessages(), ...extra,
  });
  return { ...x, send };
}

test("an explicitly stateless Responses route can commit and recall an L2 cut", async t => {
  const x = await replayFixture(t);
  for (let i = 0; i < 15; i++) x.round("local" + i);
  x.end();
  x.capture();
  assert.equal(x.engine.appendOnlyGuard(x.agent), true, "the route declaration alone is insufficient");
  x.send();
  const before = x.meter.measure(x.session).totalTokens;
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  const card = x.session.snapshotEvents().find(e => e.data?.source?.kind === "spine-checkpoint");
  assert.ok(card);
  assert.ok(x.meter.measure(x.session).totalTokens < before);
  const page = await x.context({ action: "read", target: "cut:" + card.data.source.compactionId });
  assert.ok(page.totalLines > 1);
  assert.equal(x.engine.appendOnlyGuard(x.agent), true, "replacement requires a fresh request");
  x.send();
  assert.equal(x.engine.appendOnlyGuard(x.agent), false);
});

async function foldFixture(t, config) {
  const x = await replayFixture(t, config);
  for (let i = 0; i < 12; i++) x.round("work" + i, "seed evidence " + i + "\n" + "ok evidence\n".repeat(1700));
  x.end();
  x.begin("continue");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "protected");
  const request = x.send();
  const { matches } = await x.context({ action: "find", queries: ["seed evidence"] });
  const args = { action: "fold", changes: [{ start_id: matches[0].id, text: "Completed one check." }] };
  return { ...x, request, args };
}

test("an explicitly stateless Responses route can use the normal L3 grant, archive and read path", async t => {
  const x = await foldFixture(t);
  assert.equal(x.request.messages.at(-1).source.kind, "live-compact-notice");
  const outer = outerCall(x);
  const before = x.meter.measure(x.session).totalTokens;
  const result = await x.context(x.args, outer.exec);
  outer.finish();
  assert.match(result.folded[0], /^fold:/);
  assert.ok(x.meter.measure(x.session).totalTokens < before);
  const page = await x.context({ action: "read", target: result.folded[0], query: "seed evidence" });
  assert.ok(page.lines.some(line => line.text.includes("seed evidence")));
  assert.equal(x.controller().grant, null);
});

test("stateless Responses declarations are exact per route, local to the plugin and opt-in", () => {
  const config = Entry.Config(replayConfig);
  assert.deepEqual(config.statelessResponsesRoutes.get(), [responses]);
  assert.equal(Object.hasOwn(preflightConfig(config), "statelessResponsesRoutes"), false);
  assert.throws(() => Entry.Config({ statelessResponsesRoutes: [{ model: responses.model }] }), /provider/);
  assert.throws(() => Entry.Config({ statelessResponsesRoutes: true }), /statelessResponsesRoutes/);
});

test("a declaration never grants an unverified route, chained request or opaque history", async t => {
  const x = await replayFixture(t);
  x.round("first", "ok");
  const blocked = (options = {}) => {
    x.send(options);
    return x.engine.appendOnlyGuard(x.agent);
  };
  for (const rules of [[], [{ ...responses, model: "gpt-6.3" }], [{ ...responses, provider: "other" }],
    [{ ...responses, model: "*" }]]) {
    x.engine.liveConfig = { ...replayConfig, statelessResponsesRoutes: rules };
    assert.ok(blocked());
  }
  x.engine.liveConfig = { ...replayConfig, appendOnlyReasoningGuard: "on" };
  assert.ok(blocked());
  x.engine.liveConfig = Entry.Config(replayConfig);
  assert.equal(blocked(), false);
  for (const extra of [{ previous_response_id: "prior" }, { previousResponseId: "prior" },
    { conversation: { id: "prior" } }, { store: true }, { messages: [] }]) assert.ok(blocked(extra));
  const messages = x.session.deriveMessages();
  const withAssistant = change => messages.map(m => m.role === "assistant" ? change(m) : m);
  for (const block of [{ type: "reasoning", text: "plain" }, { type: "reasoning", encrypted_content: "opaque" },
    { type: "thinking", signature: "sig" }, { type: "redacted_thinking" },
    { type: "tool-call", thoughtSignature: "sig" }, { type: "text", text: "hello", textSignature: "sig" }]) {
    assert.ok(blocked({ messages: withAssistant(m => ({ ...m, content: [block] })) }));
  }
  assert.ok(blocked({ messages: withAssistant(m => ({ ...m, source: { ...m.source, replayState: {} } })) }));
  assert.ok(blocked({ messages: withAssistant(m => ({ ...m, source: { ...m.source, model: "foreign" } })) }));
  assert.equal(blocked(), false);
  x.agent.model = { current: () => ({ provider: "other", model: "other" }) };
  assert.ok(x.engine.appendOnlyGuard(x.agent));
  x.agent.model.current = () => { throw Error("unavailable"); };
  assert.ok(blocked());
  delete x.agent.model;
  x.session.requestContext = () => ({ ...responses, model: "other" });
  assert.ok(blocked());
  x.session.requestContext = () => undefined;
  assert.ok(blocked());
});

test("a replay declaration needs a full request for this exact session, with no continuation hints", async t => {
  const x = await replayFixture(t);
  x.round("visible", "ok");
  const messages = x.session.deriveMessages();
  const options = { ...responses, sessionId: x.session.id, messages };
  const check = extra => x.engine.appendOnlyGuard(x.agent, { ...options, ...extra });
  assert.equal(check({}), false);
  assert.equal(check({ sessionId: "other" }), true);
  assert.equal(check({ provider: undefined }), true);
  assert.equal(check({ model: undefined }), true);
  x.agent.options.previous_response_id = "bound";
  assert.equal(check({}), true);
  delete x.agent.options.previous_response_id;
  for (const extra of [{ replayState: {} }, { signature: "opaque" }]) {
    const changed = messages.map(m => m.role === "assistant" ? { ...m, ...extra } : m);
    assert.equal(check({ messages: changed }), true);
  }
  const hidden = messages.map(m => m.role === "assistant" ? { ...m, source: { ...m.source, privateState: {} } } : m);
  assert.equal(check({ messages: hidden }), true);
  assert.equal(check({}), false);
});

test("new opaque assistant state revokes an existing L3 grant before a fold can commit", async t => {
  const x = await foldFixture(t);
  assert.ok(x.controller().grant);
  // The response to the granted request itself can require private replay state.
  x.agent.options.replayState = { response: { kind: "opaque" }, blocks: [{ type: "tool-call" }] };
  const outer = outerCall(x);
  assert.ok(outer.event.data.message.source.replayState);
  const before = x.session.seq;
  await assert.rejects(x.context(x.args, outer.exec), /Append-only/);
  assert.equal(x.session.seq, before);
  assert.equal(x.controller().grant, null);
  outer.finish();
  assert.equal(await x.engine.finishTurn(x.agent), false);
  assert.ok(x.engine.appendOnlyGuard(x.agent));
});

test("revoking the route declaration during a pending L2 commit leaves the original intact", async t => {
  const x = await replayFixture(t);
  for (let i = 0; i < 15; i++) x.round("local" + i);
  x.end();
  x.capture();
  x.send();
  const summarize = x.engine.summarize.bind(x.engine);
  let reached = false;
  x.engine.summarize = async (...args) => {
    const result = await summarize(...args);
    reached = true;
    x.engine.liveConfig = { appendOnlyReasoningGuard: "auto" };
    return result;
  };
  const before = x.session.seq;
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.ok(reached);
  assert.equal(x.session.seq, before);
  assert.ok(x.engine.appendOnlyGuard(x.agent));
});

test("#194 protected ingress archives only when the preview avoids the adjusted pressure line", async t => {
  // Before RC the adjusted headroom binds at 113900; on RC the 80% ratio binds at 209600.
  const line = usesWindowPressure() ? 209600 : 113900;
  const preview = 650;
  const cases = new Set([67000, 112000, line - 4001, line - 4000, line - 801, line - 800,
    line - preview - 1, line - preview]);
  for (const used of cases) await t.test(String(used), async t => {
    const x = await nearPressure(t, { input: used, window: 262000, route: { ...guarded, maxTokens: 128000 },
      config: { headroomTokens: undefined, appendOnlyReasoningGuard: "on" } });
    const measure = x.meter.measure.bind(x.meter);
    t.mock.method(x.meter, "measure", (...args) => ({ ...measure(...args), totalTokens: used }));
    t.mock.method(x.controller(), "estimate", text => text === buildLog ? 4000 : preview);
    // An expected re-read makes ordinary cost-based offload unattractive.
    t.mock.method(x.controller().policy, "getOffloadPrior", () => 1);
    const pressure = t.mock.method(x.engine, "avoidsGuardedPressure");
    const result = await x.ingress();
    assert.equal(pressure.mock.callCount(), 1);
    assert.equal(pressure.mock.calls[0].arguments[3], preview);
    const crosses = used + 4000 >= line && used + preview < line;
    assert.equal(pressure.mock.calls[0].result, crosses);
    if (!crosses) assert.equal(result.content, undefined);
    else assert.match(result.content[0].text, /shadow:ingress:build/);
    assert.equal(x.engine.stateFor(x.agent).ingressOffloadCount ?? 0, crosses ? 1 : 0);
  });
});

test("#194 protected pressure cannot override the modern preview limit", async t => {
  const used = (usesWindowPressure() ? 209600 : 113900) - 801;
  const x = await nearPressure(t, { input: used, window: 262000, route: { ...guarded, maxTokens: 128000 },
    config: { headroomTokens: undefined, appendOnlyReasoningGuard: "on" } });
  // Even the compact excerpt is too expensive, though 800 would avoid pressure.
  t.mock.method(x.controller(), "estimate", text => text === buildLog ? 4000 : 800);
  const pressure = t.mock.method(x.engine, "avoidsGuardedPressure");
  assert.equal((await x.ingress()).content, undefined);
  assert.equal(pressure.mock.callCount(), 0);
  assert.equal(x.engine.stateFor(x.agent).ingressOffloadCount ?? 0, 0);
});
