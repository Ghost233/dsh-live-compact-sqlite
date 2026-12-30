import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selectNewestChunk } from "../index.js";
import { indexToolCalls } from "../plan.js";
import { appendDecision, defaultShadowAccessRunner, resetShadowAccessState } from "../shadow.js";
import { Session } from "@deepseek-ai/dsh-session";
import { fixture, runtime } from "./helpers/runtime.mjs";

function setup(t, { enabled = null, config = {}, tokens = 52000, kind = "cloud", longReads = false, cwd, targets } = {}) {
  const prev = process.env.SPINE_MID_TURN;
  if (enabled === null) delete process.env.SPINE_MID_TURN;
  else process.env.SPINE_MID_TURN = enabled;
  t.after(() => {
    if (prev === undefined) delete process.env.SPINE_MID_TURN;
    else process.env.SPINE_MID_TURN = prev;
  });
  const h = runtime(t, { modelTransport: async function* () {
    yield { type: "text-delta", index: 0, text: "Summary from the host" };
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const session = cwd ? Session.create("file-label", [], { ...Session.create("file-label").header, cwd }) : undefined;
  const f = h.use(fixture({ session, totalTokens: tokens - 8 * 3600 - 240 }));
  const { engine, ctx } = h.engine({ auto: true, ...config }, kind);
  const agent = { ...f.agent(), status: "running", options: {}, runMaintenance() { assert.fail("idle-only API"); } };
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 } });
  const add = (type, data) => f.add(type, data, 0, {});
  add("turn/start", { turn: 2 });
  f.user("Investigate the ledger, keep the last tool results intact.");
  add("request/header", { header: { config: { provider: "test", model: "no-network", maxTokens: 16384 } }, reason: "initial" });
  for (let step = 1; step <= 8; step++) {
    add("step/start", { turn: 2, step });
    f.round("tool-" + step, { turn: 2, tokens: 3600, filePath: targets?.[step - 1], name: longReads || step === 8 ? "read" : "shell" });
    add("step/end", { turn: 2, step });
  }
  h.capture(engine, f);
  const controller = new AbortController();
  const run = (overrides = {}, decision = { kind: "enter", messages: [] }) =>
    ctx.waterfall("agent/pre-step", { agent, signal: controller.signal, step: 9, turn: 2, messages: [], ...overrides }, async () => decision);
  return { h, f, engine, ctx, agent, controller, run, add };
}

test("default pre-step makes exactly one cut before the next request and keeps fresh tools", async t => {
  const { h, f, engine, run, agent, controller } = setup(t);
  const recent = f.rounds.slice(-3).flat();
  const state = engine.stateFor(agent);
  assert.ok(f.measure().totalTokens >= 48000);
  assert.equal((await run()).kind, "enter");
  assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  assert.ok(recent.every(seq => f.session.surface.nodes.includes(seq)));
  assert.equal(h.modelCalls, 0);
  assert.equal(state.lastStoppingTurnStartSeq, -1);
  assert.equal(state.lastMaintenanceTurnEndSeq, -1);
  assert.equal(state.warming, false);
  assert.equal(state.turnBase, null);
  assert.equal(engine.pendingCuts.size, 0);
  await run();
  assert.equal(f.summaries().length, 1);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const decision = rows.find(r => r.phase === "cut" && r.result === "committed");
  assert.equal(decision?.trigger, "mid-turn");
  const cut = JSON.parse(readFileSync(join(h.root, "spine-cuts.jsonl"), "utf8"));
  assert.equal(cut.trigger, "mid-turn");
  assert.ok(Number.isSafeInteger(cut.stepEndSeq));
  assert.equal(cut.stepEndSeq, decision.stepEndSeq);
  assert.equal(cut.saved, decision.saved);
  await engine.runTurnStoppingMaintenance(agent, controller.signal, 2);
  assert.ok(state.lastStoppingTurnStartSeq >= 0);
});

test("SPINE_MID_TURN=0 leaves small cuts to turn end", async t => {
  const { h, f, run, engine, agent, controller } = setup(t, { enabled: "0" });
  await run();
  assert.equal(f.summaries().length, 0);
  await engine.runTurnStoppingMaintenance(agent, controller.signal, 2);
  assert.ok(f.summaries().length > 0);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const committed = rows.filter(row => row.phase === "cut" && row.result === "committed");
  assert.equal(committed.length, f.summaries().length);
  for (const row of committed) {
    assert.equal(row.trigger, "turn-end");
    assert.equal(Object.hasOwn(row, "stepEndSeq"), false);
  }
});


test("consecutive long reads count toward the protected tail during a turn", async t => {
  const { f, run, h } = setup(t, { enabled: "1", longReads: true, config: { keepRounds: 4 } });
  // Keep the four protected reads, with enough older content to pay for the suffix.
  f.prices.set(f.rounds.at(-8)[1], 4600);
  const recent = f.rounds.slice(-4).flat();
  await run();
  assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  assert.ok(recent.every(seq => f.session.surface.nodes.includes(seq)));
  assert.ok(f.summaries()[0].data.shadowedRange.end < recent[0]);
});

test("pre-step skips stale, queued, rejected, aborted and non-running proposals", async t => {
  const { f, run, agent, engine } = setup(t);
  const reject = { kind: "reject" };
  assert.equal(await run({}, reject), reject);
  await run({ messages: [{ role: "user" }] });
  await run({ step: 8 });
  await run({ turn: 3 });
  await run({ signal: AbortSignal.abort() });
  agent.status = "idle";
  await run();
  agent.status = "running";
  engine.standDown = () => true;
  await run();
  assert.equal(f.summaries().length, 0);
  assert.equal(engine.stateFor(agent).lastMidStepSeq, undefined);
});

