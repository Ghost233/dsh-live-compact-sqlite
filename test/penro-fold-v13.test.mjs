import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { PenroSessionController } from "../penro-fold.js";
import { SessionEstimators, resolveModelConservatism, validateDeletionBoundary } from "../penro-policy.js";
import { policySettings, resolvePreset } from "../penro-presets.js";
import { readable, recoverBody } from "../penro-structure-view.js";
import { archive, loadArchive } from "../penro-vault.js";
import { bindStats, restoreStats } from "../penro-history.js";
import { outerCall, persist, setup } from "./helpers/hybrid.mjs";

const urgent = { contextWindow: 3000 };
const sourceText = (label) => `${label}\n` + "Retained evidence and constraints. ".repeat(600);
const view = (x) => x.session.surface.nodes.map((seq) => x.session.deriveEventMessage(x.session.eventAt(seq)));
const textOf = (message) => message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");

function addSummary(x, text) {
  return x.append("user/message", createUserMessage({
    source: { kind: "spine-checkpoint", compactionId: "prior-" + x.session.seq },
    content: [{ type: "text", text: "Archived context" }, { type: "text", text }],
  }), { surfaceOp: "append" });
}

function appendSection(x, label) {
  const at = x.nextStep();
  x.append("step/start", at);
  const update = x.append("system/message", { ...at, message: createSystemMessage(label) }, { surfaceOp: "append" });
  x.append("step/end", at);
  return update;
}

function beginWithSystem(x) {
  x.begin([]);
  const head = appendSection(x, "Initial system instructions");
  x.append("user/message", createUserMessage({
    source: { kind: "user" }, content: [{ type: "text", text: "Review the logs" }],
  }), { surfaceOp: "append" });
  return head;
}

function appendUserEvent(x, source) {
  return x.append("user/message", createUserMessage({
    source, content: [{ type: "text", text: "status" }],
  }), { surfaceOp: "append" });
}

for (const source of [
  { kind: "time-context" },
  { kind: "plugin", plugin: "time-context", form: "snapshot", sections: [{ name: "time", text: "now" }] },
  { kind: "subagent-settled", senderSessionId: "child", stopReason: "completed" },
  { kind: "user" },
  { kind: "unknown-notice", form: "notice" },
]) test(`turn boundary: ${source.kind} keeps inventory, find, commit and accounting in sync`, async t => {
  const x = await setup(t, { localCut: false });
  x.begin();
  for (let i = 0; i < 4; i++) x.round("work-" + i, sourceText("evidence-" + i));
  const event = appendUserEvent(x, source);
  const newTurn = source.kind === "user" || source.kind === "unknown-notice";
  x.notice(urgent);
  const c = x.controller();
  const { decision, spans } = c.grant;
  const ids = [...spans.keys()];
  assert.equal(c.requestUser === event.seq, newTurn);
  assert.equal(decision.inventory.activeWorkNodes.length, newTurn ? 0 : 4);
  assert.equal(decision.inventory.completedNodes.length, newTurn ? 4 : 0);
  assert.ok(ids.length > 0);
  assert.equal(ids.length === 4, newTurn);
  const latest = "evidence-3";
  const { matches } = await x.context({ action: "find", queries: [latest] });
  assert.equal(matches.length, newTurn ? 1 : 0);
  const compacted = t.mock.method(c.policy, "onCompacted");
  const outer = outerCall(x);
  const { folded } = await x.context({ action: "fold", changes: [{
    start_id: ids[0], end_id: ids.at(-1), text: "Finished the checks.",
  }] }, outer.exec);
  outer.finish();
  assert.equal(compacted.mock.calls[0].arguments[0].pool, newTurn ? "done" : "active");
  assert.equal(view(x).some(m => textOf(m).includes(latest)), !newTurn);
  assert.equal(loadArchive(x.session, folded[0]).record.messages.some(m => textOf(m).includes(latest)), newTurn);
  assert.ok(x.session.surface.nodes.includes(event.seq));
});

test("turn boundary: a notice alone cannot release the last work group or move local prune credit", async t => {
  const x = await setup(t, { localCut: false });
  x.begin([]);
  const work = x.round("last", sourceText("current evidence"));
  appendUserEvent(x, { kind: "time-context" });
  x.notice(urgent);
  const c = x.controller();
  const pruned = t.mock.method(c.policy, "onLocalWorkPruned");
  for (const pool of ["active", "done"]) {
    if (pool === "done") appendUserEvent(x, { kind: "user" });
    assert.equal(c.hasFoldableSpan(x.session, x.meter.measure(x.session)), pool === "done");
    c.onLocalPrune({ chunkEnd: work.seq, removedTokens: 100, summaryTokens: 10 }, x.session);
    const [actual, remaining] = pruned.mock.calls.at(-1).arguments;
    assert.equal(actual, pool);
    assert.ok(remaining > 0);
  }
});

