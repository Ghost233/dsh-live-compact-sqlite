import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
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

async function runCode(x, code, { continueTurn = false } = {}) {
  const { append, tools, agent, signal } = x;
  const log = x.nextStep();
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
  if (continueTurn) return result;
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

// A single user turn can contain many disjoint work ranges in ops-ptc.
// Keep the same work and change only the spacing of the three larger results.
for (const [layout, contextWindow, largeCount, invalid] of [
  ["alternating", 1_000_000, 2],
  ["alternating", 1_000_000, 2, "dsh-ops:batching-guidance"],
  ["alternating", 1_000_000, 2, "runtime-context"],
  ["alternating", 1_000_000, 2, "unlisted work"],
  ["spread", 1_000_000, 0],
  ["spread", 450_000, 1],
]) test(`PTC routine fold: ${layout} work at ${contextWindow}${invalid ? " rejects " + invalid : ""}`, async t => {
  const x = await setup(t, { localCut: false, billingMode: "metered" }, undefined, undefined, { mode: "ptc" });
  await mountPtc(x.ctx, x.root, x.session);
  const tools = typeof x.tools.setExecutor === "function" ? x.modelTools() : undefined;
  const opts = { contextWindow, priceRates: [1, 1, 1], tools };
  // Repetition counts model the reported sizes. The host meter prices the actual messages.
  const sizes = Array.from({ length: 24 }, (_, i) => i % 2 ? 3000 : 1800);
  sizes.splice(0, 8, 4721, 281, 1605, 435, 2067, 644, 1898, 352);
  const slots = layout === "alternating" ? [12, 14, 16] : [12, 18, 22];
  for (const [i, slot] of slots.entries()) sizes[slot] = [20959, 18067, 12995][i];

  const work = [];
  const separators = [];
  x.begin("Inspect the logs");
  x.notice(opts);
  for (const [i, size] of sizes.entries()) {
    if (i) {
      const text = "Context " + i;
      const source = i % 2
        ? { kind: "runtime-context", form: "snapshot", sections: [{ name: "mode", text }] }
        : { kind: "plugin", plugin: "dsh-ops:batching-guidance", form: "notice", summary: text };
      separators[i] = source.plugin ?? source.kind;
      x.append("user/message", createUserMessage({ source, content: [{ type: "text", text }] }), { surfaceOp: "append" });
    }
    x.round("work" + i, " log".repeat(size), "run_code", { code: "inspect(" + i + ")" });
    work.push(x.session.surface.nodes.slice(-2));
  }
  x.end();
  x.begin("Continue");
  const c = x.controller();
  const decide = t.mock.method(c.policy, "decide");
  // Let the completed work accrue rent. A global proposal can precede a viable notice.
  let request = x.notice(opts);
  for (let i = 1; i < 20 && !request.messages.length; i++) {
    assert.equal(c.grant, null);
    x.round("followup" + i, "ok", "run_code", { code: "inspectMore(" + i + ")" });
    request = x.notice(opts);
  }
  const decision = decide.mock.calls.at(-1).result;
  assert.equal(decision.mode, "done");
  assert.equal(decision.urgent, false);
  assert.equal(decision.shouldNotify, true);
  assert.ok(decision.candidateIds.length > 4);
  if (!largeCount) {
    assert.equal(request.messages.length, 0);
    assert.equal(c.grant, null);
    return;
  }

  assert.equal(request.messages.length, 1);
  const notice = request.messages[0].content[0].text;
  assert.match(notice, /Call run_code alone/);
  assert.equal(c.grant.maxChanges, 4);
  const spans = [...c.grant.spans.values()];
  const start = work.findIndex(pair => pair.join(",") === spans[0]);
  assert.ok(start >= 8, "skip the small leading ranges");
  const expected = work.slice(start, start + 4);
  assert.deepEqual(spans, expected.map(pair => pair.join(",")));
  assert.equal(slots.filter(i => i >= start && i < start + 4).length, largeCount);
  const ids = [...c.grant.allowed];
  assert.equal(ids.length, 4);
  for (const id of decision.candidateIds) assert.equal(notice.includes(id), c.grant.allowed.has(id));
  const before = [...x.session.surface.nodes];
  const changes = ids.map(start_id => ({ start_id, text: "Completed " + start_id }));
  // Submit a valid edit first to catch partial writes on a later rejection.
  if (invalid === "unlisted work") {
    changes.at(-1).start_id = decision.candidateIds.at(-1);
    assert.ok(!c.grant.allowed.has(changes.at(-1).start_id));
  } else if (invalid) {
    const edge = separators.slice(start, start + 4).lastIndexOf(invalid);
    assert.ok(edge >= 2);
    changes.splice(edge - 1, 2, { start_id: ids[edge - 1], end_id: ids[edge], text: "Merged" });
  }
  const result = await runCode(x, "await tools.live_compact_context(" + JSON.stringify({ action: "fold", changes }) + ")",
    { continueTurn: true });
  assert.equal(result.isError, Boolean(invalid), JSON.stringify(result.content));
  if (invalid === "unlisted work") assert.match(result.content[0].text, /Protected or stale range/);
  else if (invalid) assert.match(result.content[0].text, /crosses unlisted user group/);

  // Every original node except the chosen pairs must survive, in order.
  const after = x.session.surface.nodes;
  const removed = new Set(invalid ? [] : expected.flat());
  assert.deepEqual(after.filter(seq => before.includes(seq)), before.filter(seq => !removed.has(seq)));
  const summaries = after.filter(seq => x.session.eventAt(seq).data.source?.kind === "spine-fold");
  assert.equal(summaries.length, invalid ? 0 : 4);
});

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

for (const action of ["fold", "replace"]) {
  for (const failed of [false, true]) for (const observed of [true, false]) {
    const search = failed ? "caught failed find" : "find";
    test(`PTC ${search} then rejected ${action} settles once (${observed ? "observed" : "detached"})`, async t => {
      const x = await ptc(t);
      const start = x.session.seq, c = x.controller();
      const find = failed ? 'try { await tools.live_compact_context({action:"find",queries:[" "]}) } catch {} ' :
        'await tools.live_compact_context({action:"find",queries:["artifact"]});';
      const code = find + fold(x, action);
      const result = await runCode(x, code, { continueTurn: true });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Fold must be called alone/);
      const events = x.session.snapshotEvents().slice(start);
      assert.deepEqual(events.filter(e => e.type === "tool/ptc-dispatch").map(e => e.data.isError), [failed, true]);
      assert.equal(events.some(e => e.type === "compaction/prune"), false);
      assert.equal(c.grant, null);
      if (observed) for (const event of events) c.observe(event, x.session);
      for (let i = 0; i < 2; i++) {
        assert.equal(x.notice({ contextWindow: 12000 }).messages.length, 0);
        assert.equal(c.grant, null);
        assert.deepEqual([c.ignoreStreak, c.urgentCooldown, c.noticeCooldown], [1, 5, 9]);
      }
    });
  }
}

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