test("pre-step respects urgency, the configured start and stop lines, and the hard cap", async t => {
  const { f, run, engine } = setup(t);
  const system = f.session.surface.nodes[0];
  f.prices.set(system, f.prices.get(system) + 47999 - f.measure().totalTokens);
  await run();
  f.prices.set(system, f.prices.get(system) + 1);
  engine.liveConfig = { minTokens: 48001 };
  await run();
  engine.liveConfig = { keepRoundTokens: 48000 };
  await run();
  engine.liveConfig = {};
  f.prices.set(system, f.prices.get(system) + 602000);
  await run();
  assert.equal(f.summaries().length, 0);
  f.prices.set(system, f.prices.get(system) - 602000);
  await run();
  assert.equal(f.summaries().length, 1);
});

test("an official pressure failure cannot authorize a local fallback", async t => {
  const { ctx, f, run, h } = setup(t);
  ctx.llm.resolveModelInfo = async () => { throw new Error("provider unavailable"); };
  assert.equal((await run()).kind, "enter");
  assert.equal(f.summaries().length, 0);
  assert.ok(h.warnings.some(line => line.includes("provider unavailable")));
});

test("an official pressure compaction owns this request", async t => {
  const { ctx, f, run, h } = setup(t, { config: { headroomTokens: 1000, retainTokens: 8192, thresholdRatio: 0.6 } });
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 80000 } });
  await run();
  assert.equal(h.modelCalls, 1, h.warnings.join("\n"));
  assert.equal(f.summaries().length, 1);
  assert.ok(!f.session.snapshotEvents().some(e => e.data?.source?.kind === "spine-checkpoint"));
});

test("a failed backup leaves all messages in place and does not poison turn end", async t => {
  const { engine, agent, controller, f, run } = setup(t);
  const original = engine.summarize;
  const before = [...f.session.surface.nodes];
  let attempted = 0;
  engine.summarize = async () => { attempted++; throw new Error("backup failed"); };
  await run();
  await run();
  assert.equal(attempted, 1);
  assert.deepEqual(f.session.surface.nodes, before);
  assert.equal(f.summaries().length, 0);
  engine.summarize = original;
  await engine.runTurnStoppingMaintenance(agent, controller.signal, 2);
  assert.ok(f.summaries().length >= 1);
});

for (const reason of ["new input", "abort", "stand down"]) {
  test("a pending local checkpoint is discarded on " + reason, async t => {
    const { h, engine, f, controller, agent, run } = setup(t);
    const original = engine.summarize.bind(engine);
    let called = false;
    engine.summarize = async (...args) => {
      const result = await original(...args);
      called = true;
      if (reason === "new input") f.user("Stop and keep this turn.");
      if (reason === "abort") controller.abort();
      if (reason === "stand down") engine.standDown = () => true;
      return result;
    };
    const before = [...f.session.surface.nodes];
    await run();
    await Promise.allSettled([...engine.pendingCuts]);
    assert.ok(called);
    if (reason === "new input") {
      assert.deepEqual(decisions(h).filter(r => r.phase === "cut-skip").map(r => r.reason), ["seq-advanced"]);
    }
    assert.equal(f.summaries().length, 0);
    assert.deepEqual(f.session.surface.nodes.slice(0, before.length), before);
    assert.equal(engine.stateFor(agent).warming, false);
  });
}

test("no cut with an unanswered parallel tool or after the next step starts", async t => {
  const { f, run, add } = setup(t);
  const { createAssistantMessage, createToolResultMessage } = await import("@deepseek-ai/dsh-llm");
  add("step/start", { turn: 2, step: 9 });
  f.add("assistant/message", { turn: 2, step: 9, message: createAssistantMessage({
    content: ["pending", "answered"].map(id => ({ type: "tool-call", id, name: "read", arguments: "{}" })),
    source: { provider: "test", model: "no-network" },
  }) });
  f.add("tool/result", { turn: 2, step: 9, message: createToolResultMessage({
    callId: "answered", content: [{ type: "text", text: "Partial" }], isError: false,
  }) });
  add("step/end", { turn: 2, step: 9 });
  await run({ step: 10 });
  assert.equal(f.summaries().length, 0);
  add("step/start", { turn: 2, step: 10 });
  await run({ step: 10 });
  assert.equal(f.summaries().length, 0);
});

test("a mid-turn timeout cannot mutate the request after the driver continues", async t => {
  const { engine, f, agent, run } = setup(t);
  const pending = Promise.withResolvers();
  engine.prestepWaitTimeoutMs = 80;
  engine.flushPendingCaptures = () => pending.promise;
  const keepAlive = setTimeout(() => pending.resolve(), 2000);
  try {
    await run();
    assert.equal(engine.stateFor(agent).maintenanceAbort?.signal.aborted, true);
    f.add("step/start", { turn: 2, step: 9 }, 0, {});
  } finally {
    clearTimeout(keepAlive);
    pending.resolve();
    await Promise.allSettled([...engine.pendingCuts]);
  }
  assert.equal(engine.stateFor(agent).warming, false);
  assert.equal(f.summaries().length, 0);
});

test("transient mid-turn raw failure leaves the idle retry budget and deduplication untouched", async t => {
  const { engine, agent, f, run } = setup(t);
  const state = engine.stateFor(agent);
  state.rawCutRetryAttempts = 2;
  let attempts = 0;
  engine.commitSelectedSpan = async () => {
    attempts++;
    throw Object.assign(new Error("spine: raw backup missing before cut: tool-1"), { retryable: true });
  };
  await run();
  assert.equal(attempts, 1);
  assert.equal(state.rawCutRetryAttempts, 2);
  assert.equal(state.lastMaintenanceTurnEndSeq, -1);
  assert.equal(f.summaries().length, 0);
});

