import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessage, createToolResultMessage } from "@deepseek-ai/dsh-llm";
import * as sessions from "@deepseek-ai/dsh-session";
import { setup, sessionLog } from "./helpers/hybrid.mjs";
import { mountPtc } from "./helpers/ptc.mjs";
import { toolOperation } from "dsh-live-compact/tool-operation";

async function ptc(t) {
  const x = await setup(t, {}, undefined, undefined, { mode: "ptc" });
  await mountPtc(x.ctx, x.root, x.session);
  x.begin();
  x.round("source", "important prior artifact\n".repeat(8000));
  x.end();
  x.begin();
  const tools = typeof x.tools.setExecutor === "function" ? x.modelTools() : undefined;
  const text = x.notice({ contextWindow: 12000, tools }).messages.at(-1).content[0].text;
  assert.ok(text.includes("Call run_code alone with only await tools.live_compact_context({action:'fold',changes:[{start_id,end_id,text}]}). Use tools.live_compact_context({action:'find',queries:[...]}) to inspect groups."));
  return x;
}

async function runCode(x, code) {
  const { append, tools, agent, signal } = x;
  const log = { turn: 2, step: 1 };
  const args = { code, description: "Review prior work" };
  const call = { type: "tool-call", id: "outer", name: "run_code", arguments: JSON.stringify(args) };
  append("step/start", log);
  append("assistant/message", {
    ...log, stream: [], message: createAssistantMessage({ source: agent.options, content: [call] }),
  }, { surfaceOp: "append" });
  let result;
  if (sessions.Session && typeof tools.setExecutor !== "function") {
    const event = append("tool/call", { ...log, callId: call.id, name: call.name, arguments: call.arguments });
    result = await tools.execute({ name: call.name, callId: call.id, agent, arguments: args, signal });
    // On 0.2.0 the agent loop owns logging. Later batch executors take log.
    append("tool/result", {
      ...log, message: createToolResultMessage({ callId: call.id, content: result.content, isError: result.isError }),
    }, { surfaceOp: "append", sourceEventSeqs: [event.seq] });
  } else {
    const batch = await tools.execute({ calls: [call], agent, log, signal });
    result = batch.results[0].result;
  }
  append("step/end", log);
  x.end();
  x.begin("Confirm the outcome");
  const next = { turn: 3, step: 1 };
  append("step/start", next);
  append("assistant/message", {
    ...next, stream: [], message: createAssistantMessage({ source: agent.options, content: [{ type: "text", text: "Done" }] }),
  }, { surfaceOp: "append" });
  append("step/end", next);
  x.end();
  return result;
}

function fold(x, action) {
  const [id] = x.controller().grant.spans.keys();
  return "await tools.live_compact_context(" + JSON.stringify({
    action, changes: [{ start_id: id, end_id: id, text: "Prior work complete." }],
  }) + ")";
}

for (const action of ["fold", "replace"]) test("PTC run_code " + action + " retains the outer pair across strict V4 reopen", async (t) => {
  const x = await ptc(t);
  const { session } = x;
  const { backend, reopen } = await sessionLog(x);
  const handle = await backend().create(session.header);
  let cursor = 0;
  x.ctx.sessions.flush = async () => {
    const events = session.snapshotEvents();
    await handle.append(events.slice(cursor));
    await handle.flush();
    cursor = events.length;
  };
  const first = session.seq;
  try {
    const result = await runCode(x, fold(x, action));
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const events = session.snapshotEvents().slice(first);
    assert.deepEqual(events.slice(0, 9).map(e => e.type), [
      "step/start", "assistant/message", "tool/call", "tool/ptc-dispatch-start",
      "compaction/prune", "user/message", "tool/ptc-dispatch", "tool/result", "step/end",
    ]);
    const [, outer, , start, prune, card, dispatch, end] = events;
    assert.equal(cursor, card.seq + 1, "fold must flush before the inner dispatch returns");
    assert.equal(card.surfaceOp.op, "replace");
    assert.ok(card.surfaceOp.endSeq < outer.seq);
    assert.ok(!prune.data.shadowedSeqs.includes(outer.seq));
    assert.equal(start.data.rootCallId, "outer");
    assert.equal(start.data.subCallId, "outer:ptc:1");
    assert.equal(dispatch.data.subCallId, start.data.subCallId);
    assert.equal(dispatch.data.isError, false);
    assert.equal(end.data.message.toolCallId, "outer");
    const pos = session.surface.nodes.indexOf(outer.seq);
    assert.ok(pos >= 0);
    assert.equal(session.surface.nodes[pos + 1], end.seq);
    await x.ctx.sessions.flush();
  } finally {
    await handle.close();
  }
  await reopen();
});

