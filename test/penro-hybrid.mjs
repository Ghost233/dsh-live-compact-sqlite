import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { join } from "node:path";
import { createUserMessage, isAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { fidelityContract, POLICY_PRIORS } from "../penro-policy.js";
import { isCheckpoint } from "../index.js";
import { setup, persist, outerCall } from "./helpers/hybrid.mjs";
import { sessionDir, shadowDirectory } from "../shadow.js";

const block = (text) => ({ type: "text", text });
async function ingress(x, callId, text, name = "bash", extra = {}) {
  const exec = { agent: x.agent, name, arguments: { command: "pwd" }, callId, signal: x.signal, ...extra.exec };
  const result = { content: [block(text)], isError: false, ...extra.result };
  return await x.tools.ctx.waterfall("tools/post-execute", exec, result, async () => ({ kind: "accept" }));
}
const huge = "info ok\n".repeat(6300) + "Error: first diagnostic\n" + "tail stack\n".repeat(6500);

test("hybrid: ingress is reversible, session scoped, and fails open", async (t) => {
  const x = await setup(t);
  x.begin();
  const n = x.session.seq;
  assert.equal(x.tool().isConcurrencySafe({}), false);
  assert.equal((await ingress(x, "small", "OK")).content, undefined);
  for (const name of ["write", "edit", "todo_write", "subagent_run", "job_kill", "job_list", "live_compact_context", "str_replace_editor"])
    assert.equal((await ingress(x, "omit", huge, name)).content, undefined);
  const picture = { type: "image", data: "untouched" };
  const output = await ingress(x, "job", huge, "shell", {
    result: { content: [block(huge), picture], isError: true },
  });
  assert.ok(output.content, "expected preview");
  assert.equal(output.content[1], picture);
  assert.match(output.content[0].text, /first error @ line 6301/);
  assert.match(output.content[0].text, /\[shadow:ingress:job\]/);
  assert.equal(x.session.seq, n);
  const c = x.controller(),
    prior = c.policy.getOffloadPrior();
  const read = (target) => x.context({ action: "read", target });
  const page = await read("ingress:job#L6301-L6302");
  assert.equal(page.lines[0].text, "Error: first diagnostic");
  assert.ok(c.policy.getOffloadPrior() > prior);
  assert.equal(
    (await x.context({ action: "read", target: "ingress:job", query: "diagnostic" })).lines[0].line,
    6301,
  );
  for (const id of ["../job", "ingress:../job", "ingress:job/../x", "ingress:unregistered", "C:\\temp"])
    await assert.rejects(read(id));
  await assert.rejects(
    x.context({ action: "read", target: "ingress:job" }, { agent: { ...x.agent, session: { id: "other" } } }),
  );
  for (const [id, text, re] of [
    ["json", JSON.stringify({ data: huge }), /JSON object keys: data/],
    ["ndjson", '{"foo":"widget"}\n'.repeat(6000), /NDJSON .*keys: foo/],
  ]) {
    assert.match((await ingress(x, id, text)).content[0].text, re);
  }
  const root = shadowDirectory(),
    dir = sessionDir(root, x.session.id);
  const raw = fs
    .readdirSync(dir)
    .filter((s) => s.endsWith(".raw"))
    .map((s) => join(dir, s))
    .find((s) => fs.readFileSync(s, "utf8") === huge);
  assert.ok(raw);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(raw).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    fs.renameSync(raw, raw + ".orig");
    fs.symlinkSync(raw + ".orig", raw);
    await assert.rejects(read("ingress:job"));
  }
  fs.writeFileSync(join(x.root, "blocked"), "no directory");
  process.env.SPINE_SHADOW_DIR = join(x.root, "blocked");
  assert.equal((await ingress(x, "blocked", huge)).content, undefined);
  process.env.SPINE_SHADOW_DIR = root;
  assert.equal(x.engine.stateFor(x.agent).ingressOffloadCount, 3);
});

function observeUsage(x, usage) {
  x.controller().observe({ type: "assistant/message", data: { usage } }, x.session);
}

test("hybrid: count prompt and cached input, reserve output only in the policy window", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const c = x.controller();
  observeUsage(x, {
    inputTokens: 101,
    cacheReadTokens: 37,
    cacheWriteTokens: 19,
    outputTokens: 200,
    totalTokens: 357,
  });
  assert.equal(c.latest, 157);
  assert.equal(c.latestSurfaceGen, x.session.surface.contentGeneration);
  observeUsage(x, { totalTokens: 500, outputTokens: 375 });
  assert.equal(c.latest, 125);
  observeUsage(x, { totalTokens: 5, outputTokens: 9 });
  assert.equal(c.latest, 125, "invalid usage must not replace a valid provider baseline");
  for (const [window, maxTokens, reserved] of [
    [80000, 4096, 4096],
    [80000, 40000, 12000],
    [80000, Infinity, 12000],
    [80001, -1, 12000],
    [200000, undefined, 16384],
    [80000, 0, 12000],
  ]) {
    const agent = { session: { requestHeader: () => ({ config: { ...x.agent.options, maxTokens } }) } };
    c.configure(agent, { contextWindow: window });
    assert.equal(c.contextWindow, window);
    assert.equal(c.policy.cfg.usableWindow, window - reserved);
  }
});

function assertInvalidated(x) {
  const c = x.controller();
  assert.equal(c.grant, null);
  assert.equal(c.latest, 0);
  assert.equal(c.requestSeq, -1);
  const measured = x.meter.measure(x.session).totalTokens;
  const decide = c.policy.decide.bind(c.policy);
  let seen;
  c.policy.decide = (groups, tokens) => {
    seen = tokens;
    return decide(groups, tokens);
  };
  try {
    c.notice(x.agent);
    assert.equal(seen, measured);
    // A projected or replayed surface may bypass session/event, even at the same seq.
    c.latest = measured + 999;
    c.latestSurfaceGen = x.session.surface.contentGeneration - 1;
    c.requestGeneration = c.latestSurfaceGen;
    seen = undefined;
    c.notice(x.agent);
    assert.equal(seen, measured);
    assert.equal(c.latest, 0);
  } finally {
    c.policy.decide = decide;
  }
}