test("turn boundary: notices separate ranges, preserve retries and cannot lift a rejection pause", async t => {
  const x = await setup(t, { localCut: false });
  x.begin();
  x.round("first", sourceText("first group"));
  const separator = appendUserEvent(x, { kind: "time-context" });
  x.round("next", sourceText("second group"));
  appendUserEvent(x, { kind: "user" });
  const notice = x.notice(urgent).messages.at(-1).content[0].text;
  const c = x.controller();
  const ids = [...c.grant.spans.keys()];
  assert.equal(ids.length, 2);
  assert.ok(!notice.includes(ids.join("..")));
  for (let attempt = 0; attempt < 2; attempt++) {
    const outer = outerCall(x);
    await assert.rejects(x.context({ action: "fold", changes: [{
      start_id: ids[0], end_id: ids[1], text: "Crosses the notice",
    }] }, outer.exec), /crosses unlisted user group/);
    outer.finish();
    appendUserEvent(x, { kind: "subagent-settled" });
    x.notice(urgent);
    assert.equal(c.turnFoldRejections, attempt + 1);
    if (!attempt) {
      assert.equal(c.grant.retry, true);
      assert.deepEqual([...c.grant.spans.keys()], ids);
    }
  }
  assert.equal(c.foldPausedForTurn, true);
  assert.equal(c.grant, null);
  assert.ok(x.session.surface.nodes.includes(separator.seq));
  appendUserEvent(x, { kind: "user" });
  x.notice(urgent);
  assert.equal(c.foldPausedForTurn, false);
  assert.equal(c.turnFoldRejections, 0);
  assert.ok(c.grant);
});

test("#240 completed work on both sides of a system update stays searchable and folds separately", async t => {
  const x = await setup(t, { localCut: false });
  const head = beginWithSystem(x);
  x.round("first", sourceText("earlier fragment"));
  const update = appendSection(x, "The following replaces the earlier instructions from tools:sdk.");
  x.round("second", sourceText("later fragment"));
  x.end();
  x.begin("Continue");
  const notice = x.notice(urgent).messages.at(-1).content[0].text;
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 2);
  assert.ok(!notice.includes(ids.join("..")), "a notice cannot advertise a range across the system node");
  const found = await x.context({ action: "find", queries: ["earlier fragment", "later fragment"] });
  assert.deepEqual(found.matches.map(m => m.id), ids);
  const outer = outerCall(x);
  const { folded } = await x.context({ action: "fold", changes: ids.map(start_id => ({ start_id, text: "Done" })) }, outer.exec);
  outer.finish();
  assert.equal(folded.length, 2);
  const nodes = x.session.surface.nodes, middle = nodes.indexOf(update.seq);
  assert.equal(nodes[0], head.seq);
  assert.ok(middle > 0);
  assert.deepEqual(x.session.eventAt(update.seq).data, update.data);
  for (const [index, delta] of [-1, 1].entries()) {
    const checkpoint = x.session.deriveEventMessage(x.session.eventAt(nodes[middle + delta]));
    assert.equal(checkpoint.source.foldId, folded[index].slice(5));
    const original = loadArchive(x.session, folded[index]).record.messages;
    assert.deepEqual(original.map(m => m.role), ["assistant", "tool"]);
    assert.match(textOf(original[1]), index === 0 ? /earlier fragment/ : /later fragment/);
  }
  const saved = await persist(x);
  await saved.reopen();
});

test("#240 reject a single range spanning a system update without replacing any node", async t => {
  const x = await setup(t);
  beginWithSystem(x);
  x.round("first", sourceText("before"));
  appendSection(x, "dynamic system section");
  x.round("next", sourceText("after"));
  x.end();
  x.begin("Continue");
  x.notice(urgent);
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 2);
  const outer = outerCall(x);
  const before = [...x.session.surface.nodes];
  await assert.rejects(x.context({ action: "fold", changes: [{
    start_id: ids[0], end_id: ids[1], text: "crossing",
  }] }, outer.exec), /non-contiguous range/);
  assert.deepEqual(x.session.surface.nodes, before);
  outer.finish();
});

test("#240 a late system update requires a fresh grant for earlier work", async t => {
  const x = await setup(t);
  beginWithSystem(x);
  x.round("first", sourceText("early"));
  x.end();
  x.begin("Continue");
  x.notice(urgent);
  const [id] = x.controller().grant.spans.keys();
  appendSection(x, "new instructions");
  const outer = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [{ start_id: id, text: "obsolete grant" }] }, outer.exec),
    /No current fold notice|Protected or stale range/);
  outer.finish();
  x.end();
  x.begin("Review with the new instructions");
  x.notice(urgent);
  assert.ok(x.controller().grant?.spans.has(id), "a fresh notice may authorize the earlier work again");
});

test("#240 trailing SDK updates keep one completed range without bypassing reasoning protection", async t => {
  const x = await setup(t);
  beginWithSystem(x);
  x.round("work-a", sourceText("prior evidence A"));
  x.round("work-b", sourceText("prior evidence B"));
  const last = [appendSection(x, "SDK update one"), appendSection(x, "SDK update two")];
  x.end();
  x.begin("Continue");
  x.engine.liveConfig = { appendOnlyReasoningGuard: "on" };
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(x.controller().grant, null);
  x.engine.liveConfig = {};
  const notice = x.notice(urgent).messages.at(-1).content[0].text;
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 2);
  assert.ok(notice.includes(ids.join("..")));
  const outer = outerCall(x);
  const { folded } = await x.context({ action: "fold", changes: [{ start_id: ids[0], end_id: ids[1], text: "Done" }] }, outer.exec);
  outer.finish();
  assert.equal(folded.length, 1);
  assert.equal(loadArchive(x.session, folded[0]).record.messages.length, 4);
  for (const event of last) assert.ok(x.session.surface.nodes.includes(event.seq));
  const saved = await persist(x);
  await saved.reopen();
});

