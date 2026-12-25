import { createAssistantMessage } from "@deepseek-ai/dsh-llm";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appendOnlyReason } from "../penro-route.js";
import { setup } from "./helpers/hybrid.mjs";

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