for (const mode of ["hybrid", "pure"]) test(`${mode}: official pressure replacement invalidates usage and fold authorization`, async (t) => {
  const x = await setup(t, { auto: true, ...(mode === "pure" && { localCut: false }) });
  x.begin();
  x.round("large", "evidence example\n".repeat(57000));
  for (let n = 0; n < 4; n++) x.round("small" + n, "ok");
  x.end();
  x.begin("continue");
  x.notice({ contextWindow: 80000 });
  assert.ok(x.controller().grant);
  observeUsage(x, { inputTokens: 275000 });
  const c = x.controller(), p = c.policy;
  p.rentActive = p.rentDone = p.rentSummary = p.rentMixed = 777;
  p.est.prevLatest = c.latest;
  x.llm.stream = async function* () {
    yield { type: "text-delta", index: 0, text: "Summary of completed task." };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const e = x.engine;
  e.listedProviders = () => [{ id: "fixture", visibleModels: ["gpt-5.4"], baseURL: "https://offline.invalid" }];
  e.providerLayers = e.configurableProviders = e.catalogProviders = () => [];
  e.profilePatchText = () => "";
  assert.ok(await e.compactIfNeeded(x.agent, "pressure", x.signal));
  assert.equal(c.latestFromUsage, false);
  assert.equal(p.est.prevLatest, undefined);
  assert.equal(p.justCompacted, true);
  assert.deepEqual([p.rentDone, p.rentActive, p.rentSummary, p.rentMixed], [0, 0, 0, 0]);
  assertInvalidated(x);
  if (mode === "pure") {
    const events = x.session.snapshotEvents();
    assert.equal(events.filter(e => e.data.source?.kind === "spine-checkpoint").length, 0);
    const start = events.findIndex(e => e.type === "compaction/start");
    assert.ok(start >= 0);
    assert.equal(events[start + 1].type, "compaction/summary");
    assert.equal(events[start + 2].surfaceOp.op, "replace");
    assert.equal(events[start + 3].type, "compaction/end");
    x.round("after-pressure", "still working");
    x.end();
    if (e.answeredRoute != null) await (await persist(x)).reopen();
  }
});

test("hybrid: local cut references the exact archive and raw call", async (t) => {
  const x = await setup(t);
  x.begin();
  const preview = (await ingress(x, "huge", huge)).content[0].text;
  const bare = (target) => x.context({ action: "read", target });
  await assert.rejects(bare("huge"));
  for (let n = 0; n < 7; n++) x.round("local" + n);
  const original = x.round("huge", preview);
  for (let n = 7; n < 14; n++) x.round("local" + n);
  x.end();
  x.capture();
  observeUsage(x, { inputTokens: 97000 });
  x.notice({ contextWindow: 20000 });
  const c = x.controller(), p = c.policy, est = p.est;
  assert.ok(c.grant);
  assert.equal(est.prevLatest, 97000);
  const before = x.meter.measure(x.session).totalTokens;
  const unchanged = () => [est.ewmaCompactOut, est.ewmaSummaryRatio, est.ewmaFoldRatio, est.doneCompactions,
    p.rentDone, p.rentSummary, p.rentMixed, p.justCompacted, ...est.deltas];
  p.rentActive = 1000;
  p.rentDone = 800;
  p.rentSummary = 600;
  p.rentMixed = 500;
  const prior = unchanged();
  const hook = c.onLocalPrune.bind(c);
  let expectedActive = p.rentActive;
  c.onLocalPrune = (info, session) => {
    hook(info, session);
    const remaining = x.meter.measure(session).nodes
      .filter(({ seq }) => ["assistant/message", "tool/result"].includes(session.eventAt(seq).type))
      .reduce((sum, n) => sum + n.tokens, 0);
    expectedActive *= remaining / (remaining + info.removedTokens);
  };
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  const card = x.session.snapshotEvents().find((e) => e.data.source?.kind === "spine-checkpoint");
  assert.ok(card);
  const delta = x.meter.measure(x.session).totalTokens - before;
  assert.ok(delta < 0);
  assert.equal(c.latest, 97000 + delta);
  assert.equal(c.latestFromUsage, true);
  assert.equal(c.latestSurfaceGen, x.session.surface.contentGeneration);
  assert.equal(est.prevLatest, c.latest);
  assert.equal(c.requestSeq, -1);
  assert.equal(c.grant, null);
  assert.deepEqual(unchanged(), prior);
  assert.ok(expectedActive > 0 && expectedActive < 1000);
  assert.equal(p.rentActive, expectedActive);
  assert.ok(!x.session.surface.nodes.includes(original.seq));
  const priorQ = p.getOffloadPrior(), misses = est.archiveMisses;
  const page = await bare("huge#L4200-L4201");
  assert.equal(page.totalLines, huge.split("\n").length);
  assert.deepEqual(page.lines.map((r) => r.text), huge.split("\n").slice(4199, 4201));
  assert.ok(p.getOffloadPrior() > priorQ);
  assert.equal(est.archiveMisses, misses);
  const target = "cut:" + card.data.source.compactionId;
  assert.ok(card.data.content.some((b) => b.text.includes("[shadow:" + target + "]")));
  assert.ok((await x.context({ action: "read", target })).totalLines > 1);
  const id = card.sourceEventSeqs
    .map((n) => x.session.eventAt(n))
    .find((e) => e.type === "tool/result" && e.data.message.toolCallId.startsWith("local")).data
    .message.toolCallId;
  assert.equal((await x.context({ action: "read", target: id })).lines[0].text, "INFO healthy response");
});

function assertTiming(x, folds) {
  const events = x.session.snapshotEvents();
  const decisions = fs
    .readFileSync(join(shadowDirectory(), "spine-decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const committed = decisions.filter((d) => d.phase === "cut" && d.result === "committed");
  const starts = events.filter((e) => e.type === "compaction/start");
  const ends = events.filter((e) => e.type === "compaction/end");
  const cards = (kind) => events.filter((e) => e.type === "user/message" && e.data.source?.kind === kind);
  assert.equal(cards("spine-fold").length, folds);
  assert.equal(decisions.filter((d) => d.kind === "stage-fold").length, folds);
  assert.equal(starts.length, committed.length);
  assert.equal(ends.length, committed.length);
  assert.equal(cards("spine-checkpoint").length, committed.length);
  for (const [i, start] of starts.entries()) {
    const card = cards("spine-checkpoint")[i];
    assert.ok(start.seq < card.seq && card.seq < ends[i].seq);
    assert.equal(start.data.compactionId, ends[i].data.compactionId);
    assert.equal(start.data.compactionId, card.data.source.compactionId);
  }
  for (const card of cards("spine-fold")) {
    const price = x.session.eventAt(card.seq - 1);
    assert.equal(price.type, "compaction/prune");
    const { start, end } = price.data.shadowedRange;
    assert.deepEqual(card.surfaceOp, { op: "replace", startSeq: start, endSeq: end });
    assert.deepEqual(card.sourceEventSeqs, [price.seq, ...price.data.shadowedSeqs]);
    assert.ok(card.data.source.foldId);
    assert.equal(card.data.source.foldId, card.data.source.compactionId);
  }
  return committed.length;
}

test("hybrid: single group fold, checkpoint floor and separate lifecycle accounting", async (t) => {
  const x = await setup(t);
  x.begin();
  const tool = x.tool();
  assert.deepEqual(tool.parameters.properties.changes.items.required, ["start_id", "text"]);
  assert.match(tool.description, /ONLY when a <live_compact_notice> is present/);
  x.notice();
  x.round("solo", "solo evidence\n".repeat(20000));
  x.end();
  x.begin("continue");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "ok");
  const c = x.controller();
  const before = x.meter.measure(x.session).totalTokens;
  observeUsage(x, { inputTokens: before + 9000, outputTokens: 1500 });
  const req = x.notice({ contextWindow: 30000 });
  const {
    matches: [{ id }],
  } = await x.context({ action: "find", queries: ["solo evidence"] });
  const text = req.messages.at(-1).content[0].text;
  assert.ok(text.includes(id + " ("));
  assert.match(text, /tokens, work: shell pwd/);
  assert.match(text, /Low headroom .*Fold now/);
  assert.ok(!text.includes(id + ".." + id));
  const args = { action: "fold", changes: [{ start_id: id, text: "Single stage complete." }] };
  const outer = outerCall(x);
  const n = x.session.seq;
  const activeTokens = x.meter.measure(x.session).totalTokens - before;
  const result = await x.context(args, { callId: outer.exec.callId });
  assert.equal(c.lastOutputTokens, undefined);
  assert.equal(c.policy.est.ewmaCompactOut, 1150);
  assert.equal(c.latest, x.meter.measure(x.session).totalTokens + 9000 - activeTokens);
  assert.equal(c.policy.est.prevLatest, c.latest);
  assert.equal(c.latestSurfaceGen, x.session.surface.contentGeneration);
  assert.equal(c.grant, null);
  assert.equal(c.requestSeq, -1);
  assert.equal(x.session.seq, n + 2);
  const card = x.session.eventAt(n + 1);
  assert.equal(result.folded[0], "fold:" + card.data.source.foldId);
  assert.ok(isCheckpoint(x.session, card.seq));
  outer.finish();
  const retry = outerCall(x);
  await assert.rejects(x.context(args, retry.exec), /No current fold notice/);
  retry.finish();
  await assert.rejects(
    x.engine.commitSelectedSpan(
      x.agent,
      {
        start: card.seq,
        end: card.seq,
        card: { ok: true, text: "do not overwrite" },
      },
      x.signal,
    ),
    /checkpoint or user boundary/,
  );
  x.engine.pressureContexts.set(x.signal, {});
  try {
    await assert.rejects(
      x.engine.compactRegion(card.seq, card.seq, x.agent, x.signal),
      /only an existing checkpoint/,
    );
  } finally {
    x.engine.pressureContexts.delete(x.signal);
  }
  assert.equal(assertTiming(x, 1), 0);
  for (let n = 0; n < 14; n++) x.round("more" + n);
  x.end();
  x.capture();
  // Exercise the paired lifecycle on both hosts. 0.3's local-only extract
  // uses a separate prune protocol checked by #98 and #104.
  const original = x.engine.summarize.bind(x.engine);
  x.engine.summarize = async (...args) => ({
    ...(await original(...args)),
    provider: "fixture",
    model: "fixture-summary",
  });
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.ok(x.session.surface.nodes.includes(card.seq));
  assert.ok(assertTiming(x, 1) > 0);
  assert.equal(c.latestFromUsage, false);
  assert.equal(c.policy.est.prevLatest, undefined);
});

for (const mode of ["hybrid", "pure"]) test(`${mode}: branded transient notice, protected ranges and multi-level fold`, async (t) => {
  const x = await setup(t, { ...(mode === "pure" && { localCut: false }) });
  x.begin();
  for (let i = 0; i < 12; i++)
    x.round("work" + i, "alpha marker " + i + "\n" + "INFO ordinary record\n".repeat(1600));
  x.end();
  x.begin("next phase");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "protected");
  const seq = x.session.seq;
  const req = x.notice({ contextWindow: 80000 });
  assert.equal(x.session.seq, seq);
  assert.ok(isAgentLoopRequest(req));
  assert.match(req.messages.at(-1)?.content[0].text ?? "", /<live_compact_notice>/);
  assert.equal(x.llm.stream({ messages: [], sessionId: x.session.id }).messages.length, 0);
  const { matches } = await x.context({ action: "find", queries: ["alpha marker"] });
  assert.equal(matches.length, 12);
  const change = (a, b, text) => ({ start_id: matches[a].id, end_id: matches[b].id, text });
  const outer = outerCall(x);
  const fold = (changes) => x.context({ action: "fold", changes }, outer.exec);
  const pendingSeq = x.session.seq;
  await assert.rejects(fold([change(4, 1, "backwards")]));
  await assert.rejects(fold([change(0, 5, "first"), change(5, 8, "overlap")]));
  await assert.rejects(fold([change(0, 2, "first"), change(4, 8, "gap")]), /non-contiguous fold boundary/);
  assert.equal(x.session.seq, pendingSeq);
  const c = x.controller();
  observeUsage(x, { outputTokens: 2800 });
  const before = x.meter.measure(x.session).totalTokens;
  const result = await fold([change(0, 5, "first milestone"), change(6, 11, "second milestone with evidence and follow-up")]);
  outer.finish();
  assert.ok(x.meter.measure(x.session).totalTokens < before);
  assert.equal(result.folded.length, 2);
  const aTokens = c.estimate("first milestone"), bTokens = c.estimate("second milestone with evidence and follow-up");
  const first = Math.round(2800 * aTokens / (aTokens + bTokens));
  const second = Math.round(2800 * bTokens / (aTokens + bTokens));
  assert.equal(c.policy.est.ewmaCompactOut, 0.7 * (0.7 * 1000 + 0.3 * first) + 0.3 * second);
  assert.equal(c.lastOutputTokens, undefined);
  const raw = await x.context({ action: "read", target: result.folded[0], query: "alpha marker 0" });
  assert.equal(raw.lines[0].text, "alpha marker 0");
  x.round("trigger", "active work");
  const notice = x.notice({ contextWindow: 1500 });
  assert.match(notice.messages.at(-1)?.content[0].text ?? "", /x\d+/);
  assert.match(notice.messages.at(-1).content[0].text, /summary: first milestone/);
  assert.ok(c.grant.decision.piggybackFold);
  const summaries = await x.context({ action: "find", queries: ["milestone"] });
  const [a, b] = summaries.matches;
  assert.ok(a.id.startsWith("x") && b.id.startsWith("x"));
  const originalCatalog = await x.context({ action: "read", target: result.folded[0] + ":catalog" });
  const replacement = outerCall(x);
  const nested = await x.context({
    action: "replace",
    changes: [{ start_id: a.id, end_id: b.id, text: "Combined milestones" }],
  }, replacement.exec);
  replacement.finish();
  const catalog = await x.context({ action: "read", target: nested.folded[0] + ":catalog" });
  assert.ok(catalog.lines.some((row) => row.text.includes(result.folded[0])));
  assert.ok(catalog.lines.some((row) => row.text === originalCatalog.lines[0].text));
  const combined = x.session.snapshotEvents().find((e) => e.data.source?.foldId === nested.folded[0].slice(5));
  const directory = combined.data.content
    .map((b) => b.text)
    .join("\n")
    .split("<penro_directory>")[1];
  assert.ok(directory.includes(originalCatalog.lines[0].text));
  assert.equal(assertTiming(x, 3), 0);
  x.end();
  if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
});

test("hybrid: active service, stand-down, disabled settings and teardown", async (t) => {
  const x = await setup(t);
  x.begin();
  const inactive = { ...x.agent, ctx: { get: () => ({}) } };
  assert.equal((await ingress(x, "inactive", huge, "bash", { exec: { agent: inactive } })).content, undefined);
  await assert.rejects(x.context({ action: "find", queries: ["test"] }, { agent: inactive }), /active/);
  x.engine.standDown = () => true;
  assert.equal((await ingress(x, "peer", huge)).content, undefined);
  x.engine.standDown = () => false;
  x.engine.liveConfig = { ingressOffload: false, stageFold: false };
  assert.equal((await ingress(x, "off", huge)).content, undefined);
  assert.equal(x.notice().messages.length, 0);
  x.engine.liveConfig = {};
  assert.equal(
    (
      await ingress(x, "vault", huge, "read", {
        exec: { arguments: { file_path: join(shadowDirectory(), "secret") } },
      })
    ).content,
    undefined,
  );
  assert.equal((await ingress(x, "source", "x".repeat(44000), "read")).content, undefined);
  x.engine.clearSessionTables();
  assert.equal(x.tool(), null);
  assert.equal((await ingress(x, "retired", huge)).content, undefined);
});

test("hybrid: archive failure, active todo and sibling calls cannot change a surface", async (t) => {
  const x = await setup(t);
  x.begin();
  x.round("todo", "count: 1", "todo_write", { todos: [{ content: "unfinished", status: "in_progress" }] });
  for (let i = 0; i < 12; i++) x.round("huge" + i, "marker\n" + "tool execution ok\n".repeat(1300));
  x.end();
  x.begin();
  x.notice({ contextWindow: 50000 });
  const { matches } = await x.context({ action: "find", queries: ["marker", "unfinished"] });
  assert.ok(matches.length && matches.every((m) => !m.cue.includes("unfinished")));
  const change = { start_id: matches[0].id, end_id: matches.at(-1).id, text: "Complete." };
  const outer = outerCall(x);
  const before = [...x.session.surface.nodes];
  const args = { action: "fold", changes: [change] };
  await assert.rejects(x.context(args, { ...outer.exec, parent: {}, rootCallId: "unmatched" }), /alone/);
  const root = shadowDirectory();
  const bad = join(x.root, "plain");
  fs.writeFileSync(bad, "file");
  process.env.SPINE_SHADOW_DIR = bad;
  try {
    await assert.rejects(x.context(args, outer.exec));
  } finally {
    process.env.SPINE_SHADOW_DIR = root;
  }
  assert.deepEqual(x.session.surface.nodes, before);
  outer.finish();
});

async function foldFixture(t) {
  const x = await setup(t);
  x.begin();
  x.round("ptc-source", "PTC evidence\n".repeat(8000));
  x.end();
  x.begin("next phase");
  x.notice({ contextWindow: 12000 });
  const c = x.controller();
  assert.ok(c.grant);
  const [id] = c.grant.spans.keys();
  return { x, c, changes: [{ start_id: id, text: "Completed stage and evidence." }] };
}

function ptcEvent(x, type, outerId, subCallId, name = "live_compact_context") {
  return x.append(type, { rootCallId: outerId, parentCallId: outerId, subCallId, name, arguments: {},
    ...(type === "tool/ptc-dispatch" && { isError: false, content: [block("done")] }),
  });
}

function guardReason(x, extra) {
  const exec = { agent: x.agent, name: "bash", arguments: {}, signal: x.signal, ...extra };
  return typeof x.tools.guardReason === "function" ? x.tools.guardReason(exec)
    : x.tools.checkGuards(exec)?.reason;
}

for (const action of ["fold", "replace"]) {
  test(`hybrid PTC: solo ${action} retains its outer call and seals every later context action`, async (t) => {
    const { x, c, changes } = await foldFixture(t);
    const outer = outerCall(x, { name: "run_code" });
    const exec = { parent: {}, rootCallId: outer.exec.callId, callId: outer.exec.callId + ":ptc:1" };
    ptcEvent(x, "tool/ptc-dispatch-start", exec.rootCallId, exec.callId);
    const result = await x.context({ action, changes }, exec);
    assert.equal(result.folded.length, 1);
    assert.ok(x.session.surface.nodes.includes(outer.event.seq), "pending outer assistant remains on the surface");
    const nodes = [...x.session.surface.nodes], seq = x.session.seq;
    const metrics = [x.engine.stateFor(x.agent).stageFoldCount, x.engine.stateFor(x.agent).recallCount,
      x.engine.stateFor(x.agent).ingressOffloadCount, c.policy.est.archiveMisses, c.pending.size];
    for (const suffix of ["", ":next"]) for (const action of ["read", "find", "fold", "replace"]) {
      await assert.rejects(x.context({ action, target: result.folded[0], queries: ["PTC"], changes },
        { ...exec, callId: exec.callId + suffix }), /Fold must be called alone/);
    }
    const sibling = { parent: {}, rootCallId: exec.rootCallId, callId: exec.rootCallId + ":ptc:2" };
    assert.equal(guardReason(x, sibling), "Fold must be called alone");
    assert.equal(guardReason(x, { callId: "unrelated", rootCallId: "unrelated" }), undefined);
    assert.equal((await ingress(x, sibling.callId, huge, "bash", { exec: sibling })).content, undefined);
    assert.deepEqual(x.session.surface.nodes, nodes);
    assert.equal(x.session.seq, seq);
    assert.deepEqual([x.engine.stateFor(x.agent).stageFoldCount, x.engine.stateFor(x.agent).recallCount,
      x.engine.stateFor(x.agent).ingressOffloadCount, c.policy.est.archiveMisses, c.pending.size], metrics);
    ptcEvent(x, "tool/ptc-dispatch", exec.rootCallId, exec.callId);
    outer.finish();
    if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
  });

  test(`hybrid PTC: ${action} rejects stale, multiple, and prior sibling calls without a replacement`, async (t) => {
    for (const scenario of ["missing", "stale", "multi", "unfinished-multi", "non-ptc-parent", "same-id-parent", "sibling-start", "sibling-result"]) {
      await t.test(scenario, async (t) => {
        const { x, c, changes } = await foldFixture(t);
        let unfinished;
        if (scenario === "unfinished-multi") unfinished = outerCall(x, { name: "bash",
          siblings: [{ id: "unfinished-sibling", name: "read", arguments: "{}" }],
        });
        let outer;
        if (unfinished) {
          const id = "pending-compact";
          const data = unfinished.event.data;
          const event = x.append("assistant/message", { ...data, message: { ...data.message,
            content: [{ type: "tool-call", id, name: "run_code", arguments: "{}" }],
          } }, { surfaceOp: "append" });
          outer = { event, exec: { callId: id, rootCallId: id } };
        } else if (scenario !== "missing") outer = outerCall(x, { name: scenario === "non-ptc-parent" ? "live_compact_context" : "run_code",
          ...(scenario === "multi" && { siblings: [{ id: "parallel-outer", name: "run_code", arguments: "{}" }] }),
        });
        const rootCallId = scenario === "stale" ? "older-root" : outer?.exec.callId ?? "absent-root";
        const exec = { parent: {}, rootCallId, callId: scenario === "same-id-parent" ? rootCallId : rootCallId + ":ptc:1" };
        if (scenario.startsWith("sibling-")) ptcEvent(x,
          scenario === "sibling-start" ? "tool/ptc-dispatch-start" : "tool/ptc-dispatch",
          rootCallId, rootCallId + ":ptc:0", "bash");
        const nodes = [...x.session.surface.nodes], seq = x.session.seq;
        await assert.rejects(x.context({ action, changes }, exec), /Fold must be called alone/);
        assert.deepEqual(x.session.surface.nodes, nodes);
        assert.equal(x.session.seq, seq);
        assert.ok(!c.sealed(exec));
        assert.equal(x.session.snapshotEvents().some((e) => e.data.source?.kind === "spine-fold"), false);
        outer?.finish?.();
        unfinished?.finish();
      });
    }
  });
}

test("hybrid PTC: seal is installed before append callbacks and remains while durable flush is pending", async (t) => {
  const { x, c, changes } = await foldFixture(t);
  const outer = outerCall(x, { name: "run_code" });
  const exec = { parent: {}, rootCallId: outer.exec.callId, callId: outer.exec.callId + ":ptc:1" };
  ptcEvent(x, "tool/ptc-dispatch-start", exec.rootCallId, exec.callId);
  const sibling = { ...exec, callId: exec.rootCallId + ":ptc:2" };
  let release, atAppend;
  x.ctx.sessions.flush = () => new Promise((resolve) => { release = resolve; });
  const append = x.session.append.bind(x.session);
  x.session.append = (type, ...rest) => {
    if (type === "compaction/prune") atAppend = guardReason(x, sibling);
    return append(type, ...rest);
  };
  const fold = x.context({ action: "fold", changes }, exec);
  assert.equal(atAppend, "Fold must be called alone");
  assert.equal(typeof release, "function");
  assert.equal(c.busy, true);
  assert.equal(guardReason(x, sibling), "Fold must be called alone");
  await assert.rejects(x.context({ action: "find", queries: ["PTC"] }, sibling), /Fold must be called alone/);
  release();
  await fold;
  assert.equal(c.busy, false);
  ptcEvent(x, "tool/ptc-dispatch", exec.rootCallId, exec.callId);
  outer.finish();
});

test("hybrid PTC: notices use the exact transport guidance only for a sole run_code surface", async (t) => {
  const { x, c } = await foldFixture(t);
  const native = "Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.";
  const ptc = "Call run_code alone with only await tools.live_compact_context({action:'fold',changes:[{start_id,end_id,text}]}). Use tools.live_compact_context({action:'find',queries:[...]}) to inspect groups.";
  const service = x.engine.hostService.bind(x.engine);
  for (const api of ["getAll", "wireSchemas"]) for (const names of [["run_code"], ["run_code", "read"], ["read"]]) {
    const tools = {
      get(name, agent) { assert.equal(agent, x.agent); return names.includes(name) ? { name } : undefined; },
      [api](agent) { assert.equal(agent, x.agent); const entries = names.map((name) => ({ name }));
        return api === "wireSchemas" ? { schemas: entries } : entries; },
    };
    x.engine.hostService = (name) => name === "tools" ? tools : service(name);
    c.invalidateGrant();
    const text = x.notice({ contextWindow: 12000 }).messages.at(-1).content[0].text;
    assert.ok(text.includes(names.length === 1 && names[0] === "run_code" ? ptc : native));
    assert.equal(text.includes(ptc), names.length === 1 && names[0] === "run_code");
  }
});

test("hybrid: exact long-line pagination, SHA tampering and bounded stats", async (t) => {
  const x = await setup(t);
  x.begin();
  const line = "0123456789".repeat(13000);
  const target = "ingress:long";
  assert.ok((await ingress(x, "long", line)).content);
  const page = await x.context({ action: "read", target });
  assert.equal(page.nextOffset, 1);
  assert.ok(page.nextColumn > 0);
  assert.ok(x.controller().estimate(JSON.stringify(page)) <= 4000);
  const next = await x.context({ action: "read", target, offset: page.nextOffset, column: page.nextColumn });
  assert.equal(next.lines[0].text, line.slice(page.nextColumn, page.nextColumn + next.lines[0].text.length));
  const dir = sessionDir(shadowDirectory(), x.session.id);
  const file = join(
    dir,
    fs.readdirSync(dir).find((n) => n.endsWith(".raw")),
  );
  fs.appendFileSync(file, "!");
  await assert.rejects(x.context({ action: "read", target }));
  const { execFileSync } = await import("node:child_process");
  const stats = (...flags) =>
    execFileSync(process.execPath, ["bin/dsh-live-compact.js", "stats", ...flags], { encoding: "utf8" });
  const measured = JSON.parse(stats("--json"));
  assert.equal(measured.ingressOffloadCount, 1);
  assert.equal(measured.recallCount, 2);
  assert.match(stats(), /^cuts 0\nsaved 0\nrewrite 0\ningress 1 /);
});

test("hybrid: dynamic tool ingress, exact read/error boundaries and request pricing", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ cost: { input: 2, cacheWrite: 3, cacheRead: 0.5, output: 8 } });
  const c = x.controller();
  const medium = "ok more\n".repeat(1800);
  assert.ok(c.estimate(medium) >= 2500 && c.estimate(medium) <= 5000);
  for (const name of ["bash", "job_output", "mcp__test__search", "grep", "glob", "fs_search", "ls", "web"]) {
    const out = await ingress(x, name, medium, name);
    assert.ok(out.content?.[0].text.includes("[shadow:ingress:" + name + "]"), name);
  }
  assert.equal(c.cacheWriteMultiplier, 1.5);
  assert.equal(c.policy.cfg.cacheWriteMultiplier, 1.5);
  assert.deepEqual(c.rates, [2, 0.5, 8]);
  assert.equal(c.policy.cfg.readHardCapTokens, undefined);
  for (const [cw, expected] of [[1.75, 1.75], [0, 1], [-1, 1], [Infinity, 1]]) {
    c.configure(x.agent, { cacheWriteMultiplier: cw, cost: { input: 1, cacheWrite: 2 } });
    assert.equal(c.policy.cfg.cacheWriteMultiplier, expected);
  }
  const exact = (n) => {
    const text = "x".repeat(4 * (n - c.estimate("xxxx") + 1));
    assert.equal(c.estimate(text), n);
    return text;
  };
  const cap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP, floor = POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS;
  for (const name of ["read", "read_file", "view", "fs_read", "str_replace_editor"]) {
    const opts = { exec: { arguments: { command: "view", path: "docs.md" } } };
    assert.equal((await ingress(x, name, exact(cap), name, opts)).content, undefined);
    assert.ok((await ingress(x, name, exact(cap + 1), name, opts)).content);
  }
  const error = { result: { isError: true } };
  assert.equal((await ingress(x, "err", exact(floor), "bash", error)).content, undefined);
  assert.ok((await ingress(x, "err", exact(floor + 1), "bash", error)).content);
  const vault = { exec: { arguments: { command: "cat " + shadowDirectory() + "/a.raw" } } };
  assert.equal((await ingress(x, "recursion", huge, "bash", vault)).content, undefined);
  x.engine.liveConfig = { ingressMinTokens: 5000 };
  assert.equal((await ingress(x, "override", medium)).content, undefined);
  x.engine.liveConfig = { ingressMinTokens: 100000 };
  assert.ok((await ingress(x, "longer", "x".repeat(200001))).content);
});