test("v13: an urgent work-only notice supersedes a prior fold-only grant", async t => {
  const x = await setup(t, { localCut: false });
  const user = text => x.append("user/message", createUserMessage({
    source: { kind: "user" }, content: [{ type: "text", text }],
  }), { surfaceOp: "append" });
  addSummary(x, sourceText("first"));
  addSummary(x, sourceText("second"));
  x.append("step/start", { turn: 1, step: 1 });
  x.notice(urgent);
  const resumed = x.controller();
  assert.equal(resumed.grant.decision.mode, "fold");
  assert.deepEqual(resumed.grant.decision.authorizedIds, ["x000000", "x000001"]);
  x.append("assistant/message", {
    turn: 1, step: 1, stream: [], message: createAssistantMessage({
      source: x.agent.options, content: [{ type: "text", text: sourceText("work").repeat(10) }],
    }),
  }, { surfaceOp: "append" });
  const turn = x.append("turn/start", { turn: 2 });
  emit(x, turn);
  addSummary(x, sourceText("new"));
  user("second request");
  const fresh = new PenroSessionController(x.engine, resumed.state, resumed.pairing);
  const options = { contextWindow: x.meter.measure(x.session).totalTokens + 4096, maxTokens: 4096 };
  const expected = fresh.notice(x.agent, options);
  const actual = resumed.notice(x.agent, options);
  for (const controller of [fresh, resumed]) {
    const { decision, allowed } = controller.grant;
    assert.equal(decision.urgent, true);
    assert.deepEqual(decision.candidateIds, ["r000003"]);
    assert.equal(decision.piggybackFold, false);
    assert.equal(validateDeletionBoundary(decision, ["x000005"]), false);
    assert.equal(validateDeletionBoundary(decision, ["r000003"]), true);
    assert.deepEqual(decision.authorizedSummaryIds, []);
    assert.deepEqual(decision.authorizedIds, ["r000003"]);
    assert.deepEqual([...allowed], ["r000003"]);
  }
  assert.equal(actual, expected);
  assert.deepEqual(resumed.grant.spans, fresh.grant.spans);
});

async function summaries(t, config = {}, count = 1) {
  const x = await setup(t, { localCut: false, ...config });
  const sources = [];
  for (let i = 0; i < count; i++) {
    x.begin("request " + i);
    sources.push(addSummary(x, sourceText("Summary " + i)));
    x.end();
  }
  x.begin("Continue with exact constraints");
  return { ...x, sources };
}

function emit(x, event) {
  x.ctx.emit("session/event", x.session, event);
}

function readRound(x, id, name, args, isError = false) {
  const position = x.nextStep();
  x.append("step/start", position);
  const call = { type: "tool-call", id, name, arguments: JSON.stringify(args) };
  const assistant = x.append("assistant/message", {
    ...position, stream: [], message: createAssistantMessage({ source: x.agent.options, content: [call] }),
  }, { surfaceOp: "append" });
  emit(x, assistant);
  x.append("tool/call", { ...position, callId: id, name, arguments: call.arguments });
  const result = x.append("tool/result", { ...position,
    message: createToolResultMessage({ callId: id, isError, content: [{ type: "text", text: isError ? "unavailable" : "evidence" }] }),
  }, { surfaceOp: "append" });
  emit(x, result);
  x.append("step/end", position);
  return { assistant, result };
}

test("v13: presets freeze paper parameters and DeepSeek Flash defaults", async (t) => {
  assert.equal(resolvePreset(), "latest");
  assert.equal(resolvePreset("vnext"), "latest");
  assert.equal(policySettings({}, 2).lambda, 2);
  assert.deepEqual(policySettings({ preset: "paper-v1", lambda: 9, activeWorkHysteresis: 12, rentCost: () => 1 }), {
    preset: "paper-v1", lambda: 1, activeWorkHysteresis: 2, rentCost: undefined,
  });
  for (const model of ["deepseek-v4-flash", "vendor/DeepSeekV5Flash", "deepseek-custom-fastflash"])
    assert.equal(resolveModelConservatism(model).lambda, 2);
  assert.equal(resolveModelConservatism("deepseek-v4-pro").lambda, 1);
  const x = await setup(t, { penroPreset: "vnext", activeWorkHysteresis: 3.5 });
  x.begin();
  x.notice({ model: "deepseek-v4-flash", contextWindow: 64000, priceRates: [4, 1, 8] });
  const c = x.controller(), state = x.engine.stateFor(x.agent);
  assert.equal(c.policy.settings.preset, "latest");
  assert.equal(c.policy.settings.lambda, 2);
  assert.equal(c.policy.settings.activeWorkHysteresis, 3.5);
  state.preset = "paper-v1";
  c.refreshPreset(x.agent);
  assert.equal(c.policy.settings.lambda, 1);
  assert.equal(c.policy.settings.activeWorkHysteresis, 2);
  assert.equal(c.contextWindow, 64000);
  assert.deepEqual(c.rates, [4, 1, 8]);
  state.preset = "experimental";
  c.refreshPreset(x.agent);
  assert.equal(c.policy.settings.preset, "experimental");
  assert.equal(c.policy.settings.activeWorkHysteresis, 3.5);
  assert.deepEqual(Object.keys(c.configureOptions).sort(), ["contextWindow", "model", "priceRates"]);
});

