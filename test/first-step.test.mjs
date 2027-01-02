import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createAssistantMessage, createSystemMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { buildSessionHeader } from "@deepseek-ai/dsh-session";
import { Session } from "@deepseek-ai/dsh-session-store";
import { ArraySessionData } from "@deepseek-ai/dsh-session-data";
import Loader, { EntryTree, Group } from "@deepseek-ai/cordis-plugin-loader";
import { STOCK_ENGINE } from "../adapter.js";
import { installPresetGate } from "../gate.js";
import { hybridSettings, engineConfig } from "../settings.js";
import { controlStatus } from "../penro-controls.js";
import { PenroSessionController } from "../penro-fold.js";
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

const ptc = () => message("ptc-mode", {}, "<system-reminder>Use PTC tools.</system-reminder>");

test("#301 first step preserves ptc and hybrid reminders in host order, including relay tasks", async t => {
  const x = await setup(t, { firstStepPrefix: true });
  const a = ptc(), b = ptc();
  for (const input of [
    enter(task, rules, runtime, skills, a, time),
    enter(task, a, rules, runtime, skills, b),
    enter(task, a, rules, runtime, skills, b, time),
    enter(task, rules, skills, a),
    enter(relay, a, skills, rules),
    enter(task, rules, a, runtime, b, skills, ptc(), time, ptc()),
  ]) {
    const result = await preStep(x, input, { messages: [input.messages[0]] });
    const expected = [rules, skills, ...input.messages.filter(m => m !== rules && m !== skills)];
    assert.equal(result.messages.length, expected.length);
    expected.forEach((m, i) => assert.equal(result.messages[i], m));
  }
});

test("#301 first step rejects malformed, duplicate, excessive or unknown injections", async t => {
  const x = await setup(t, { firstStepPrefix: true });
  const a = ptc();
  for (const extra of [
    [message("ptc-mode")],
    [message("ptc-mode", {}, "<system-reminder>  </system-reminder>")],
    [message("ptc-mode", {}, a.content[0].text.repeat(2))],
    [{ ...a, source: { kind: "ptc-mode", extra: true } }],
    [{ ...a, content: [...a.content, ...a.content] }],
    [{ ...a, content: [{ ...a.content[0], extra: true }] }],
    [a, { ...ptc(), id: a.id }],
    [a, ptc(), ptc(), ptc(), ptc()],
    [a, message("unknown")],
  ]) {
    const input = enter(task, rules, skills, ...extra);
    assert.equal(await preStep(x, input), input);
  }
});

for (const early of [true, false])
test("#252 firstStepPrefix reaches the next isolated session with " + (early ? "early" : "late") + " takeover", async t => {
  const { ctx, agent, signal } = await setup(t);
  await ctx.plugin(Loader).await();
  ctx.loader.builtins.group = { apply: Group, inject: ["loader"] };
  ctx.loader.internal = { import: name => name === "dsh-live-compact" ? import("../shell.js") : import(name) };
  const tree = new EntryTree(ctx);
  t.after(() => tree.root.stop());
  const mount = async firstStepPrefix => {
    const gate = ctx.plugin(owner => installPresetGate(owner, { firstStepPrefix, retainTokens: 4096 }));
    await gate.await();
    await new Promise(resolve => setImmediate(resolve));
    await tree.await();
    return gate;
  };
  let first;
  if (early) first = await mount(false);
  await tree.root.update([{ id: "preset", name: "cordis:group", group: true, isolate: { compaction: true },
    config: [{ id: "basic", name: STOCK_ENGINE, config: { retainTokens: 8192 } }] }]);
  await tree.await();
  const group = tree.store.preset.subgroup;
  if (!early) first = await mount(false);
  const key = group.ctx[Symbol.for("cordis.isolate")].compaction;
  const engine = group.ctx.reflect.store[key].value;
  assert.equal(group.data[0].name, "dsh-live-compact");
  const run = id => {
    const session = Session.fromData(new ArraySessionData({
      header: buildSessionHeader(id), events: [], inheritedEventCount: 0,
    }, ctx.sessionData), { mode: "create" });
    const current = { ...agent, ctx: group.ctx, session };
    engine.stateFor(current, { created: true });
    return preStep({ ctx, agent: current, signal }, batch);
  };
  assert.equal(await run("preset-before"), batch);
  await first.dispose();
  await mount(true);
  assert.equal(group.ctx.reflect.store[key].value, engine);
  assert.equal(group.data[0].config.retainTokens, 8192);
  assert.equal(group.data[0].config.firstStepPrefix, true);
  assert.deepEqual((await run("preset-after")).messages, [rules, skills, task, runtime, time]);
});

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

test("first step: check the live controls again after pre-step listeners finish", async t => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false });
  const state = x.engine.stateFor(x.agent);
  state.frozen = true;
  assert.equal(await preStep(x, batch), batch);
  state.frozen = false;
  for (const [object, key, value] of [
    [state, "frozen", true], [state, "enabled", false], [x.engine.liveConfig, "firstStepPrefix", false],
  ]) {
    const original = object[key];
    assert.equal(await preStep(x, async () => {
      await Promise.resolve();
      object[key] = value;
      return batch;
    }), batch);
    object[key] = original;
    assert.deepEqual((await preStep(x, batch)).messages, [rules, skills, task, runtime, time]);
  }
});

function status(x, dock = true) {
  const controller = x.controller() ?? new PenroSessionController(x.engine, x.engine.stateFor(x.agent)).configure(x.agent);
  return controlStatus(x.engine, x.agent, controller, { dock });
}

// setup() uses a detached Session. Publish its committed events as the host would.
function publish(x, type, data, options) {
  x.ctx.emit("session/event", x.session, x.append(type, data, options));
}