test("hybrid: turn expiration, per-step path reuse, and vault isolation", async (t) => {
  const x = await setup(t);
  x.begin();
  await ingress(x, "expired", huge);
  const c = x.controller(), policy = c.policy;
  const initial = policy.getOffloadPrior();
  const step = (...tools) => c.observe({ type: "assistant/message", data: { message: {
    content: tools.map(([name, args]) => ({ type: "tool-call", name, arguments: JSON.stringify(args) })),
  } } }, x.session);
  step(["bash", { command: "cat src/a.ts src/a.ts x.jsonl util.cpp" }], ["read", { path: "Makefile" }]);
  assert.deepEqual([...c.lastRead.keys()], ["src/a.ts", "x.jsonl", "util.cpp", "Makefile"]);
  step(["grep", { path: "src/a.ts" }], ["edit", { file_path: "src/a.ts" }]);
  assert.equal(policy.getReuseTau(), 7.5 + 0.25 / Math.LN2);
  const tau = policy.getReuseTau();
  step(["edit", { file_path: "src/a.ts" }], ["live_compact_context", { query: "ignored.md" }],
    ["bash", { command: "cat " + shadowDirectory() + "/secret.txt visible.go" }],
    ["grep", { path: "compaction-spine/a.ts" }], ["read", { path: "spine-shadow/b.ts" }]);
  assert.ok(policy.getReuseTau() < tau);
  assert.deepEqual([...c.lastRead.keys()], ["x.jsonl", "util.cpp", "Makefile", "src/a.ts", "visible.go"]);
  c.observe({ type: "turn/start" }, x.session);
  assert.equal(c.lastRead.size, 0);
  assert.equal(c.pending.size, 0);
  assert.ok(policy.getOffloadPrior() < initial);
  assert.equal(policy.est.offloadBeta, 10);
  step(["bash", { command: "cat src/a.ts" }]);
  assert.equal(policy.est.archiveMisses, 0);
});

