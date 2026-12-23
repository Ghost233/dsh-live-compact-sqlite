import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { buildSessionHeader } from "@deepseek-ai/dsh-session";
import { Session } from "@deepseek-ai/dsh-session-store";
import { ArraySessionData } from "@deepseek-ai/dsh-session-data";
import { hybridSettings, engineConfig } from "../settings.js";
import { validateV4 } from "../repair-v4.js";
import { setup, outerCall, persist } from "./helpers/hybrid.mjs";

test("first step: explicit opt-in, no new option passed to the stock engine", () => {
  const env = { SPINE_FIRST_STEP_PREFIX: "1" };
  assert.equal(hybridSettings({}, {}).firstStepPrefix, false);
  assert.equal(hybridSettings({}, env).firstStepPrefix, true);
  assert.equal(hybridSettings({ firstStepPrefix: { get: () => false } }, env).firstStepPrefix, false);
  assert.equal("firstStepPrefix" in engineConfig({ firstStepPrefix: true }), false);
});

const message = (kind, fields = {}, text = kind) => createUserMessage({
  source: { kind, ...fields }, content: [{ type: "text", text }],
});
const task = message("user");
const relay = message("agent-message", { form: "relay", senderSessionId: "parent" });
const rules = message("agent-instructions", {
  form: "instructions", baseline: true, baselineIdentity: "workspace",
  changes: [{ action: "set", scope: ".", path: "AGENTS.md", digest: "v1" }],
});
const skills = message("skill-catalog", { form: "catalog", entries: [{ name: "review", description: "Review" }] });
const runtime = message("runtime-context", { form: "snapshot", sections: [{ name: "id", text: "current" }] });
const time = message("time-context", { form: "snapshot", sections: [{ name: "time", text: "now" }] });
const enter = (...messages) => Object.freeze({ kind: "enter", startsRequestSeries: true, messages: Object.freeze(messages) });
const batch = enter(task, rules, runtime, skills, time);

function preStep(x, decision, patch = {}) {
  const event = { agent: x.agent, turn: 1, step: 1, signal: x.signal, modelSelection: x.agent.options, messages: [task], ...patch };
  let calls = 0;
  return x.ctx.waterfall("agent/pre-step", event, async () => {
    assert.equal(++calls, 1);
    return typeof decision === "function" ? decision() : decision;
  });
}

test("first step: opt-in moves only existing messages, including an independent relay", async (t) => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false });
  assert.equal("firstStepPrefix" in x.engine.config, false);
  const before = x.session.seq;
  for (const input of [task, relay]) {
    const decision = enter(input, rules, runtime, skills, time);
    const result = await preStep(x, decision, { messages: [input] });
    assert.equal(result.startsRequestSeries, true);
    const expected = [rules, skills, input, runtime, time];
    assert.equal(result.messages.length, expected.length);
    expected.forEach((m, i) => assert.equal(result.messages[i], m));
    assert.equal(await preStep(x, result, { messages: [input] }), result);
  }
  const reversed = await preStep(x, enter(task, time, skills, runtime, rules));
  assert.deepEqual(reversed.messages, [rules, skills, task, time, runtime]);
  const early = await preStep(x, enter(task, rules, runtime, skills));
  assert.deepEqual([...early.messages, time], (await preStep(x, batch)).messages);
  assert.equal(x.session.seq, before);
});

test("first step: the default preserves DSH order, both stable blocks are optional", async (t) => {
  const previous = process.env.SPINE_FIRST_STEP_PREFIX;
  delete process.env.SPINE_FIRST_STEP_PREFIX;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_FIRST_STEP_PREFIX;
    else process.env.SPINE_FIRST_STEP_PREFIX = previous;
  });
  const x = await setup(t);
  assert.equal(await preStep(x, batch), batch);
  x.engine.liveConfig = { firstStepPrefix: true };
  for (const stable of [rules, skills]) {
    assert.deepEqual((await preStep(x, enter(task, stable))).messages, [stable, task]);
  }
  x.begin();
  assert.equal(await preStep(x, batch), batch);
});

test("first step: automatic mode honors seeded sessions, engine ownership and stand-down", async (t) => {
  const config = { auto: true, firstStepPrefix: true };
  const fork = await setup(t, config, {
    header: buildSessionHeader("fork", { isSeeded: true }), events: [], inheritedEventCount: 0,
  });
  fork.agent.status = "running";
  assert.equal(await preStep(fork, batch), batch);
  const x = await setup(t, config);
  x.agent.status = "running";
  assert.deepEqual((await preStep(x, batch)).messages, [rules, skills, task, runtime, time]);
  const foreign = { ...x.agent, ctx: fork.agent.ctx };
  assert.equal(await preStep(x, batch, { agent: foreign }), batch);
  x.engine.standDown = () => true;
  assert.equal(await preStep(x, batch), batch);
});