test("v13: experimental feedback decays, quiet turns recover tau and carry samples cap at 128", () => {
  const e = new SessionEstimators("experimental");
  e.observeReuse(10, true);
  assert.equal(e.observeReuse(10, true), false, "one archive miss per turn");
  e.onUserTurn();
  const raised = e.getTau(), misses = e.archiveMisses;
  e.onUserTurn();
  assert.ok(e.getTau() < raised && e.getTau() > e.getDonePaybackTau());
  assert.ok(e.archiveMisses < misses);
  for (let sample = 0; sample < 30; sample++) {
    for (let step = 0; step < 600; step++) e.observeStep(step * 100, 12000);
    e.observeCompaction({ kind: "delete", pool: "done", removedTokens: 1000, summaryTokens: 20 });
  }
  assert.equal(e.getCarrySteps(), 128);
  const paper = new SessionEstimators("paper-v1"), latest = new SessionEstimators("latest");
  for (const baseline of [paper, latest]) {
    baseline.observeReuse(10, true);
    const tau = baseline.getTau(), count = baseline.archiveMisses;
    baseline.onUserTurn();
    baseline.onUserTurn();
    assert.equal(baseline.getTau(), tau);
    assert.equal(baseline.archiveMisses, count);
    assert.equal(baseline.getCarrySteps(), Math.round(tau));
  }
});

test("v13: structure view recovers exact JSON, Unicode long lines and marker text", () => {
  const meter = (text) => Math.ceil(Buffer.byteLength(text) / 3);
  for (const raw of [
    ' \n{ "n" : 1e+03, "n":-0, "nested" : [true, {"unicode":"中😀", "s":"a\\nb"}] }\t',
    JSON.stringify({ payload: "𠮷😀中".repeat(6000), list: [1, 2, 3] }),
    "prefix " + "😀\\\"\t".repeat(8000) + " suffix\nlast\n",
    '@@continued 1\n"literal"',
    '@@json-layout [[0,"bad"]]\n{"literal":true}',
    '@@literal-body "literal"',
  ]) {
    const rendered = readable(raw, meter);
    assert.equal(recoverBody(rendered), raw);
    assert.ok(rendered.split("\n").every((line) => meter(line + "\n") <= 2048));
  }
  const tool = readable([{ type: "tool-call", name: "read", arguments: '{"path":"a.json", "limit" : 2}' }], meter);
  assert.match(tool, /^tool: read\n@@json-layout /);
  assert.equal(recoverBody(tool.slice("tool: read\n".length)), '{"path":"a.json", "limit" : 2}');
});

test("v13: null deletion keeps a minimal tombstone, prune and verbatim archive", async (t) => {
  const x = await setup(t, { localCut: false });
  x.begin();
  const raw = JSON.stringify({ key: "😀long evidence ".repeat(5500) });
  x.round("original", raw, "read", { path: "payload.json" });
  x.end();
  x.begin("Continue");
  x.notice(urgent);
  const c = x.controller(), id = [...c.grant.spans.keys()][0];
  const seqs = c.grant.spans.get(id).split(",").map(Number);
  const messages = seqs.map((seq) => x.session.deriveEventMessage(x.session.eventAt(seq)));
  const outer = outerCall(x);
  const { folded } = await x.context({ action: "fold", changes: [{ start_id: id, text: null }] }, outer.exec);
  outer.finish();
  const message = view(x).find((item) => item.source?.foldId === folded[0].slice(5));
  assert.equal(message.content.length, 1);
  assert.equal(textOf(message), `<live_compact_deleted/> [shadow:${folded[0]}]`);
  assert.equal(message.source.isDeleted, true);
  assert.deepEqual(loadArchive(x.session, folded[0]).record.messages, messages);
  assert.ok(loadArchive(x.session, folded[0]).text.includes("@@continued "));
  const prune = x.session.snapshotEvents().findLast((event) => event.type === "compaction/prune");
  assert.deepEqual(prune.data.shadowedSeqs, seqs);
  assert.ok(seqs.every((seq) => !x.session.surface.nodes.includes(seq)));
  assert.equal(c.state.foldDeleteCount, 1);
  assert.ok(c.state.foldSavedTokens > 0);
  assert.ok(c.state.peakTokens >= c.state.foldSavedTokens);
  const replay = { key: x.session.id };
  bindStats(replay, x.session);
  assert.ok(await restoreStats(replay, x.session, x.meter));
  assert.equal(replay.stageFoldCount, 1);
  assert.equal(replay.foldSavedTokens, c.state.foldSavedTokens);
  const saved = await persist(x);
  await saved.reopen();
});