test("hybrid: Windows drive and 8.3 names preserve vault boundaries in reuse samples", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const controller = x.controller();
  const previous = process.env.SPINE_SHADOW_DIR;
  try {
    const root = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hybrid\\shadow";
    process.env.SPINE_SHADOW_DIR = root;
    const args = { command: "cat " + root + "\\secret.txt C:\\src\\RUNNER~1\\visible.go" };
    const call = { type: "tool-call", name: "bash", arguments: JSON.stringify(args) };
    controller.observe({ type: "assistant/message", data: { message: { content: [call] } } }, x.session);
    assert.deepEqual([...controller.lastRead.keys()], ["C:/src/RUNNER~1/visible.go"]);
  } finally {
    process.env.SPINE_SHADOW_DIR = previous;
  }
});

test("hybrid: step zero and heuristic-to-provider transition add no artificial burst", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const c = x.controller(), est = c.policy.est;
  assert.equal(est.stageCalls, 0);
  assert.equal(est.prevLatest, undefined);
  const old = [...est.deltas];
  x.round("first", "ok");
  x.notice();
  assert.equal(est.prevLatest, x.meter.measure(x.session).totalTokens);
  x.round("second", "ok");
  observeUsage(x, { inputTokens: 10700 });
  assert.equal(est.prevLatest, undefined);
  x.notice();
  assert.deepEqual(est.deltas, old);
  x.round("third", "ok");
  observeUsage(x, { inputTokens: 10990 });
  x.notice();
  x.notice();
  assert.deepEqual(est.deltas, [...old, 290]);
});