test("first step: leave ambiguous input, incomplete context and downstream decisions alone", async (t) => {
  const x = await setup(t, { firstStepPrefix: true });
  const change = (m, fields) => ({ ...m, source: { ...m.source, ...fields } });
  for (const decision of [
    { kind: "reject" }, enter(task, runtime, time), enter({ ...task }, rules),
    enter(task, rules, message("unknown")), enter(task, rules, message("skill-invocation")),
    enter(task, skills, change(rules, { changes: [{ action: "remove" }] })),
    enter(task, skills, change(rules, { baseline: false })),
    enter(task, rules, change(skills, { update: true })), enter(task, rules, change(skills, { incomplete: true })),
    enter(task, rules, { ...skills, content: [{ type: "image" }] }),
    enter(task, rules, { ...skills, id: rules.id }), enter(task, rules, { ...rules, id: "another" }),
  ]) assert.equal(await preStep(x, decision), decision);
  for (const patch of [
    { turn: 2 }, { step: 2 }, { messages: [task, relay] }, { signal: AbortSignal.abort() },
  ]) assert.equal(await preStep(x, batch, patch), batch);
  const error = new Error("downstream");
  await assert.rejects(preStep(x, () => { throw error; }), (e) => e === error);
});

test("first step: committed prefix survives local cuts, stage fold and strict V4 zstd restore", async (t) => {
  const x = await setup(t, { firstStepPrefix: true, localCut: true, stageFold: true });
  const admitted = await preStep(x, batch);
  const initial = [rules, skills, task, runtime, time];
  assert.deepEqual(admitted.messages, initial);
  assert.equal(x.session.surface.nodes.length, 0, "pre-step must leave admission to the host");
  x.begin(admitted.messages);
  const firstNodes = [...x.session.surface.nodes];
  assert.equal(firstNodes.length, 5);
  assert.deepEqual(firstNodes.map((seq) => x.session.eventAt(seq).data), initial);
  const prefix = firstNodes.slice(0, 3);
  const prefixEvents = structuredClone(prefix.map((seq) => x.session.eventAt(seq)));
  function intact(session) {
    assert.deepEqual([...session.surface.nodes.slice(0, 3)], prefix);
    assert.deepEqual(prefix.map((seq) => session.eventAt(seq)), prefixEvents);
    assert.deepEqual(prefix.map((seq) => session.deriveEventMessage(session.eventAt(seq))), initial.slice(0, 3));
    for (const event of session.snapshotEvents().filter((e) => e.type === "compaction/prune")) {
      assert.ok(prefix.every((seq) => !event.data.shadowedSeqs.includes(seq)), "stable prefix must never be pruned");
    }
  }

  for (let n = 0; n < 5; n++) {
    x.round("prefix-first-" + n, ("INFO first phase service healthy " + n + "\n").repeat(1800));
  }
  const firstTokens = x.meter.measure(x.session).totalTokens;
  assert.ok(firstTokens > 25000, "five real tool rounds must exceed 25K tokens");
  assert.ok(firstTokens >= 48000, "fixture must reach the real cloud local-cut trigger");
  assert.equal(x.session.snapshotEvents().filter((e) => e.type === "tool/result").length, 5);
  x.end();
  x.capture();
  const beforeCut = x.session.seq;
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  const cuts = x.session.snapshotEvents().slice(beforeCut).filter((e) => e.type === "compaction/prune");
  assert.ok(cuts.length > 0, "Layer 2 must commit a real prune");
  assert.ok(x.session.snapshotEvents().slice(beforeCut).some((e) => e.data.source?.kind === "spine-checkpoint"));
  const afterCutTokens = x.meter.measure(x.session).totalTokens;
  assert.ok(afterCutTokens < firstTokens);
  intact(x.session);

  const followUp = message("user", {}, "Continue with the second phase.");
  const delta = message("agent-instructions", {
    form: "instructions", baseline: false,
    changes: [{ action: "set", scope: ".", path: "AGENTS.md", digest: "v2" }],
  }, "Incremental workspace rule: preserve the first phase evidence.");
  const update = message("skill-catalog", {
    form: "catalog", update: true, entries: [{ name: "verify", description: "Verify the second phase" }],
  }, "Updated skill catalog.");
  const followUpBatch = enter(followUp, delta, update);
  const next = await preStep(x, followUpBatch, { turn: 2, step: 1, messages: [followUp] });
  assert.equal(next, followUpBatch, "later-turn deltas and catalog updates must not reorder");
  assert.deepEqual(next.messages, [followUp, delta, update]);
  x.begin(next.messages);
  const followUpNodes = x.session.surface.nodes.slice(-3);
  assert.deepEqual(followUpNodes.map((seq) => x.session.eventAt(seq).data), next.messages);
  for (let n = 0; n < 5; n++) {
    x.round("prefix-second-" + n, ("INFO second phase verified evidence " + n + "\n").repeat(1800));
  }
  assert.deepEqual(x.session.snapshotEvents().filter((e) => e.type === "turn/start").map((e) => e.data.turn), [1, 2]);
  assert.equal(x.session.snapshotEvents().filter((e) => e.type === "tool/result" && e.data.turn === 2).length, 5);
  const notice = x.notice({ contextWindow: 32000 });
  const noticeText = notice.messages.at(-1)?.content?.[0]?.text;
  assert.match(noticeText, /<live_compact_notice>/);
  const range = noticeText.match(/(r\d+)(?:\.\.(r\d+))? \(\d+ tokens, work:/);
  assert.ok(range, "Layer 3 must advertise a completed work range");
  const outer = outerCall(x);
  const beforeFold = x.session.seq;
  const { folded } = await x.context({
    action: "fold",
    changes: [{ start_id: range[1], end_id: range[2] ?? range[1],
      text: "Completed service checks; preserve the verified evidence and continue the second phase." }],
  }, outer.exec);
  outer.finish();
  x.end();
  assert.equal(folded.length, 1);
  assert.equal(x.engine.stateFor(x.agent).stageFoldCount, 1);
  const foldEvents = x.session.snapshotEvents().slice(beforeFold);
  const fold = foldEvents.find((e) => e.data.source?.kind === "spine-fold");
  assert.ok(fold, "Layer 3 must commit a real fold checkpoint");
  assert.equal(folded[0], "fold:" + fold.data.source.foldId);
  assert.equal(x.session.eventAt(fold.seq - 1).type, "compaction/prune");
  assert.equal(fold.surfaceOp.op, "replace");
  assert.ok(x.session.surface.nodes.includes(fold.seq));
  intact(x.session);
  assert.deepEqual(x.session.surface.nodes.filter((seq) => followUpNodes.includes(seq)), followUpNodes);
  assert.deepEqual(followUpNodes.map((seq) => x.session.eventAt(seq).data), next.messages);

  const events = [...x.session.snapshotEvents()];
  const surface = [...x.session.surface.nodes];
  const messages = surface.map((seq) => x.session.deriveEventMessage(x.session.eventAt(seq)));
  const log = await persist(x, events, 13);
  assert.match(log.file, /session\.v4\.jsonl\.zstd$/);
  const bytes = readFileSync(log.file);
  assert.equal(bytes.readUInt32LE(0), 0xfd2fb528, "persistence must produce real Zstandard frames");
  // JsonlSessionPersistence.open() accepts cancellation only. validateV4 reads
  // this exact file with catalog { recovery: "strict", validation: "current" }.
  const strict = await validateV4(bytes);
  assert.deepEqual(strict.events, events, "strict/current restore must retain every event");
  for (const access of ["read", "write"]) {
    const handle = await log.backend().open(x.session.id, access);
    try {
      const read = await handle.read();
      assert.deepEqual(read.events, events, "a fresh backend must reopen the exact persisted log");
      const restored = Session.fromData(new ArraySessionData({
        header: handle.header, events: [...read.events], inheritedEventCount: handle.inheritedEventCount,
      }, x.ctx.sessionData), { mode: "restore" });
      assert.deepEqual([...restored.surface.nodes], surface);
      assert.deepEqual(surface.map((seq) => restored.deriveEventMessage(restored.eventAt(seq))), messages);
      intact(restored);
      assert.deepEqual(restored.surface.nodes.filter((seq) => followUpNodes.includes(seq)), followUpNodes);
    } finally {
      await handle.close();
    }
  }
  t.diagnostic(JSON.stringify({ firstTokens, afterCutTokens, localCuts: cuts.length, stageFolds: folded.length,
    events: events.length, surfaceNodes: surface.length, strictValidations: 1, backendReopens: 2 }));
});
