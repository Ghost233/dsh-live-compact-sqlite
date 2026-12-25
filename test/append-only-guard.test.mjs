import assert from "node:assert/strict";
import test from "node:test";
import Entry, { preflightConfig } from "../shell.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
const replayConfig = { appendOnlyReasoningGuard: "auto", statelessResponsesRoutes: [responses] };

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