function moreSteps(env, start, count, tokens, turn = 2) {
  for (let step = start; step < start + count; step++) {
    env.add("step/start", { turn, step });
    env.f.round("more-" + turn + "-" + step, { turn, tokens, name: "read" });
    env.add("step/end", { turn, step });
  }
  for (const event of env.f.session.snapshotEvents().slice(-count * 4)) {
    env.engine.noteEvent(env.f.session, event);
    if (event.type === "tool/result") env.engine.captureOne(env.f.session, event);
  }
  return env.run({ turn, step: start + count });
}

function setTotal(f, tokens) {
  const system = f.session.surface.nodes[0];
  f.prices.set(system, f.prices.get(system) + tokens - f.measure().totalTokens);
}

test("a short cached prefix defers a profitable mid-turn cut before backup", async t => {
  const { f, engine, agent, run, h, controller } = setup(t);
  for (const [, result] of f.rounds.slice(-8, -3)) f.prices.set(result, 5400);
  setTotal(f, 52000);
  const original = engine.summarize.bind(engine);
  let backups = 0;
  engine.summarize = (...args) => { backups++; return original(...args); };
  await run();
  assert.equal(backups, 0);
  assert.deepEqual(engine.stateFor(agent).midTurnBudget.charges, []);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(rows.some(r => r.trigger === "mid-turn" && r.reason === "cache-prefix"));
  await engine.runTurnStoppingMaintenance(agent, controller.signal, 2);
  assert.ok(f.summaries().length > 0);
});

test("a large suffix waits for pressure without reducing the protected tool tail", async t => {
  const env = setup(t);
  const { f, engine, agent, h, run } = env;
  const recent = f.rounds.slice(-3);
  for (const [, result] of recent) f.prices.set(result, 5500);
  setTotal(f, 54000);
  await run();
  assert.equal(f.summaries().length, 0);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(rows.some(r => r.reason === "cache-prefix"));
  assert.deepEqual(engine.stateFor(agent).midTurnBudget.charges, []);
  assert.ok(recent.flat().every(seq => f.session.surface.nodes.includes(seq)));
  await moreSteps(env, 9, 4, 3600);
  assert.equal(f.summaries().length, 1);
  assert.ok(f.rounds.slice(-3).flat().every(seq => f.session.surface.nodes.includes(seq)));
});

test("the actual framed card must still meet the cache prefix guard", async t => {
  const { f, engine, ctx, agent, run, h } = setup(t);
  for (const [, result] of f.rounds.slice(-3)) f.prices.set(result, 5000);
  setTotal(f, 56500);
  const summarize = engine.summarize.bind(engine);
  let built = false;
  engine.summarize = async (...args) => {
    const summary = await summarize(...args);
    built = true;
    ctx.tokenMeter.estimateMessage = () => 800;
    return summary;
  };
  const seq = f.session.seq;
  await run();
  assert.ok(built);
  assert.equal(f.session.seq, seq);
  assert.deepEqual(engine.stateFor(agent).midTurnBudget.charges, []);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(rows.some(r => r.reason === "cache-prefix"));
});

test("a warm turn waits for a larger second gain and resumes once it accumulates", async t => {
  const env = setup(t);
  const { engine, f, agent, run, h } = env;
  await run();
  await moreSteps(env, 9, 4, 3600);
  assert.equal(f.summaries().length, 1);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(rows.some(r => r.trigger === "mid-turn" && r.reason === "repeat-gain"));
  const budget = engine.stateFor(agent).midTurnBudget;
  assert.equal(budget.charges.length, 1);
  await moreSteps(env, 13, 4, 3600);
  assert.equal(f.summaries().length, 2);
  assert.deepEqual(budget.charges.map(c => c.step), [9, 17]);
});

test("mid-turn rejects small gains before backup and leaves turn-end drain available", async t => {
  const env = setup(t);
  const { f, engine, run, agent, controller } = env;
  for (const [, result] of f.rounds.slice(-8)) f.prices.set(result, 1200);
  setTotal(f, 52000);
  const original = engine.summarize.bind(engine);
  let backups = 0;
  engine.summarize = (...args) => { backups++; return original(...args); };
  await run();
  assert.equal(backups, 0);
  assert.equal(f.summaries().length, 0);
  await engine.runTurnStoppingMaintenance(agent, controller.signal, 2);
  assert.ok(f.summaries().length > 0);
});

test("mid-turn refuses an expensive protected tail and does not retry every step", async t => {
  const env = setup(t);
  const { f, engine, run } = env;
  for (const [, result] of f.rounds.slice(-3)) f.prices.set(result, 11000);
  const original = engine.runDriverMaintenance.bind(engine);
  let attempts = 0;
  engine.runDriverMaintenance = (...args) => { attempts++; return original(...args); };
  await run();
  assert.equal(f.summaries().length, 0);
  for (let i = 9; i < 12; i++) await moreSteps(env, i, 1, 2000);
  assert.equal(attempts, 1);
  await moreSteps(env, 12, 1, 2000);
  assert.equal(attempts, 2);
});

test("a successful mid-turn cut requires both step spacing and fresh growth", async t => {
  const env = setup(t, { tokens: 100000 });
  const { engine, run, f } = env;
  const original = engine.runDriverMaintenance.bind(engine);
  let attempts = 0;
  engine.runDriverMaintenance = (...args) => { attempts++; return original(...args); };
  await run();
  assert.equal(f.summaries().length, 1);
  const after = f.measure().totalTokens;
  await moreSteps(env, 9, 3, 3200);
  assert.equal(attempts, 1);
  setTotal(f, after + 7999 - 3220);
  await moreSteps(env, 12, 1, 3200);
  assert.equal(attempts, 1);
  await moreSteps(env, 13, 1, 3200);
  assert.equal(attempts, 2);
  assert.equal(f.summaries().length, 2);
});