test("PTC rejects a fold after find in the same program", async (t) => {
  const x = await ptc(t);
  const result = await runCode(x, 'await tools.live_compact_context({action:"find",queries:["artifact"]});' + fold(x, "fold"));
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Fold must be called alone/);
  assert.equal(x.session.snapshotEvents().some(e => e.type === "compaction/prune"), false);
});

test("PTC seals the program before later side effects or context access", async (t) => {
  const x = await ptc(t);
  let writes = 0;
  x.tools.register({
    name: "mutate", host: "independent", description: "Count writes",
    parameters: { type: "object", properties: {} }, isConcurrencySafe: () => false,
    output: { schema: { type: "string" }, render: () => [] },
    async execute() { writes++; return "changed"; },
  });
  const result = await runCode(x, fold(x, "replace") +
    '; try { await tools.mutate({}) } catch {} await tools.live_compact_context({action:"find",queries:["artifact"]})');
  assert.equal(result.isError, true);
  assert.equal(writes, 0);
  const events = x.session.snapshotEvents();
  assert.equal(events.filter(e => e.type === "compaction/prune").length, 1);
  const dispatches = events.filter(e => e.type === "tool/ptc-dispatch");
  assert.deepEqual(dispatches.map(e => [e.data.name, e.data.isError]), [
    ["live_compact_context", false], ["mutate", true], ["live_compact_context", true],
  ]);
});

for (const [source, mixed] of ["kind", "meta", "operation"].flatMap(source => [[source, false], [source, true]])) {
  test(`PTC: third-party reader via ${source} (${mixed ? "read + edit" : "read"})`, async t => {
    let publishedMeta = false;
    const x = await setup(t, {}, undefined, undefined, { mode: "ptc" });
    const text = "a".repeat(14000);
    x.tools.register({
      name: "library", description: "Fixture", host: "independent",
      parameters: { type: "object", properties: { op: { type: "string" } } },
      output: { schema: { type: "string" }, render: (_, value) => [{ type: "text", text: value }],
        ...(source !== "kind" && { presentationMeta(args) {
          publishedMeta = true;
          if (source === "operation") {
            const reading = args.op === "get";
            return toolOperation({ operation: reading ? "read" : "write", mutates: !reading,
              resultKind: reading ? "content" : "receipt" });
          }
          return { liveCompact: { ingress: args.op === "get" ? "read" : "default" } };
        } }),
      },
      ...(source === "kind" && { presentCall: args => ({ card: "generic", title: "Library",
        kind: args.op === "get" ? "read" : "edit" }) }),
      async execute(args) { return args.op === "get" ? text : "done"; },
    });
    await mountPtc(x.ctx, x.root, x.session);
    x.begin();
    x.end();
    x.begin();
    x.notice({ contextWindow: 200000, cost: [2, 0.5, 8] });
    x.controller().latest = 90000;
    const program = 'const text = await tools.library({op:"get"});' +
      (mixed ? 'await tools.library({op:"edit"});' : "") +
      'if (typeof inspect === "function") inspect(text); else console.log(text)';
    const result = await runCode(x, program);
    assert.equal(result.isError, false, JSON.stringify(result.content).slice(0, 300));
    // DSH 0.2.0 never invokes output.presentationMeta. No signal means ordinary pricing.
    if (mixed || (source !== "kind" && !publishedMeta)) assert.match(result.content[0].text, /shadow:ingress:outer/);
    else assert.ok(result.content[0].text.includes(text), "pure reader should be delivered intact");
  });
}