async function request(x, turn, step, input, blocks, usage) {
  const at = { turn, step }, append = { surfaceOp: "append" };
  if (step === 1) publish(x, "turn/start", { turn });
  const decision = await preStep(x, enter(input, ...blocks), { ...at, messages: [input] });
  publish(x, "step/start", at);
  if (turn === 1 && step === 1)
    publish(x, "system/message", { ...at, message: createSystemMessage("Test system prompt") }, append);
  for (const item of decision.messages) publish(x, "user/message", item, append);
  if (!x.session.requestHeader())
    publish(x, "request/header", { header: { config: x.agent.options }, reason: "initial" });
  x.notice({ messages: x.session.deriveMessages(), signal: x.signal });
  publish(x, "assistant/message", {
    ...at, stream: [], usage,
    message: createAssistantMessage({ source: x.agent.options, content: [{ type: "text", text: "ok" }] }),
  }, append);
  publish(x, "step/end", at);
  return decision.messages;
}

test("first step: do not transfer an admitted batch to a reopened session with the same id", async t => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false });
  const original = x.agent.session;
  const reopened = {
    id: original.id, header: original.header, inheritedEventCount: 0,
    surface: { nodes: [] }, requestHeader: () => undefined,
  };
  try {
    assert.equal(await preStep(x, async () => {
      await Promise.resolve();
      x.agent.session = reopened;
      return batch;
    }), batch);
  } finally {
    x.agent.session = original;
  }
  assert.deepEqual((await preStep(x, batch)).messages, [rules, skills, task, runtime, time]);
});

test("first step: a new agent can take over the same session while the previous callback is pending", async t => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false });
  const successor = { ...x.agent };
  const result = await preStep(x, async () => {
    await Promise.resolve();
    x.engine.stateFor(successor, { created: true });
    return batch;
  });
  assert.equal(result, batch);
  // Looking up the outgoing agent must not bind it back to the session.
  const next = await preStep(x, batch, { agent: successor });
  assert.deepEqual(next.messages, [rules, skills, task, runtime, time]);
});

test("first step: restoring under a disabled preset preserves actual zero reads in the dock only", async t => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false, stageFold: false });
  await request(x, 1, 1, task, [rules, runtime, skills, time], { inputTokens: 12157, cacheReadTokens: 0 });
  await request(x, 1, 2, message("user"), [], { inputTokens: 423, cacheReadTokens: 61706 });
  const reopened = await setup(t, { firstStepPrefix: false, localCut: false, stageFold: false }, {
    header: x.session.header, events: [...x.session.snapshotEvents()], inheritedEventCount: 0,
  });
  const dock = await status(reopened);
  assert.equal(dock.firstStepPrefixEnabled, false);
  assert.deepEqual(dock.firstStepPrefix, { state: "observed", instructions: true, skills: true,
    cacheReadTokens: 0, measuredPromptTokens: 12157 });
  assert.deepEqual([dock.cacheReadTokens, dock.measuredPromptTokens], [61706, 74286]);
  const slash = await status(reopened, false);
  assert.equal("firstStepPrefix" in slash || "firstStepPrefixEnabled" in slash, false);
});

test("first step: dock keeps the first request separate from later usage, including after restore", async t => {
  const config = { firstStepPrefix: true, localCut: false, stageFold: false };
  const x = await setup(t, config);
  const admitted = await request(x, 1, 1, task, [rules, runtime, skills, time],
    { inputTokens: 60, cacheReadTokens: 120, cacheWriteTokens: 20, outputTokens: 7 });
  assert.deepEqual(admitted, [rules, skills, task, runtime, time]);
  const first = (await status(x)).firstStepPrefix;
  assert.deepEqual(first, { state: "observed", instructions: true, skills: true,
    cacheReadTokens: 120, measuredPromptTokens: 200 });
  assert.equal("firstStepPrefix" in await status(x, false), false);
  await request(x, 1, 2, message("user"), [], { inputTokens: 100, cacheReadTokens: 0, outputTokens: 8 });
  publish(x, "turn/end", { turn: 1, reason: { kind: "completed" } });
  await request(x, 2, 1, message("user"), [], { inputTokens: 50, cacheReadTokens: 350, outputTokens: 9 });
  publish(x, "turn/end", { turn: 2, reason: { kind: "completed" } });
  const later = await status(x);
  assert.equal(later.measuredPromptTokens, 700);
  assert.deepEqual(later.firstStepPrefix, first);
  const reopened = await setup(t, config, {
    header: x.session.header, events: [...x.session.snapshotEvents()], inheritedEventCount: 0,
  });
  assert.deepEqual((await status(reopened)).firstStepPrefix, first);
});

test("first step: independent relay can have an observed prefix without reported cache reads", async t => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false });
  assert.deepEqual(await request(x, 1, 1, relay, [skills], { inputTokens: 90, outputTokens: 4 }), [skills, relay]);
  const first = (await status(x)).firstStepPrefix;
  assert.deepEqual(first, { state: "observed", instructions: false, skills: true,
    cacheReadTokens: null, measuredPromptTokens: null });
});

test("first step: the switch alone does not credit an unmodified request with cache hits", async t => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false });
  const invocation = message("skill-invocation");
  const admitted = await request(x, 1, 1, task, [rules, invocation],
    { inputTokens: 20, cacheReadTokens: 80, outputTokens: 3 });
  assert.deepEqual(admitted, [task, rules, invocation]);
  const dock = await status(x);
  assert.equal(dock.cacheReadTokens, 80);
  x.engine.liveConfig = { firstStepPrefix: false };
  assert.equal("firstStepPrefix" in await status(x), false);
  assert.equal(dock.firstStepPrefix?.state, "absent");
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