test("v13: nonadjacent summaries transfer deleted evidence to reconciled survivor", async (t) => {
  const x = await summaries(t, {}, 2);
  x.notice(urgent);
  const c = x.controller(), ids = [...c.grant.spans.keys()];
  assert.equal(ids.length, 2);
  const between = x.session.surface.nodes.filter((seq) => seq > x.sources[0].seq && seq < x.sources[1].seq);
  const outer = outerCall(x);
  const reconciled = sourceText("Reconciled current facts") + "New binding fact. ".repeat(200);
  const { folded } = await x.context({ action: "replace", changes: [
    { start_id: ids[0], text: null }, { start_id: ids[1], text: reconciled },
  ] }, outer.exec);
  outer.finish();
  assert.ok(between.every((seq) => x.session.surface.nodes.includes(seq)));
  const survivor = view(x).find((item) => item.source?.foldId === folded[1].slice(5));
  assert.ok(textOf(survivor).includes(reconciled.trim()));
  assert.ok(textOf(survivor).includes(folded[0] + ":catalog"));
  assert.ok(loadArchive(x.session, folded[1]).record.catalog.includes(folded[0] + ":catalog"));
  assert.deepEqual(loadArchive(x.session, folded[0]).record.messages, [x.sources[0].data]);
  const replay = { key: x.session.id };
  bindStats(replay, x.session);
  assert.ok(await restoreStats(replay, x.session, x.meter));
  assert.equal(replay.stageFoldCount, c.state.stageFoldCount);
  assert.equal(replay.foldSavedTokens, c.state.foldSavedTokens);
});

test("v13: fold savings net a batch across history pages but never across calls", async () => {
  const events = Array.from({ length: 1022 }, (_, seq) => ({ seq, type: "step/end" }));
  function pair(delta, kind = "spine-fold") {
    const seq = events.length, id = "fold-" + seq;
    events.push({ seq, type: "compaction/prune", data: {
      shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 100,
    } }, { seq: seq + 1, type: "user/message", data: { size: 100 - delta, source: {
      kind, foldId: id, compactionId: id,
    } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 }, sourceEventSeqs: [seq, 0] });
  }
  pair(80);
  pair(-30); // Next page, same call: 50 saved.
  events.push({ seq: events.length, type: "step/end" });
  pair(-80); // A separate override cannot consume an earlier saving.
  pair(10, "spine-checkpoint");
  pair(-20);
  pair(40); // Growth first: 20 saved.
  events.push({ seq: events.length, type: "step/end" });
  pair(25);
  pair(35); // Both shrink: 60 saved, including the last pair in history.
  const session = { id: "replay", seq: events.length, readEvents: async (from, to) => events.slice(from, to) };
  const state = { key: session.id };
  bindStats(state, session);
  for (let i = 0; i < 2; i++) {
    assert.ok(await restoreStats(state, session, { estimateMessage: message => message.size }));
    assert.equal(state.stageFoldCount, 7);
    assert.equal(state.foldSavedTokens, 130);
    assert.equal(state.localCutCount, 1);
    assert.equal(state.cutSavedTokens, 10);
  }
});

for (const count of [0, 19, 20, 21]) test(`v13: find reports the ${count}-match cap accurately`, async (t) => {
  const x = await setup(t, { localCut: false });
  x.begin();
  for (let i = 0; i < count; i++) x.round("match-" + i, "unique needle " + i);
  x.end();
  x.begin("Current");
  const result = await x.context({ action: "find", queries: ["unique needle"] });
  assert.equal(result.matches.length, Math.min(20, count));
  assert.equal(result.truncated, count >= 20 ? true : undefined);
  if (count < 20) assert.deepEqual(Object.keys(result), ["matches"]);
  assert.equal(result.hint, count >= 20 ? "Showing first 20 matches; narrow queries to see more." : undefined);
});

for (const count of [20, 21]) test(`v13: paper-v1 keeps its ${count}-match search contract`, async (t) => {
  const x = await setup(t, { localCut: false, penroPreset: "paper-v1" });
  x.begin();
  for (let i = 0; i < count; i++) x.round("paper-match-" + i, "paper needle " + i);
  x.end();
  x.begin("Current");
  const query = { action: "find", queries: ["paper needle"] };
  if (count > 20) await assert.rejects(x.context(query), /^Error: 21 matches; refine the query to at most 20 current nodes\.$/);
  else {
    const result = await x.context(query);
    assert.equal(result.matches.length, 20);
    assert.equal(result.hint, undefined);
    assert.equal(result.truncated, undefined);
  }
});

test("v13: frozen sessions keep summaries and archives but issue no notices or folds", async (t) => {
  const x = await summaries(t);
  x.notice(urgent);
  const c = x.controller(), id = "x" + String(x.sources[0].seq).padStart(6, "0");
  archive(x.engine, x.agent, "ingress:proof", "verbatim evidence");
  c.state.frozen = true;
  const before = [...x.session.surface.nodes];
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.deepEqual([...x.session.surface.nodes], before);
  assert.equal((await x.context({ action: "read", target: "ingress:proof" })).lines[0].text, "verbatim evidence");
  const outer = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [{ start_id: id, text: null }] }, outer.exec), /frozen/);
  outer.finish();
  assert.ok(x.session.surface.nodes.includes(x.sources[0].seq));
});