test("hybrid: both prior steps and the entire priced active tail reach policy", async (t) => {
  const x = await setup(t);
  x.begin();
  x.round("prev1", "one");
  x.round("prev2", "two");
  x.end();
  x.begin();
  x.notice();
  const p = x.controller().policy;
  assert.equal(p.est.stageCalls, 1);
  const decide = p.decide.bind(p);
  let decision, seen;
  p.decide = (groups, tokens) => {
    seen = groups;
    return (decision = decide(groups, tokens));
  };
  for (let i = 1; i <= 3; i++) {
    x.round("tail" + i, "recent evidence");
    x.notice();
    assert.ok(seen.every((g) => g.complete));
    assert.equal(seen.filter((g) => g.kind === "user").length, 2);
    assert.equal(decision.inventory.completedNodes.length, 2);
    assert.equal(decision.inventory.activeWorkNodes.length, i);
    assert.equal(decision.protectedCount, i);
    assert.equal(decision.protectedTokens, decision.inventory.activeTotalTokens);
    assert.ok(decision.protectedTokens > 0);
  }
});

test("hybrid: small completed Flash turn emits the first earned notice with fidelity contract", async (t) => {
  const x = await setup(t);
  const opts = { model: "glm-5.3-flash", priceRates: [1, 1, 1] };
  x.begin();
  x.notice(opts);
  x.round("brief", "information\n".repeat(1500), "bash", { command: "cat <file>.txt" });
  x.end();
  x.begin();
  const c = x.controller(), p = c.policy;
  observeUsage(x, { inputTokens: 13000 });
  let rent = 0;
  for (let step = 0; step < 30; step++) {
    const req = x.notice(opts);
    if (req.messages.length) {
      assert.ok(rent > 0);
      assert.equal(p.rentDone, 0);
      assert.equal(c.grant.decision.mode, "done");
      assert.ok(c.grant.decision.inventory.completedTokens < 10000);
      assert.equal(p.settings.lambda, 2);
      const text = req.messages.at(-1).content[0].text;
      assert.ok(text.includes(fidelityContract));
      assert.ok(text.includes("skip if finishing soon or too little is obsolete"));
      assert.match(text, /work: bash cat file.txt/);
      assert.match(text, /~\d+K net/);
      assert.ok(c.estimate(text) <= 800);
      assert.ok(!text.includes("<file>"));
      return;
    }
    assert.ok(p.rentDone > rent, "a consumed rent integral must produce a notice");
    rent = p.rentDone;
    x.round("carry" + step, "ok");
  }
  assert.fail("small completed work should amortize the fold");
});