test("an urgent bypass cannot replace history before run_code expands its final output", async t => {
  const x = await setup(t, { ingressOffload: false, localCut: false }, undefined, undefined, { mode: "ptc" });
  x.begin();
  const source = x.round("source", "important prior artifact\n".repeat(500));
  x.end();
  x.begin();
  // The request was issued with a direct tool. A program transport becomes
  // available before execution, so checking only notice generation is unsafe.
  await x.context({ action: "find", queries: ["artifact"] });
  const c = x.controller();
  c.postFoldUntil = 8;
  c.exchangeTokens = 100;
  const urgent = { contextWindow: 3000 };
  assert.equal(x.notice(urgent).messages.length, 1);
  assert.equal(c.grant.bypass, true);
  const program = 'let outcome; try { outcome = ' + fold(x, "fold") +
    ' } catch (error) { outcome = String(error) }' +
    ' const detail = outcome + "diagnostic detail ".repeat(1200);' +
    ' if (typeof inspect === "function") inspect(detail); else console.log(detail);';
  await mountPtc(x.ctx, x.root, x.session);
  const result = await runCode(x, program, { continueTurn: true });
  const output = result.content.map(b => b.text).join("");
  assert.match(output, /requires a direct live_compact_context call/);
  assert.ok(output.length > 16000, "the real program must expand its visible receipt");
  assert.ok(x.session.surface.nodes.includes(source.seq));
  assert.equal(x.session.snapshotEvents().some(e => e.type === "compaction/prune"), false);
  assert.equal(c.state.stageFoldCount ?? 0, 0);
  assert.equal(c.exchangeTokens, 100);
  assert.equal(x.notice({ ...urgent, tools: x.modelTools() }).messages.length, 0);
  assert.equal(c.grant, null);
});

for (const order of ["bash first", "bash last", "caught failure", "find only"]) {
  test(`PTC search follow-up checks every completed dispatch: ${order}`, async t => {
    const x = await ptc(t);
    x.tools.register({
      name: "bash", host: "independent", description: "Return fixture status",
      parameters: { type: "object", properties: {} }, isConcurrencySafe: () => false,
      output: { schema: { type: "string" }, render: (_, text) => [{ type: "text", text }] },
      async execute() { return "ok"; },
    });
    const find = 'await tools.live_compact_context({action:"find",queries:["artifact"]});';
    const bash = 'await tools.bash({});';
    const fail = 'try { await tools.live_compact_context({action:"find",queries:[" "]}) } catch {}';
    const code = order === "bash first" ? bash + find : order === "bash last" ? find + bash :
      order === "caught failure" ? find + fail : find;
    const start = x.session.seq, c = x.controller();
    const result = await runCode(x, code, { continueTurn: true });
    assert.equal(result.isError, false, JSON.stringify(result.content).slice(0, 300));
    const events = x.session.snapshotEvents().slice(start);
    const dispatches = events.filter(e => e.type === "tool/ptc-dispatch");
    assert.equal(dispatches.length, order === "find only" ? 1 : 2);
    assert.equal(dispatches.some(e => e.data.isError), order === "caught failure");
    for (const event of events) c.observe(event, x.session);
    assert.equal(x.notice({ contextWindow: 12000 }).messages.length, 0);
    assert.equal(c.ignoreStreak, 1);
    if (order === "find only") assert.equal(c.grant?.retry, true);
    else assert.equal(c.grant, null);
  });
}
