import assert from "node:assert/strict";
import test from "node:test";
import { createToolResultMessage } from "@deepseek-ai/dsh-llm";
import { archive } from "../penro-vault.js";
import { outerCall, setup } from "./helpers/hybrid.mjs";

const route = { provider: "antigravity", model: "gemini-helium", contextWindow: 3000 };
async function fixture(t) {
  const x = await setup(t);
  Object.assign(x.agent.options, route);
  x.begin();
  for (let i = 0; i < 4; i++) x.round("log" + i, "reference evidence\n".repeat(1000));
  x.end();
  x.begin("continue");
  assert.match(x.notice(route).messages.at(-1).content[0].text, /live_compact_notice/);
  x.args = { action: "fold", changes: [{ start_id: [...x.controller().grant.spans.keys()][0], text: "done" }] };
  return x;
}

for (const callId of ["agy-mcp-external", "unmirrored"]) {
  test("#158 missing outer call suppresses only bridge notices, preserves recall and native routes: " + callId, async t => {
    const x = await fixture(t);
    const before = [...x.session.surface.nodes];
    await assert.rejects(x.context(x.args, { callId }),
      new Error("Fold is unavailable on out-of-band MCP bridge turns (no matching trailing tool call)"));
    assert.deepEqual([...x.session.surface.nodes], before);
    assert.equal(x.controller().grant, null);
    assert.equal(x.controller().turnFoldRejections, 0);
    x.end();
    x.begin("continue again");
    x.controller().observe({ type: "turn/start" }, x.session);
    assert.deepEqual(x.notice(route).messages, []);
    archive(x.engine, x.agent, "ingress:proof", "archived evidence");
    const page = await x.context({ action: "read", target: "ingress:proof" }, { callId });
    assert.equal(page.lines[0].text, "archived evidence");
    assert.ok((await x.context({ action: "find", queries: ["reference evidence"] }, { callId })).matches.length);
    x.engine.dropSessionState(x.session.id);
    x.engine.stateFor(x.agent);
    assert.deepEqual(x.notice(route).messages, []);
    assert.ok(x.notice({ ...route, provider: "native" }).messages.length);
    assert.deepEqual(x.notice(route).messages, []);
  });
}

test("#158 a bundled call still consumes the grant without disabling native notices", async t => {
  const x = await fixture(t);
  const outer = outerCall(x, { siblings: [{ id: "other", name: "shell", arguments: "{}" }] });
  await assert.rejects(x.context(x.args, outer.exec), new Error("Fold must be called alone"));
  assert.equal(x.controller().grant, null);
  outer.finish();
  assert.ok(x.notice(route).messages.length);
});

test("#158 a synthetic read identifies the bridge early, preserving L1 and L2", async t => {
  const x = await fixture(t);
  await x.context({ action: "read", target: "fold:index" }, { callId: "agy-mcp-read" });
  assert.deepEqual(x.notice(route).messages, []);
  const exec = { agent: x.agent, name: "bash", arguments: { command: "pwd" }, callId: "agy-mcp-log", signal: x.signal };
  const result = await x.tools.ctx.waterfall("tools/post-execute", exec,
    { content: [{ type: "text", text: "large payload\n".repeat(18000) }] }, () => ({ kind: "accept" }));
  assert.match(result.content[0].text, /shadow:ingress:agy-mcp-log/);
  // The initial 3K route forced an L3 invitation. Give L2 a real budget
  // on the next request, preserving the bridge identity.
  assert.deepEqual(x.notice({ ...route, contextWindow: 160000 }).messages, []);
  for (let i = 0; i < 13; i++) x.round("follow-up" + i);
  x.end();
  x.capture();
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.ok(x.engine.stateFor(x.agent).localCutCount > 0);
  assert.equal(x.engine.stateFor(x.agent).stageFoldCount ?? 0, 0);
});

test("#158 a parallel sibling that already returned does not turn the route into a bridge", async t => {
  const x = await fixture(t);
  const outer = outerCall(x, { siblings: [{ id: "other", name: "shell", arguments: "{}" }] });
  const { turn, step } = outer.event.data;
  const finish = callId => x.append("tool/result", {
    turn, step, message: createToolResultMessage({ callId, content: [{ type: "text", text: "ok" }], isError: false }),
  }, { surfaceOp: "append" });
  finish("other");
  await assert.rejects(x.context(x.args, outer.exec), new Error("Fold must be called alone"));
  assert.equal(x.controller().grant, null);
  finish(outer.exec.callId);
  x.append("step/end", { turn, step });
  assert.ok(x.notice(route).messages.length);
});