test("v13: latest learns successful reads after results and excludes failed reads and writes", async (t) => {
  const x = await setup(t, { localCut: false });
  x.begin();
  x.notice();
  const c = x.controller();
  readRound(x, "failed", "read", { path: "same.txt" }, true);
  assert.equal(c.lastRead.size, 0);
  readRound(x, "write", "edit", { path: "same.txt" });
  assert.equal(c.lastRead.size, 0);
  readRound(x, "first", "read", { path: "same.txt" });
  const tau = c.policy.getReuseTau();
  readRound(x, "again-failed", "read", { path: "same.txt" }, true);
  assert.equal(c.policy.getReuseTau(), tau);
  readRound(x, "again", "shell", { command: "cat same.txt" });
  assert.ok(c.policy.getReuseTau() < tau);
  assert.deepEqual([...c.lastRead.keys()], ["same.txt"]);
  const q = c.policy.getOffloadPrior();
  c.pending.set("ingress:proof", c.steps);
  archive(x.engine, x.agent, "ingress:proof", "real archived proof");
  await assert.rejects(x.context({ action: "read", target: "ingress:proof#L999" }));
  assert.ok(c.pending.has("ingress:proof"));
  await x.context({ action: "read", target: "ingress:proof#L1" });
  assert.equal(c.pending.has("ingress:proof"), false);
  assert.ok(c.policy.getOffloadPrior() > q);
  assert.equal(c.lastRead.has("ingress:proof"), false);
});

test("v13: paper-v1 retains its unfiltered historical observation contract", async (t) => {
  const x = await setup(t, { penroPreset: "paper-v1", localCut: false });
  x.begin();
  x.notice();
  readRound(x, "paper-failed", "read", { path: "legacy.txt" }, true);
  assert.deepEqual([...x.controller().lastRead.keys()], ["legacy.txt"]);
});

const correctionPacing = { ignoreStreak: 2, noticeCooldown: 16, urgentCooldown: 4, postFoldUntil: 8, exchangeTokens: 137 };
const rejectionCounts = { turnFoldRejections: 1, consecutiveFoldRejections: 2 };
function assertCorrectionState(c, confirmed = false) {
  for (const [key, value] of Object.entries(correctionPacing)) assert.equal(c[key], value, key);
  for (const [key, value] of Object.entries(rejectionCounts)) assert.equal(c[key], confirmed ? 0 : value, key);
}

test("v13: experimental correction appends after its result and preserves source bytes", async (t) => {
  const x = await summaries(t, { penroPreset: "experimental" });
  t.after(x.ctx.sessions.enter(x.session));
  x.ctx.sessions.announce(x.session);
  const warn = t.mock.method(x.ctx.logger, "warn", () => {});
  x.notice();
  const c = x.controller(), source = x.sources[0], id = "x" + String(source.seq).padStart(6, "0");
  assert.equal(c.grant, null, "correction does not need an economic grant");
  Object.assign(c, correctionPacing, rejectionCounts);
  const outer = outerCall(x);
  const result = await x.context({ action: "replace", changes: [{ start_id: id, text: "The exact count is 7.", correction: true }] }, outer.exec);
  assert.equal(result.pending, true);
  assertCorrectionState(c);
  assert.equal(view(x).filter((message) => message.source?.foldId).length, 0);
  outer.finish();
  assert.equal(warn.mock.callCount(), 0);
  assert.ok(c.correctionFlush);
  await c.correctionFlush;
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(view(x).filter(message => message.source?.foldId).length, 1);
  assertCorrectionState(c, true);
  const current = view(x), correction = current.at(-1);
  assert.ok(textOf(correction).includes(`Correction to ${id}: The exact count is 7.`));
  assert.deepEqual(x.session.eventAt(source.seq).data, source.data);
  assert.ok(x.session.surface.nodes.includes(source.seq));
  assert.equal(x.session.eventAt(x.session.surface.nodes.at(-2)).type, "tool/result");
  assert.equal(c.state.foldCorrectionCount, 1);
  const replay = { key: x.session.id };
  bindStats(replay, x.session);
  assert.ok(await restoreStats(replay, x.session, x.meter));
  assert.equal(replay.stageFoldCount, 1);
  assert.equal(replay.foldSavedTokens, 0);
  const saved = await persist(x);
  await saved.reopen();
});

test("v13: a retired step/start cannot cancel the registered replacement's staged correction", async t => {
  const x = await setup(t, { localCut: false, penroPreset: "experimental" });
  const y = await setup(t, { localCut: false }, { header: x.session.header, events: [], inheritedEventCount: 0 });
  x.begin("retired");
  x.ctx.emit("agent/created", { agent: x.agent });
  x.notice();
  const c = x.controller(), agent = { ...x.agent, session: y.session };
  y.begin("replacement");
  const source = addSummary(y, sourceText("source"));
  t.after(x.ctx.sessions.enter(y.session));
  x.ctx.sessions.announce(y.session);
  const warn = t.mock.method(x.ctx.logger, "warn", () => {});
  const host = x.engine.hostService.bind(x.engine);
  x.engine.hostService = key => key === "agents" ? { get: () => agent } : host(key);
  x.ctx.emit("agent/created", { agent });
  x.notice();
  const id = "x" + String(source.seq).padStart(6, "0");
  const call = outerCall(y);
  const staged = await x.context({ action: "replace", changes: [
    { start_id: id, text: "Corrected count is 7.", correction: true },
  ] }, { ...call.exec, agent });
  assert.equal(staged.pending, true);
  const pending = c.pendingCorrection;
  emit(x, x.append("step/start", x.nextStep()));
  assert.equal(c.pendingCorrection, pending);
  call.finish();
  assert.ok(c.correctionFlush);
  await c.correctionFlush;
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(c.state.foldCorrectionCount, 1);
  assert.match(textOf(view(y).at(-1)), /Corrected count is 7\./);
});