test("a long tool turn stays bounded and a new turn receives its own budget", async t => {
  const env = setup(t, { tokens: 90000 });
  env.agent.options.contextWindow = 1000000;
  env.engine.prestepWaitTimeoutMs = 15000;
  const { f, run, h } = env;
  await run();
  // The first attempt was at step 9. No seventh cut is possible before 57.
  for (let step = 9; step <= 55; step++) await moreSteps(env, step, 1, 3600);
  const cuts = () => readFileSync(join(h.root, "spine-cuts.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(f.summaries().length, 6);
  assert.ok(cuts().reduce((n, c) => n + c.rewriteCharged, 0) <= 96000);
  assert.ok(cuts().every(c => c.saved >= 8000 && c.saved >= c.rewriteCharged));
  await moreSteps(env, 56, 1, 3600);
  assert.equal(f.summaries().length, 7);
  const charges = env.engine.stateFor(env.agent).midTurnBudget.charges;
  assert.equal(charges.length, 6);
  assert.equal(charges[0].step, 13);
  assert.equal(charges.at(-1).step, 57);
  env.add("turn/end", { turn: 2 });
  env.add("turn/start", { turn: 3 });
  f.user("Continue the ledger.");
  await moreSteps(env, 1, 8, 3600, 3);
  assert.equal(f.summaries().length, 8);
  assert.equal(env.engine.stateFor(env.agent).midTurnBudget.charges.length, 1);
  assert.equal(h.modelCalls, 0);
});

test("mid-turn rewrite budget limits repeated high-volume tool steps before the cut cap", async t => {
  const env = setup(t, { tokens: 90000 });
  env.agent.options.contextWindow = 1000000;
  const { f, run, h } = env;
  await run();
  for (let step = 9; step <= 36; step += 4) await moreSteps(env, step, 4, 6800);
  const cuts = readFileSync(join(h.root, "spine-cuts.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(cuts.length >= 3 && cuts.length < 6, JSON.stringify(cuts.map(c => [c.saved, c.rewriteCharged])));
  assert.ok(cuts.reduce((n, c) => n + c.rewriteCharged, 0) <= 96000);
  const decisions = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(decisions.some(d => d.trigger === "mid-turn" && d.reason === "rewrite-budget"));
});

test("four equally large protected reads cost more to rewrite than four older reads save", async t => {
  const { f, run, h } = setup(t, { enabled: "1", longReads: true, config: { keepRounds: 4 } });
  const before = [...f.session.surface.nodes];
  await run();
  assert.deepEqual(f.session.surface.nodes, before);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(rows.some(d => d.reason === "rewrite-cost"));
});

test("a final card cost veto skips cleanly without spending the turn budget", async t => {
  const { engine, agent, ctx, f, run, h } = setup(t);
  const before = f.session.seq;
  const summarize = engine.summarize.bind(engine);
  let built = false;
  engine.summarize = async (...args) => {
    const summary = await summarize(...args);
    built = true;
    ctx.tokenMeter.estimateMessage = () => 13000;
    return summary;
  };
  await run();
  assert.ok(built);
  assert.equal(f.session.seq, before);
  const budget = engine.stateFor(agent).midTurnBudget;
  assert.deepEqual(budget.charges, []);
  const rows = readFileSync(join(h.root, "spine-maintenance.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.at(-1).result, "completed");
});

test("an invalid final mid-turn estimate does not reserve budget or emit a cut", async t => {
  const { engine, agent, ctx, f, run, h } = setup(t);
  const before = f.session.seq;
  const summarize = engine.summarize.bind(engine);
  engine.summarize = async (...args) => {
    const summary = await summarize(...args);
    ctx.tokenMeter.estimateMessage = () => NaN;
    return summary;
  };
  await run();
  assert.equal(f.session.seq, before);
  assert.deepEqual(engine.stateFor(agent).midTurnBudget.charges, []);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(rows.some(row => row.trigger === "mid-turn" && row.reason === "invalid-estimate"));
  assert.equal(rows.some(row => row.result === "committed"), false);
});

test("a flush failure after surface replacement still charges the rewrite", async t => {
  const { engine, agent, ctx, f, run, h } = setup(t);
  ctx.sessions.flush = async () => { throw new Error("unexpected loss of persistence"); };
  await run();
  assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  const budget = engine.stateFor(agent).midTurnBudget;
  assert.deepEqual(budget.charges, [{ step: 9, rewrite: 11060 }]);
  assert.equal(budget.after, f.measure().totalTokens);
});

test("mid-turn evidence links each file operation to its own result without repeating commands", async () => {
  const { buildCard } = await import("../plan.js");
  const spans = ["write", "edit", "read", "bash"].map((name, i) => ({
    role: "tool", seq: 12 + i, callSeq: 11, toolCallId: "file-" + i, turn: 3,
    name, command: name === "bash" ? "npm run build" : name, isError: i === 1,
    filePath: ["src/a.ts", "src/b.ts", "src/组件.tsx", "ignored.txt"][i],
    text: i === 1 ? "Error: incomplete edit" : "done",
  }));
  const normal = buildCard("", "", spans);
  const mid = buildCard("", "", spans, { midTurn: true });
  assert.equal(mid.ok, true);
  assert.deepEqual(mid.missing, normal.missing);
  assert.deepEqual(mid.hardFacts, normal.hardFacts);
  assert.deepEqual(mid.rawPaths, normal.rawPaths);
  assert.doesNotMatch(normal.text, /src\/a\.ts/);
  const evidence = mid.text.split("工具证据:\n")[1].split("\n后台任务:")[0];
  for (const [i, span] of spans.entries()) {
    const line = evidence.split("\n").find(s => s.endsWith("[file-" + i + "]"));
    assert.ok(line?.includes("seq 11 -> result " + span.seq), line);
    if (i !== 3) assert.ok(line.includes(span.filePath), line);
    assert.ok(line.includes(i === 1 ? "失败" : "完成"));
    assert.equal(mid.text.split("seq 11 -> result " + span.seq).length, 2);
  }
  assert.match(mid.text, /Error: incomplete edit/);
  assert.match(evidence, /bash `npm run build`/);
  assert.match(evidence, /edit` 失败/);
  assert.doesNotMatch(mid.text, /ignored\.txt/);
  assert.equal(mid.text.split("npm run build").length, normal.text.split("npm run build").length - 1);
});

test("mid-turn file labels are bounded, relative and never promote an unknown call", async () => {
  const { buildCard } = await import("../plan.js");
  const tool = { role: "tool", name: "edit", command: "edit", callSeq: 3, seq: 4, turn: 2, text: "OK", toolCallId: "edit-1" };
  const card = fields => buildCard("", "", [{ ...tool, ...fields }], { midTurn: true }).text;
  for (const filePath of ["/private/a.txt", "../a.ts", "x/../a.js", "x//a.ts", ".env", "x/.env.local", "x/api.key",
    "x/credentials.json", "x/test.pem", "x/a\nclaim.ts", "x/\u202eb.js", "src/a`b.js", "C:\\User\\a.txt", "a".repeat(100) + ".js"]) {
    assert.equal(card({ filePath }), card({}), filePath);
  }
  assert.doesNotMatch(card({ filePath: "src/a.ts", callSeq: undefined }), /src\/a\.ts/);
  assert.match(card({ filePath: "src/a.ts", callSeq: undefined }), /seq \? -> result 4/);
  for (const fields of [{ known: false }, { toolCallId: "" }, { backgroundStart: true }]) {
    const text = card({ ...fields, filePath: "src/a.ts" });
    assert.doesNotMatch(text, /src\/a\.ts|完成 \[edit-1\]/);
    assert.match(text, /seq 3 -> result 4/);
  }
});

test("a real pre-step checkpoint records a file target from its actual tool-call block", async t => {
  const { run, f } = setup(t, { longReads: true });
  await run();
  const text = f.summaries()[0].data.summary[0].text;
  assert.match(text, /read.*ledger\.txt.*seq \d+ -> result \d+.*\[tool-1\]/);
  assert.doesNotMatch(text, /file_path/);
});

test("a pre-step checkpoint links absolute file calls only below the session workspace", async t => {
  const cwd = "/tmp/team/project";
  const targets = [cwd + "/src/a.ts", cwd + "/test/a.ts", cwd + "-old/src/b.ts",
    cwd + "/../other/c.ts", cwd + "/config/credentials.json"];
  const { run, f } = setup(t, { longReads: true, cwd, targets });
  await run();
  const text = f.summaries()[0].data.summary[0].text;
  assert.match(text, /read.*"src\/a\.ts".*\[tool-1\]/);
  assert.match(text, /read.*"test\/a\.ts".*\[tool-2\]/);
  for (const id of [3, 4, 5]) assert.match(text, new RegExp("read.*seq .*\\[tool-" + id + "\\]"));
  assert.doesNotMatch(text, /team|project|b\.ts|c\.ts|credentials/);
});

test("mid-turn workspace labels fail closed for ambiguous or sensitive paths", async () => {
  const { buildCard } = await import("../plan.js");
  const tool = { role: "tool", name: "edit", command: "edit", callSeq: 3, seq: 4, turn: 2, text: "OK", toolCallId: "edit-1" };
  const card = (cwd, filePath, fields = {}) => buildCard("", "", [{ ...tool, filePath, ...fields }], { midTurn: true, cwd }).text;
  const win = "C:\\Users\\test\\Project";
  assert.equal(card(win, win + "\\src\\组件.tsx"), card(undefined, "src/组件.tsx"));
  for (const [cwd, path] of [
    [undefined, "/work/a.ts"], ["/", "/work/a.ts"], ["C:\\", "C:\\work\\a.ts"],
    ["//server/share", "//server/share/a.ts"], ["\\\\server\\share", "\\\\server\\share\\a.ts"],
    ["/work/../ext", "/work/../ext/a.ts"], ["/work", "/work//src/a.ts"], ["/work", "/work/./a.ts"],
    ["/work", "/work/private.key"], ["/work", "/work/.env"], ["/work", "/work/" + "a".repeat(81)],
    ["/work", "/work/a\nb.ts"], ["/work", "/work/src\\a.ts"], [win, win + "\\..\\a.ts"],
    [win, win + "\\src/a.ts"], [win, win + "\\src\\token.json"], [win, win + "\\file:meta"],
  ]) assert.equal(card(cwd, path), card(), path);
  assert.doesNotMatch(card("/work", "/work/a.ts", { callSeq: undefined }), /a\.ts/);
  assert.doesNotMatch(card("/work", "/work/a.ts", { name: "bash" }), /a\.ts/);
});

test("a stale call index cannot attribute another file to a reused ID", t => {
  const cwd = "/tmp/project";
  const { f } = setup(t, { longReads: true, cwd, targets: [cwd + "/live.ts", cwd + "/other.ts"] });
  const calls = indexToolCalls(f.session.snapshotEvents());
  calls.get("tool-1").filePath = cwd + "/stale.ts";
  calls.get("tool-2").name = "write";
  const measured = f.measure();
  const chunk = selectNewestChunk(f.session, measured, f.session.id, {
    midTurn: true, calls, engine: "cloud", totalTokens: measured.totalTokens,
  });
  assert.match(chunk.card.text, /seq .*\[tool-1\]/);
  assert.match(chunk.card.text, /seq .*\[tool-2\]/);
  assert.doesNotMatch(chunk.card.text, /stale\.ts|other\.ts/);
});

// Native todo_write replaces the list. Its result only reports counts, so
// dropping the call can leave the next step with an older or empty plan.
async function todoHistory({
  before = 3, after = 4, replacement, fail = false, parallel = false, closed = false, reuse = false, live = false,
} = {}) {
  const { createAssistantMessage, createToolResultMessage } = await import("@deepseek-ai/dsh-llm");
  const f = fixture({ totalTokens: 24000 });
  if (live) f.add("turn/start", { turn: 2 }, 0, {});
  f.user("Continue the outstanding checks.");
  const tools = (prefix, count) => {
    for (let i = 0; i < count; i++) f.round(prefix + i, { turn: 2, tokens: 2600 });
  };
  function write(id, todos, failed, batched) {
    const calls = [{ type: "tool-call", id, name: "todo_write", arguments: JSON.stringify({ todos }) }];
    if (batched) calls.push({ type: "tool-call", id: id + "-other", name: "read", arguments: "{}" });
    const start = f.add("assistant/message", { turn: 2, message: createAssistantMessage({
      content: calls, source: { provider: "test", model: "no-network" },
    }) });
    if (!failed) f.add("todo/write", { todos }, 0, {});
    let end;
    for (const block of calls) end = f.add("tool/result", { turn: 2, isError: failed === "event", message: createToolResultMessage({
      callId: block.id, isError: failed === true, content: [{ type: "text", text: failed ? "Error: invalid update" : "Updated" }],
    }) }, 45);
    return { start, end };
  }
  tools("before", before);
  const active = write("plan", [
    { content: "first", status: "completed" }, { content: "verify pending changes", status: closed ? "completed" : "in_progress" },
    { content: "check second path", status: closed ? "completed" : "pending" },
  ], false, parallel);
  const next = replacement && write(reuse ? "plan" : "new-plan", replacement, fail);
  tools("after", after);
  tools("tail", 3);
  const select = (extra = {}) => selectNewestChunk(f.session, f.measure(), f.session.id, {
    midTurn: true, engine: "cloud", totalTokens: f.measure().totalTokens,
    calls: indexToolCalls(f.session.snapshotEvents()), ...extra,
  });
  return { active, next, f, select };
}

test("mid-turn keeps the open todo call with all its results and cuts a later balanced suffix", async () => {
  const { active, select } = await todoHistory({ parallel: true });
  for (const engine of ["cloud", "local"]) {
    const c = select({ engine });
    assert.ok(c && c.start > active.end);
    assert.doesNotMatch(c.card.text, /verify pending changes|check second path/);
  }
  const idle = select({ midTurn: false });
  assert.ok(idle.start < active.start && idle.end > active.end);
});

test("mid-turn leaves the open list live when only the older side is large enough", async () => {
  const { active, select } = await todoHistory({ before: 7, after: 1 });
  const c = select();
  assert.ok(c && c.end < active.start);
});

test("a failed replacement cannot release an open todo list", async () => {
  const { active, select } = await todoHistory({ replacement: [], fail: true });
  const c = select();
  assert.ok(c && c.start > active.end);
});

test("a successful clear or completed replacement releases the old list", async () => {
  for (const replacement of [[], [{ content: "all done", status: "completed" }]]) {
    const { active, next, select } = await todoHistory({ replacement });
    const c = select();
    assert.ok(c && c.start < active.start && c.end >= next.end);
  }
});

test("an open todo cannot move a cut into a previously retained prefix", async () => {
  const { active, select } = await todoHistory({ before: 14, after: 1 });
  const old = (await todoHistory({ before: 14, after: 1, closed: true })).select();
  const c = select();
  assert.ok(old && c && c.end < active.start && active.start <= old.end);
  assert.equal(c.start, old.start);
});

test("a plan between two small sides is retained without a marginal cut", async () => {
  const { select } = await todoHistory({ before: 2, after: 2 });
  const diagnostics = {};
  assert.equal(select({ totalTokens: 60000, drain: true, diagnostics }), null);
  assert.equal(diagnostics.subReason, "open-todo");
});

test("pre-step commit refuses an earlier proposal covering a live plan", async t => {
  const { f, select } = await todoHistory();
  const h = runtime(t);
  h.use(f);
  const { engine } = h.engine({}, "cloud");
  const stepEndSeq = f.add("step/end", { turn: 2, step: 11 }, 0, {});
  const old = select({ midTurn: false });
  await assert.rejects(engine.commitSelectedSpan({ ...f.agent(), status: "running" }, old,
    new AbortController().signal, { stepEndSeq }), /open todo list/);
  assert.equal(f.summaries().length, 0);
});

test("a reused call ID cannot pair a failed update with an earlier success", async () => {
  for (const fail of [true, "event", false]) {
    const { active, select } = await todoHistory({ replacement: [], fail, reuse: true });
    const c = select();
    assert.ok(c);
    assert.equal(c.start > active.end, Boolean(fail));
  }
});

test("a committed cut keeps the whole open batch on the visible surface", async t => {
  const { active, f, select } = await todoHistory({ parallel: true, after: 6 });
  const h = runtime(t);
  h.use(f);
  const { engine } = h.engine({}, "cloud");
  const stepEndSeq = f.add("step/end", { turn: 2, step: 13 }, 0, {});
  h.capture(engine, f);
  const c = select();
  const batch = f.session.surface.nodes.filter(seq => seq >= active.start && seq <= active.end);
  assert.equal(batch.length, 3);
  await engine.commitSelectedSpan({ ...f.agent(), status: "running" }, c, new AbortController().signal, {
    stepEndSeq, totalTokens: f.measure().totalTokens, midTurnBudget: { spent: 0 },
  });
  assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  assert.ok(batch.every(seq => f.session.surface.nodes.includes(seq)));
  assert.ok(!f.session.surface.nodes.includes(c.start));
});

test("a cleared plan must not expose an older open list outside the cut", async () => {
  for (const replacement of [[], [{ content: "finished", status: "completed" }]]) {
    const { f, active, next, select } = await todoHistory({ replacement, after: 5 });
    const calls = f.session.surface.nodes;
    const between = calls.indexOf(next.start) - calls.indexOf(active.end);
    assert.equal(between, 1);
    // The preceding open batch exceeds the remaining window.
    f.prices.set(active.end, 22000);
    const c = select();
    assert.ok(c && c.start > next.end);
    const idle = select({ midTurn: false });
    assert.ok(idle && idle.start <= active.start && idle.end >= next.end);
  }
});

test("pre-step refuses a stale proposal that would revive a superseded plan", async t => {
  const { f, active, next } = await todoHistory({ replacement: [], after: 5 });
  f.prices.set(active.end, 22000);
  const h = runtime(t);
  h.use(f);
  const { engine } = h.engine({}, "cloud");
  const stepEndSeq = f.add("step/end", { turn: 2, step: 12 }, 0, {});
  h.capture(engine, f);
  await engine.flushPendingCaptures(f.session);
  // Propose the span while both snapshots are closed. Then revalidate it
  // against the original pending snapshot on an otherwise identical surface.
  const closed = await todoHistory({ replacement: [], after: 5, closed: true });
  closed.f.prices.set(closed.active.end, 22000);
  const old = closed.select();
  assert.ok(old && old.start > active.end && old.start <= next.start);
  await assert.rejects(engine.commitSelectedSpan({ ...f.agent(), status: "running" }, old,
    new AbortController().signal, { stepEndSeq }), /todo list/);
  assert.equal(f.summaries().length, 0);
});

async function runPlanCut(t, { total = 55000, margin = 100, finalCost = 200, closed = false } = {}) {
  const h = runtime(t);
  const { f, active } = await todoHistory({ after: 5, closed, live: true });
  h.use(f);
  const { engine, ctx } = h.engine({}, "cloud");
  const agent = { ...f.agent(), status: "running", options: {} };
  // Five 2620-token rounds after the plan. A 200-token card saves 12900.
  const tail = f.rounds.slice(-3);
  f.prices.set(tail[0][1], 12700 - margin - 2 * 2620 - 20);
  setTotal(f, total);
  const stepEndSeq = f.add("step/end", { turn: 2, step: 12 }, 0, {});
  h.capture(engine, f);
  let backups = 0;
  const summarize = engine.summarize.bind(engine);
  engine.summarize = async (...args) => {
    backups++;
    const result = await summarize(...args);
    ctx.tokenMeter.estimateMessage = () => finalCost;
    return result;
  };
  const state = engine.stateFor(agent);
  state.midTurnBudget = { turn: 2, step: 13, spent: 0, charges: [], after: null };
  await engine.runDriverMaintenance(agent, new AbortController().signal, 2, stepEndSeq);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  return { f, active, backups, rows, budget: state.midTurnBudget, warnings: h.warnings };
}

test("a marginal todo split waits before backup on a warm prompt", async t => {
  const { f, backups, rows, budget } = await runPlanCut(t);
  assert.equal(backups, 0);
  assert.equal(f.summaries().length, 0);
  assert.ok(rows.some(r => r.reason === "todo-rewrite-margin"));
  assert.deepEqual(budget.charges, []);
});

test("a split with enough margin retains the pending plan and commits once", async t => {
  const { f, active, budget, warnings } = await runPlanCut(t, { margin: 200 });
  assert.equal(f.summaries().length, 1, warnings.join("\n"));
  assert.ok(f.session.surface.nodes.includes(active.start));
  assert.equal(budget.charges.length, 1);
});

test("a larger final card rechecks the todo split margin without charging a skipped cut", async t => {
  const { f, backups, rows, budget } = await runPlanCut(t, { margin: 300, finalCost: 260 });
  assert.equal(backups, 1);
  assert.equal(f.summaries().length, 0);
  assert.ok(rows.some(r => r.reason === "todo-rewrite-margin"));
  assert.deepEqual(budget.charges, []);
});

test("the warm todo margin yields under pressure but hard rewrite limits still apply", async t => {
  const { f, active } = await runPlanCut(t, { total: 64000 });
  assert.equal(f.summaries().length, 1);
  assert.ok(f.session.surface.nodes.includes(active.start));
  const denied = await runPlanCut(t, { total: 64000, margin: -1 });
  assert.equal(denied.f.summaries().length, 0);
  assert.ok(denied.rows.some(r => r.reason === "rewrite-cost"));
});

test("mid-turn range skips carry the step that produced them", async t => {
  const { f, h, run } = setup(t);
  const seq = f.session.seq - 1;
  for (const [, result] of f.rounds.slice(0, -3)) f.prices.set(result, 20);
  setTotal(f, 52000);
  await run();
  const row = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n")
    .map(JSON.parse).find(r => r.reason === "no-legal-span");
  assert.equal(row?.subReason, "below-chunk-min");
  assert.equal(row.trigger, "mid-turn");
  assert.equal(row.stepEndSeq, seq);
});

function decisions(h) {
  return readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
}

for (const trigger of ["mid-turn", "turn-end"]) {
  test("two drivers emit one engine row for a committed " + trigger + " step", async t => {
    const { h, f, agent, engine, controller, run } = setup(t);
    const other = h.engine({}, "cloud").engine;
    engine.standDown = other.standDown = () => false;
    const seq = f.session.seq - 1;
    const midTurn = trigger === "mid-turn";
    const drive = owner => owner.runDriverMaintenance(agent, controller.signal, 2, midTurn ? seq : undefined);
    const summarize = engine.summarize.bind(engine);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    engine.summarize = async (...args) => {
      entered.resolve();
      await resume.promise;
      return summarize(...args);
    };
    const first = midTurn ? run() : drive(engine);
    try {
      await Promise.race([entered.promise, first.then(() => assert.fail("expected a cut"))]);
      await drive(other);
    } finally {
      resume.resolve();
      await first;
    }
    assert.ok(f.summaries().length > 0, h.warnings.join("\n"));
    await drive(other);
    const rows = decisions(h).filter(row => row.phase === "engine");
    assert.deepEqual(rows.map(row => [row.sid, row.trigger, row.stepEndSeq]), [[f.session.id, trigger, seq]]);
    if (midTurn) {
      await other.runTurnStoppingMaintenance(agent, controller.signal, 2);
      assert.ok(decisions(h).some(row => row.phase === "engine" && row.trigger === "turn-end"));
    }
  });
}

test("a completed mid-turn inspection without a legal span settles both reservations", async t => {
  const { h, f, agent, engine, controller, run } = setup(t);
  const other = h.engine({}, "cloud").engine;
  engine.standDown = other.standDown = () => false;
  for (const [, result] of f.rounds.slice(0, -3)) f.prices.set(result, 20);
  setTotal(f, 52000);
  const revision = f.session.seq;
  await run();
  assert.equal(f.summaries().length, 0);
  assert.ok(decisions(h).some(row => row.reason === "no-legal-span"));
  await other.tryMidTurnCut({ agent, signal: controller.signal, step: 9, turn: 2 }, revision);
  assert.equal(other.stateFor(agent).midTurnBudget, undefined, "duplicate must not consume cooldown");
  await other.runDriverMaintenance(agent, controller.signal, 2, revision - 1);
  assert.equal(decisions(h).filter(row => row.phase === "engine").length, 1);
});

for (const failure of ["summary", "storage", "abort"]) {
  test("another engine can retry the same mid-turn step after " + failure, async t => {
    const { h, f, agent, engine, controller, run } = setup(t);
    const other = h.engine({}, "cloud").engine;
    engine.standDown = other.standDown = () => false;
    const revision = f.session.seq;
    const attempt = t.mock.method(engine, failure === "storage" ? "commitSelectedSpan" : "summarize", async () => {
      if (failure === "abort") controller.abort();
      if (failure === "storage") throw Object.assign(new Error("raw backup unreadable before cut"), { retryable: true });
      throw new Error("fixture refusal");
    });
    await run();
    await Promise.allSettled([...engine.pendingCuts]);
    assert.equal(attempt.mock.callCount(), 1);
    assert.equal(f.session.seq, revision);
    assert.equal(f.summaries().length, 0);
    await other.tryMidTurnCut({ agent, signal: new AbortController().signal, step: 9, turn: 2 }, revision);
    assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  });
}

test("an uncommitted driver error permits another engine to retry the same step", async t => {
  const { h, f, agent, engine, controller } = setup(t);
  const other = h.engine({}, "cloud").engine;
  engine.standDown = other.standDown = () => false;
  engine.summarize = async () => { throw Error("fixture refusal"); };
  await engine.runTurnStoppingMaintenance(agent, controller.signal, 2);
  assert.equal(f.summaries().length, 0);
  await other.runTurnStoppingMaintenance(agent, controller.signal, 2);
  assert.ok(f.summaries().length > 0, h.warnings.join("\n"));
  assert.equal(decisions(h).filter(row => row.phase === "engine").length, 2);
});

test("commit guards record a scoped skip for a stale sequence and step boundary", async t => {
  const { h, f, engine, agent, controller } = setup(t);
  const seq = f.session.seq - 1;
  const chunk = { card: { ok: true, text: "approved" }, end: seq - 1 };
  for (const stepEndSeq of [seq - 1, seq]) {
    assert.equal(await engine.commitSelectedSpan(agent, chunk, controller.signal, { stepEndSeq }), false);
  }
  assert.deepEqual(decisions(h).filter(r => r.phase === "cut-skip").map(r => [r.stepEndSeq, r.reason]),
    [[seq - 1, "seq-advanced"], [seq, "step-boundary"]]);
});

test("a Windows ACL failure trips once and every refused commit reports shadow-fused", async t => {
  const { h, engine, agent, controller } = setup(t);
  t.after(() => resetShadowAccessState());
  assert.ok(appendDecision(h.root, { phase: "fixture" }));
  resetShadowAccessState();
  const refusal = () => defaultShadowAccessRunner({
    path: h.root, kind: "dir", platform: "win32", env: { SystemRoot: "C:\\Windows" },
    execFile() { throw Object.assign(Error("private message"), { code: "EACCES" }); },
  });
  assert.throws(refusal);
  assert.throws(refusal);
  for (let n = 0; n < 2; n++) {
    assert.equal(await engine.commitSelectedSpan(agent, {}, controller.signal), false);
  }
  const rows = decisions(h);
  assert.deepEqual(rows.filter(r => r.phase === "shadow-fuse").map(({ v, ts, ...row }) => row),
    [{ phase: "shadow-fuse", code: "EACCES", stage: "whoami" }]);
  assert.deepEqual(rows.filter(r => r.phase === "cut-skip").map(r => r.reason), ["shadow-fused", "shadow-fused"]);
  assert.ok(!JSON.stringify(rows).includes("private message"));
});