test("hybrid: summary-only decision and completed-pool prune preserve other rents", async (t) => {
  const x = await setup(t);
  x.begin();
  for (const title of ["first checkpoint", "second checkpoint"]) {
    const message = createUserMessage({ source: { kind: "spine-checkpoint" },
      content: [block("warning"), block(title + "\n" + "details ".repeat(1000))] });
    x.append("user/message", message, { surfaceOp: "append" });
  }
  x.end();
  x.begin();
  const req = x.notice({ contextWindow: 3000 });
  const c = x.controller(), p = c.policy;
  assert.equal(c.grant.decision.foldOnlyAuthorized, true);
  assert.match(req.messages.at(-1).content[0].text, /Merge redundant summaries/);
  assert.equal(c.grant.spans.size, 2);
  x.round("completed", "done evidence");
  x.end();
  x.begin();
  x.round("current", "active evidence");
  const before = x.meter.measure(x.session);
  const remaining = before.nodes
    .filter(({ seq }) => x.session.eventAt(seq).data.message?.toolCallId === "completed" ||
      x.session.eventAt(seq).data.message?.content[0]?.id === "completed")
    .reduce((sum, n) => sum + n.tokens, 0);
  assert.ok(remaining > 0);
  p.rentActive = 111;
  p.rentDone = 800;
  p.rentMixed = 222;
  p.rentSummary = 333;
  c.onLocalPrune({ chunkEnd: 2, removedTokens: remaining, summaryTokens: 10 }, x.session);
  assert.deepEqual([p.rentDone, p.rentActive, p.rentMixed, p.rentSummary], [400, 111, 222, 333]);
});