for (const race of ["duplicate", "detach", "rebind", "step/start", "turn/start", "new tail", "append failure"]) {
  test(`v13: attached correction after tool/result handles ${race}`, async t => {
    const x = await summaries(t, { penroPreset: "experimental" });
    const store = x.ctx.sessions;
    const detach = store.enter(x.session);
    t.after(detach);
    store.announce(x.session);
    const warn = t.mock.method(x.ctx.logger, "warn", () => {});
    const flush = t.mock.method(store, "flush");
    x.notice();
    const c = x.controller(), outer = outerCall(x);
    const id = "x" + String(x.sources[0].seq).padStart(6, "0");
    await x.context({ action: "replace", changes: [{ start_id: id, text: "Revised.", correction: true }] }, outer.exec);
    outer.finish();
    const job = c.correctionFlush;
    assert.ok(job);
    assert.equal(view(x).some(message => message.source?.foldId), false);
    if (race === "duplicate") {
      emit(x, x.session.snapshotEvents().at(-2));
      assert.equal(c.correctionFlush, job);
    } else if (race === "detach") detach();
    else if (race === "rebind") {
      const agent = { ...x.agent };
      await x.ctx.serial("agent/created", { agent });
    } else if (race === "step/start") x.append("step/start", x.nextStep());
    else if (race === "turn/start") x.append("turn/start", { turn: 3 });
    else if (race === "new tail") addSummary(x, "A different tail");
    else t.mock.method(x.session, "append", () => { throw Error("correction refused"); });
    if (race === "append failure") await assert.rejects(job, /correction refused/);
    else await job;
    const expected = race === "duplicate" ? 1 : 0;
    assert.equal(c.pendingCorrection, undefined);
    assert.equal(view(x).filter(message => message.source?.foldId).length, expected);
    assert.equal(c.state.foldCorrectionCount ?? 0, expected);
    assert.equal(flush.mock.callCount(), expected);
    assert.equal(warn.mock.callCount(), race === "append failure" ? 1 : 0);
  });
}

for (const boundary of ["same-object re-entry", "agent disposal", "other-store turn change"]) {
  test(`v13: deferred correction cannot cross ${boundary}`, async t => {
    const other = boundary === "other-store turn change" ? await setup(t) : null;
    const x = await summaries(t, { penroPreset: "experimental" });
    const store = x.ctx.sessions;
    const detach = other ? undefined : store.enter(x.session);
    if (detach) {
      t.after(detach);
      store.announce(x.session);
    }
    x.ctx.emit("agent/created", { agent: x.agent });
    const flush = t.mock.method(store, "flush");
    x.notice();
    const c = x.controller(), attachment = c.session, outer = outerCall(x);
    const id = "x" + String(x.sources[0].seq).padStart(6, "0");
    await x.context({ action: "replace", changes: [{ start_id: id, text: "Stale.", correction: true }] }, outer.exec);
    outer.finish();
    // A detached caller can deliver its result directly. Only the second
    // store will see the following non-surface events.
    if (other) emit(x, x.session.snapshotEvents().at(-2));
    const job = c.correctionFlush;
    assert.ok(job);
    if (other) {
      t.after(other.ctx.sessions.enter(x.session));
      other.ctx.sessions.announce(x.session);
      x.end();
      x.append("turn/start", { turn: 3 });
      assert.ok(c.pendingCorrection, "the original observer did not see the turn change");
    } else if (boundary === "agent disposal") {
      x.ctx.emit("agent/disposed", { agent: x.agent });
      x.ctx.emit("agent/created", { agent: x.agent });
    } else {
      detach();
      t.after(store.enter(x.session));
      store.announce(x.session);
      assert.equal(store.get(x.session.id), x.session);
    }
    await job;
    assert.equal(view(x).filter(message => message.source?.foldId).length, 0);
    assert.equal(flush.mock.callCount(), 0);
    assert.equal(c.state.foldCorrectionCount ?? 0, 0);
    assert.equal(c.pendingCorrection, undefined);
    if (!other) assert.notEqual(c.session, attachment);
  });
}

test("v13: a delayed correction flush cannot fail a replacement attachment", async t => {
  const x = await summaries(t, { penroPreset: "experimental" });
  const y = await setup(t, {}, { header: x.session.header, events: [], inheritedEventCount: 0 });
  y.begin("replacement");
  x.notice();
  const c = x.controller(), id = "x" + String(x.sources[0].seq).padStart(6, "0");
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  x.ctx.sessions.flush = session => {
    started.resolve(session);
    return pending.promise;
  };
  const outer = outerCall(x);
  emit(x, outer.event);
  await x.context({ action: "replace", changes: [{ start_id: id, text: "Corrected.", correction: true }] }, outer.exec);
  outer.finish();
  emit(x, x.session.snapshotEvents().at(-2));
  const oldFlush = c.correctionFlush;
  assert.equal(await started.promise, x.session);
  const replacement = { ...x.agent, session: y.session };
  x.engine.stateFor(replacement);
  x.notice();
  const warn = t.mock.method(x.ctx.logger, "warn", () => {});
  pending.reject(Error("old correction failed"));
  await assert.rejects(oldFlush, /old correction failed/);
  assert.equal(c.correctionFlush, undefined);
  assert.equal(c.l3SinceAttach.commits, 0);
  assert.equal(warn.mock.callCount(), 0);
});