test("#158 switching between two bridge routes does not re-arm either notice", async t => {
  const x = await fixture(t);
  const second = { ...route, provider: "workbuddy" };
  for (const [i, options] of [route, second].entries()) {
    if (i) assert.ok(x.notice(options).messages.length);
    await x.context({ action: "read", target: "fold:index" }, { callId: "agy-mcp-" + i });
  }
  assert.ok(x.notice({ ...route, provider: "native" }).messages.length);
  for (const options of [route, second]) assert.deepEqual(x.notice(options).messages, []);
});

test("ordinary agy-mcp tool execution suppresses the very first L3 notice while keeping L1/L2 and native routes", async t => {
  const x = await setup(t);
  Object.assign(x.agent.options, route);
  x.begin();
  for (let i = 0; i < 4; i++) x.round("log" + i, "reference evidence\n".repeat(1000));
  const exec = { agent: x.agent, name: "bash", arguments: { command: "pwd" }, callId: "agy-mcp-first-tool", signal: x.signal };
  const result = await x.tools.ctx.waterfall("tools/post-execute", exec,
    { content: [{ type: "text", text: "ok" }] }, () => ({ kind: "accept" }));
  assert.equal(result.kind, "accept");
  x.end();
  x.begin("continue");
  assert.deepEqual(x.notice(route).messages, []);
  const bigExec = { agent: x.agent, name: "bash", arguments: { command: "cat" }, callId: "agy-mcp-big", signal: x.signal };
  const offloaded = await x.tools.ctx.waterfall("tools/post-execute", bigExec,
    { content: [{ type: "text", text: "large payload\n".repeat(18000) }] }, () => ({ kind: "accept" }));
  assert.match(offloaded.content[0].text, /shadow:ingress:agy-mcp-big/);
  assert.ok(x.notice({ ...route, provider: "native" }).messages.length);
});

test("vetoed agy-mcp tool call still suppresses the first L3 notice on that route", async t => {
  const x = await setup(t);
  Object.assign(x.agent.options, route);
  x.begin();
  for (let i = 0; i < 4; i++) x.round("log" + i, "reference evidence\n".repeat(1000));
  const exec = { agent: x.agent, name: "bash", arguments: { command: "rm" }, callId: "agy-mcp-vetoed", signal: x.signal };
  const result = await x.tools.ctx.waterfall("tools/post-execute", exec,
    { content: [{ type: "text", text: "denied" }] }, () => ({ kind: "deny", reason: "policy" }));
  assert.equal(result.kind, "deny");
  x.end();
  x.begin("continue");
  assert.deepEqual(x.notice(route).messages, []);
  assert.ok(x.notice({ ...route, provider: "native" }).messages.length);
});

test("mirrored agytc tool calls suppress the first L3 notice on resumed sessions without tainting a switched route", async t => {
  const x = await setup(t);
  Object.assign(x.agent.options, route);
  x.begin();
  x.append("request/context", { ...route });
  for (let i = 0; i < 4; i++) x.round("agytc-resume-" + i, "reference evidence\n".repeat(1000));
  x.end();
  x.begin("resumed turn");
  // Even before a new request/context event lands, a different route must not be tainted.
  assert.ok(x.notice({ ...route, provider: "native", model: "native-model" }).messages.length);
  // The antigravity route itself IS suppressed before any live_compact_context call.
  assert.deepEqual(x.notice(route).messages, []);
  // After switching to native with a new request/context boundary, native still gets notices.
  x.append("request/context", { provider: "native", model: "native-model", contextWindow: 3000 });
  assert.ok(x.notice({ ...route, provider: "native", model: "native-model" }).messages.length);
});

for (const origin of [null, route, { provider: route.provider }]) {
  test("#211 unverified or different segment cannot disable the effective route " + JSON.stringify(origin), async t => {
    const x = await setup(t);
    Object.assign(x.agent.options, route);
    x.begin();
    if (origin) x.append("request/context", origin);
    for (let i = 0; i < 4; i++) x.round("agytc-previous-" + i, "reference evidence\n".repeat(1000));
    x.end();
    Object.assign(x.agent.options, { provider: "native", model: "native-model" });
    x.begin("continue");
    assert.ok(x.notice({ provider: undefined, model: undefined, contextWindow: 3000 }).messages.length);
  });
}