test("hybrid: a failed post-fold measurement cannot bypass durable flush", async (t) => {
  const x = await setup(t);
  x.begin();
  x.round("source", "long record\n".repeat(8000));
  x.end();
  x.begin();
  x.notice({ contextWindow: 12000 });
  const c = x.controller();
  const [id] = c.grant.spans.keys();
  observeUsage(x, { inputTokens: 42000 });
  const outer = outerCall(x);
  const generation = x.session.surface.contentGeneration;
  const measure = x.meter.measure.bind(x.meter);
  let flushed = 0;
  x.ctx.sessions.flush = async () => { flushed++; };
  x.meter.measure = (session) => {
    if (session.surface.contentGeneration !== generation) throw Error("unavailable meter");
    return measure(session);
  };
  await x.context({ action: "fold", changes: [{ start_id: id, text: "completed stage" }] }, outer.exec);
  outer.finish();
  assert.equal(flushed, 1);
  assert.equal(c.grant, null);
  assert.equal(c.latestFromUsage, false);
  assert.equal(c.policy.est.prevLatest, undefined);
  if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
});

for (const via of ["config", "env"]) test(`pure via ${via}: no captures or maintenance across three large turns`, async t => {
  const previous = process.env.SPINE_LOCAL_CUT;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_LOCAL_CUT;
    else process.env.SPINE_LOCAL_CUT = previous;
  });
  process.env.SPINE_LOCAL_CUT = via === "env" ? "0" : "1";
  const x = await setup(t, { auto: true, ...(via === "config" && { localCut: false }) });
  const { engine, agent, signal, session, ctx } = x;
  const capture = t.mock.method(engine, "captureOne");
  const schedule = t.mock.method(engine, "scheduleTurnEndMaintenance");
  const maintenance = t.mock.method(agent, "runMaintenance");
  const mid = t.mock.method(engine, "tryMidTurnCut");
  const pressure = engine.answeredRoute != null && t.mock.method(engine, "compactPressure");
  for (let turn = 1; turn <= 3; turn++) {
    x.begin();
    agent.status = "running";
    const id = "trace" + turn;
    const preview = await ingress(x, id, huge);
    assert.ok(preview.content[0].text.includes("[shadow:ingress:" + id + "]"));
    x.round(id, preview.content[0].text, "bash");
    for (const target of [id, "ingress:" + id]) {
      const r = await x.context({ action: "read", target, query: "first diagnostic" });
      assert.equal(r.lines[0].line, 6301);
    }
    for (let i = 0; i < 8; i++) {
      const event = x.round(id + "-" + i, "read evidence\n".repeat(1800), "read");
      ctx.emit("session/event", session, event);
    }
    assert.ok(x.meter.measure(session).totalTokens > 48000);
    const modelSelection = turn === 2 ? { provider: "fixture", model: "switched" } : agent.options;
    const step = { agent, signal, turn, step: 10, messages: [], modelSelection };
    await ctx.waterfall("agent/pre-step", step, async () => ({ kind: "enter" }));
    if (pressure && turn === 2) assert.equal(pressure.mock.calls.at(-1).arguments[3], true);
    assert.equal(mid.mock.callCount(), 0);
    assert.equal(await engine.runDriverMaintenance(agent, signal, turn, session.seq - 1), false);
    await engine.runTurnStoppingMaintenance(agent, signal, turn);
    x.end();
    ctx.emit("session/event", session, session.eventAt(session.seq - 1));
    agent.status = "idle";
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(await engine.finishTurn(agent), false);
    assert.equal(engine.pendingCaptures.size + engine.pendingCuts.size + engine.pendingCatchups.size, 0);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(schedule.mock.callCount() + capture.mock.callCount() + maintenance.mock.callCount(), 0);
  assert.equal(session.snapshotEvents().some(e => e.data.source?.kind === "spine-checkpoint"), false);
  if (engine.answeredRoute != null) await (await persist(x)).reopen();
});