for (const failed of [false, true]) test(`v13: PTC correction ${failed ? "cancels on inner error" : "retains the outer pair through reopen"}`, async (t) => {
  const x = await summaries(t, { penroPreset: "experimental" });
  x.notice();
  const c = x.controller(), id = "x" + String(x.sources[0].seq).padStart(6, "0");
  const outer = outerCall(x, { name: "run_code" }), innerId = outer.exec.callId + ":ptc:1";
  emit(x, outer.event);
  const args = { action: "replace", changes: [{ start_id: id, text: "PTC correction with exact facts.", correction: true }] };
  const data = { rootCallId: outer.exec.callId, subCallId: innerId, parentCallId: outer.exec.callId,
    name: "live_compact_context", arguments: args };
  x.append("tool/ptc-dispatch-start", data);
  await x.context(args, { callId: innerId, rootCallId: outer.exec.callId });
  x.append("tool/ptc-dispatch", { ...data, isError: failed, content: [{ type: "text", text: "settled" }] });
  outer.finish();
  const result = x.session.snapshotEvents().findLast((event) => event.type === "tool/result");
  emit(x, result);
  if (c.correctionFlush) await c.correctionFlush;
  const at = x.session.surface.nodes.indexOf(outer.event.seq);
  assert.equal(x.session.surface.nodes[at + 1], result.seq);
  assert.equal(view(x).filter((message) => message.source?.foldId).length, failed ? 0 : 1);
  assert.equal(c.pendingCorrection, undefined);
  const saved = await persist(x);
  await saved.reopen();
});

for (const reason of ["tool-error", "freeze", "preset", "stand-down", "abort", "stale-outer"])
  test(`v13: staged corrections cancel on ${reason}`, async (t) => {
    const x = await summaries(t, { penroPreset: "experimental" });
    x.notice();
    const c = x.controller(), source = x.sources[0], id = "x" + String(source.seq).padStart(6, "0");
    const outer = outerCall(x), cancellation = new AbortController();
    Object.assign(c, correctionPacing, rejectionCounts);
    emit(x, outer.event);
    await x.context({ action: "fold", changes: [{ start_id: id, text: "Correction.", correction: true }] },
      { ...outer.exec, signal: cancellation.signal });
    assertCorrectionState(c);
    if (reason === "freeze") c.state.frozen = true;
    if (reason === "preset") {
      c.state.preset = "latest";
      c.refreshPreset(x.agent);
    }
    if (reason === "stand-down") t.mock.method(x.engine, "standDown", () => true);
    if (reason === "abort") cancellation.abort();
    if (reason === "stale-outer") {
      outer.finish();
      const position = x.nextStep();
      x.append("step/start", position);
      const unrelated = x.append("assistant/message", { stream: [],
        ...position,
        message: createAssistantMessage({ source: x.agent.options, content: [{ type: "text", text: "different outer" }] }),
      }, { surfaceOp: "append" });
      emit(x, unrelated);
      x.append("step/end", position);
    }
    if (reason !== "stale-outer") outer.finish();
    const toolResult = x.session.snapshotEvents().findLast((event) => event.type === "tool/result");
    emit(x, reason === "tool-error" ? { ...toolResult, data: { ...toolResult.data,
      message: { ...toolResult.data.message, isError: true } } } : toolResult);
    assert.equal(c.pendingCorrection, undefined);
    // An explicit preset switch resets the entire policy independently.
    if (reason !== "preset") assertCorrectionState(c);
    assert.equal(view(x).filter((message) => message.source?.foldId).length, 0);
    assert.ok(x.session.surface.nodes.includes(source.seq));
  });

test("v13: override is experimental, one summary only and preserves all ordinary authorization", async (t) => {
  const x = await summaries(t, { penroPreset: "experimental" }, 2);
  x.notice(urgent);
  const c = x.controller(), id = [...c.grant.spans.keys()][0], outer = outerCall(x);
  const longer = sourceText("Expanded but explicitly corrected") + "more exact facts. ".repeat(400);
  const { folded } = await x.context({ action: "fold", changes: [{ start_id: id, text: longer, override: true }] }, outer.exec);
  outer.finish();
  assert.ok(textOf(view(x).find((message) => message.source?.foldId === folded[0].slice(5))).includes(longer.trim()));
  const baseline = await summaries(t, {}, 2);
  baseline.notice(urgent);
  const baselineId = [...baseline.controller().grant.spans.keys()][0], call = outerCall(baseline);
  await assert.rejects(baseline.context({ action: "fold", changes: [{ start_id: baselineId, text: "short", override: true }] }, call.exec), /Invalid fold change/);
  call.finish();
});
