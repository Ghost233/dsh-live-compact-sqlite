import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SessionEstimators,
  PolicyController,
  inventoryContext,
  computeFixedCompactionCost,
  computeReworkCost,
  shouldOffloadMeasuredIngress,
  computeBashIngressThreshold,
  resolvePriceRates,
  resolvePricingCliff,
  resolveModelConservatism,
  POLICY_PRIORS,
  deletionBoundaryError,
  validateDeletionBoundary,
} from "dsh-live-compact/penro";
import { hybridSettings, engineConfig } from "../settings.js";

const rates = [2.5, 0.25, 15];
const node = (id, kind, tokens) => ({ id, kind, tokens, complete: true });
const history = [node("r1", "work", 80000), node("user", "user", 100), node("r2", "work", 1000)];

test("tariff priority, provider namespaces and cliff", () => {
  assert.deepEqual(resolvePriceRates("deepseek/deepseek-v4.1-flash"), [0.15, 0.003, 0.6]);
  assert.deepEqual(resolvePriceRates("zai/glm-5.3-flash"), [0.15, 0.03, 0.5]);
  assert.deepEqual(resolvePriceRates("claude-opus-4-6-20260101"), [5, 0.5, 25]);
  assert.deepEqual(resolvePriceRates("hy4-flash", undefined, { input: 2, cacheRead: 1, output: 4 }), [2, 1, 4]);
  assert.deepEqual(resolvePriceRates("step-5", rates, { input: 2, cacheRead: 1, output: 4 }), rates);
  assert.throws(() => resolvePriceRates("any", [1, 0, 4]));
  assert.equal(resolvePricingCliff("openai/gpt-5.4"), 272000);
  assert.equal(resolvePricingCliff("gemini-2.5-pro"), 200000);
  assert.equal(resolvePricingCliff("gpt-5.4-mini"), undefined);
});

test("cache-equivalent accounting and strict measured ingress inequalities", () => {
  assert.equal(computeFixedCompactionCost(rates, 1, 10000, 100, 1000), 25000);
  assert.equal(computeReworkCost(rates, 1, 10000, 500), 39600);
  assert.equal(computeBashIngressThreshold(rates, 1, 0, 10, 650), 1300);
  const ok = (total, q = 0, latest = 0) =>
    shouldOffloadMeasuredIngress(rates, 1, latest, 10, total, 1000, q, POLICY_PRIORS.DEFAULT_READ_HARD_CAP, 990);
  assert.equal(ok(2159), false);
  assert.equal(ok(2160), true);
  assert.equal(ok(10000, 0.8, 2000000), false);
  assert.equal(ok(10000, 0.1, 100000), true);
  assert.equal(shouldOffloadMeasuredIngress([1, 1, 1], 1, 0, 1, 700, 175, 1, POLICY_PRIORS.DEFAULT_READ_HARD_CAP), false);
});

test("latest estimators bound tau and separate mixed from pure folds", () => {
  const e = new SessionEstimators("latest");
  assert.equal(e.getOffloadPrior(), 0.1);
  e.observeOffload(true);
  assert.equal(e.getOffloadPrior(), 2 / 11);
  e.observeReuse(20, true);
  assert.ok(e.getTau() > 10);
  assert.equal(e.getDoneMissRate(), 1);
  const pure = e.expectedFoldOut(2000);
  e.observeCompaction({
    kind: "fold",
    pool: "done",
    removedTokens: 8000,
    removedSummaryTokens: 2000,
    summaryTokens: 600,
  });
  assert.equal(e.expectedFoldOut(2000), pure);
  assert.ok(e.expectedFoldOut(2000, true) < pure);
  for (let i = 0; i < 300; i++) {
    e.observeReuse(9999);
    e.observeOffload(true);
  }
  assert.ok(e.getTau() <= 40 && e.getOffloadPrior() <= 0.85);
  assert.equal(e.getBrakingMargin(10000, POLICY_PRIORS.DEFAULT_READ_HARD_CAP), 3500);
});

test("cliff and urgent decisions keep the active user out of authorized work", () => {
  const p = new PolicyController({ usableWindow: 1000000, rates, cliff: 272000, preset: "latest" });
  const decision = p.decide(history, 271000);
  assert.equal(decision.mode, "cliff");
  assert.deepEqual(decision.candidateIds, ["r1"]);
  assert.equal(inventoryContext(history).activeTotalTokens, 1000);
  assert.equal(p.decide(history, 999999).mode, "urgent");
  assert.ok(!decision.authorizedIds.includes("user"));
  const custom = new PolicyController({ usableWindow: 1000000, rates, rentCost: () => 1e7 });
  assert.equal(custom.decide(history, 90000).mode, "done");
});

test("Flash uses Penro lightModel without a second threshold", () => {
  for (const model of ["step-5", "hy4-flash", "glm-5.3-flash", "deepseek-v4.1-flash", "mini", "lite", "haiku", "nano", "small"]) {
    assert.deepEqual(resolveModelConservatism(model), { lambda: 2, activeWorkHysteresis: 2, fidelityContract: true });
    assert.deepEqual(resolveModelConservatism(model, "standard"), {
      lambda: 1, activeWorkHysteresis: 2, fidelityContract: false,
    });
    assert.equal(resolveModelConservatism(model, 1.65).fidelityContract, false);
  }
  assert.equal(resolveModelConservatism("pro", "light").lambda, 2);
  assert.equal(resolveModelConservatism("sonnet", 1.65).lambda, 1.65);
  assert.equal(resolveModelConservatism("pro", 2.2).fidelityContract, true);
  assert.equal(resolveModelConservatism("deepseek-v4-pro").lambda, 1);
});

test("optional ingress floor accepts zero and respects config priority", () => {
  const env = { SPINE_INGRESS_MIN_TOKENS: "13500" };
  assert.equal(hybridSettings({}, env).ingressMinTokens, 13500);
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(hybridSettings({ ingressMinTokens: value }, env).ingressMinTokens, 0);
  assert.equal(hybridSettings({}, {}).ingressMinTokens, 0);
  assert.equal(engineConfig({ ingressOffload: false, stageFold: false }).stageFold, undefined);
});

test("ski rental accumulates exactly until done, active and summary decisions fire", () => {
  const user = node("u", "user", 100);
  const cases = [
    ["done", "rentDone", [node("a", "work", 5500), user], 5060, 13],
    ["active", "rentActive", [user, ...Array.from({ length: 21 }, (_, i) => node("r" + i, "work", 2000))], 34960, 23],
    ["fold", "rentSummary", [node("x1", "summary", 6000), node("x2", "summary", 6000), user], 7500, 10],
  ];
  for (const [mode, key, nodes, rent, due] of cases) {
    const p = new PolicyController({ usableWindow: 200000, rates: [1, 1, 1], lambda: 2, preset: "latest" });
    for (let step = 1; step < due; step++) {
      assert.equal(p.decide(nodes, 30000).shouldNotify, false);
      assert.equal(p[key], step * rent);
    }
    const d = p.decide(nodes, 30000);
    assert.equal(d.mode, mode);
    assert.equal(d.shouldNotify, true);
    assert.equal(p[key], 0);
    assert.ok(validateDeletionBoundary(d, d.authorizedIds));
    assert.equal(validateDeletionBoundary(d, ["u"]), false);
    if (mode === "active") assert.equal(validateDeletionBoundary(d, ["r0", "r2"]), false);
  }
});

test("boundary diagnostics distinguish skipped summaries from protected work (#116)", () => {
  const d = { authorizedSummaryIds: ["x9", "x3", "x6"], authorizedWorkIds: ["r5", "r7"],
    authorizedIds: ["x9", "x3", "x6", "r5", "r7"] };
  assert.match(deletionBoundaryError(d, ["x9", "r5", "x6"]), /summary skips x3 after x9/);
  assert.match(deletionBoundaryError(d, ["r6"]), /Protected/);
  assert.equal(validateDeletionBoundary(d, ["x9", "x9"]), false);
  assert.equal(validateDeletionBoundary(d, ["x3", "r7", "x9", "r5"]), true);
  assert.equal(validateDeletionBoundary({ ...d, foldOnlyAuthorized: true }, ["r5"]), false);
});

test("a surface delta moves the step baseline without observing a synthetic step", () => {
  const p = new PolicyController({ usableWindow: 200000, rates });
  p.onSurfaceDelta(-500);
  assert.equal(p.est.prevLatest, undefined);
  p.decide(history, 20000);
  const deltas = [...p.est.deltas];
  p.onSurfaceDelta(-11000);
  p.decide(history, 9300);
  assert.deepEqual(p.est.deltas, [...deltas, 300]);
  p.onSurfaceDelta(-30000);
  assert.equal(p.est.prevLatest, 0);
  p.resetStepBaseline();
  p.decide(history, 40000);
  assert.deepEqual(p.est.deltas, [...deltas, 300]);
});

test("latest: a real quiet turn retires one share of old recall pressure, idle turns do not", () => {
  const run = (misses, workTurns, idleTurns = 0, tokens = 30000) => {
    const p = new PolicyController({ usableWindow: 200000, rates: [1, 1, 1], lambda: 2, preset: "latest" });
    for (let n = 0; n < misses; n++) p.onReuseObserved(p.getReuseTau(), true);
    p.onUserTurn();
    const idle = p.getReuseTau();
    for (let n = 0; n < idleTurns; n++) p.onUserTurn();
    assert.equal(p.getReuseTau(), idle);
    const user = node("u", "user", 100);
    for (let n = 0; n < workTurns; n++) {
      p.decide([user, node("recent", "work", 1000)], 30000);
      p.onUserTurn();
    }
    const tau = p.getReuseTau();
    const work = [node("done", "work", 5500), user];
    for (let step = 1; step <= 80; step++) {
      const outcome = p.decide(work, tokens);
      if (outcome.shouldNotify) return { step, tau, outcome };
    }
    return { step: Infinity, tau };
  };
  const base = run(0, 0), fresh = run(1, 0), quiet = run(1, 20);
  assert.equal(run(0, 20).step, base.step);
  assert.ok(fresh.step > base.step);
  assert.equal(run(1, 0, 20).step, fresh.step);
  assert.ok(base.step <= quiet.step && quiet.step < fresh.step);
  assert.ok(base.tau < quiet.tau && quiet.tau < fresh.tau);
  assert.equal(run(1, 100).step, base.step);
  assert.ok(run(4, 20).step < run(4, 0).step);
  const pressure = run(4, 0, 0, 198000);
  assert.equal(pressure.step, 1);
  assert.ok(pressure.outcome.urgent);
  assert.deepEqual(pressure.outcome.authorizedIds, ["done"]);
});

test("latest: repeated genuine misses reinforce protection without changing L1 trials or paper-v1", () => {
  for (const preset of ["latest", "paper-v1"]) {
    const e = new SessionEstimators(preset);
    const q = e.getOffloadPrior();
    for (let i = 0; i < 2; i++) {
      e.observeStep(10000, 12000);
      e.observeReuse(e.getTau(), true);
      e.onUserTurn();
    }
    assert.equal(e.getDoneMissRate(), 2);
    const before = e.getTau();
    for (let i = 0; i < 30; i++) e.observeStep(10500, 12000);
    e.onUserTurn();
    assert.equal(e.getDoneMissRate(), preset === "latest" ? 2 * POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY : 2);
    assert.equal(e.getTau() < before, preset === "latest");
    assert.equal(e.getOffloadPrior(), q);
    assert.equal(e.getDonePaybackTau(), POLICY_PRIORS.INIT_REUSE_TAU);
  }
});

function emergencyFixture() {
  const policy = new PolicyController({ usableWindow: 100000, rates, rentCost: () => 0 });
  const user = node("u", "user", 100);
  const work = Array.from({ length: 20 }, (_, i) => node("r" + i, "work", 5000));
  const initial = [user, ...work.slice(0, 4)];
  const urgent = policy.decide(initial, 99999);
  assert.equal(urgent.emergencyTailRelaxed, true);
  assert.equal(urgent.protectedTailStartId, "r3");
  assert.deepEqual(urgent.authorizedWorkIds, ["r0", "r1", "r2"]);
  return { policy, user, work, initial };
}

test("emergency work authorization follows the tail when the old boundary leaves the protected suffix", () => {
  const { policy, user, work, initial } = emergencyFixture();
  const quiet = policy.decide(initial, 60000);
  assert.equal(quiet.mode, "none");
  assert.equal(quiet.protectedTailStartId, "r3");
  assert.deepEqual(quiet.authorizedWorkIds, ["r0", "r1", "r2"]);
  const advanced = policy.decide([user, ...work], 60000);
  assert.equal(advanced.mode, "none");
  assert.ok(advanced.authorizedWorkIds.includes("r3"));
  const end = advanced.authorizedWorkIds.length;
  assert.equal(advanced.protectedTailStartId, work[end].id);
  assert.deepEqual(advanced.authorizedWorkIds, work.slice(0, end).map(n => n.id));
  assert.equal(policy.emergencyTailStartId, undefined);
  assert.equal(validateDeletionBoundary(advanced, [work[end].id]), false);
  policy.onUserTurn();
  const next = policy.decide([user, ...work], 60000);
  assert.equal(next.protectedTailStartId, "r0");
  assert.deepEqual(next.authorizedWorkIds, []);
});

for (const foldOnly of [false, true]) test((foldOnly ? "summary-only" : "completed-work") +
  " notice revokes emergency access to active work, including on the next quiet step", () => {
  const { policy, initial } = emergencyFixture();
  const completed = node("done", "work", foldOnly ? 500 : 45000);
  const prefix = foldOnly ? [node("x1", "summary", 18000), node("x2", "summary", 18000)] : [];
  const nodes = [...prefix, completed, ...initial];
  if (foldOnly) policy.updateConfig({ ...policy.cfg, rentCost: ({ pool }) => pool === "fold" ? 1e8 : 0 });
  const decision = policy.decide(nodes, foldOnly ? 60000 : 99999);
  policy.updateConfig({ ...policy.cfg, rentCost: () => 0 });
  assert.equal(decision.mode, foldOnly ? "fold" : "urgent");
  assert.equal(policy.activeSplitUnlocked, false);
  assert.equal(policy.emergencyTailStartId, undefined);
  for (const d of [decision, policy.decide(nodes, 60000)]) {
    assert.equal(d.protectedTailStartId, "r0");
    assert.equal(d.foldOnlyAuthorized, foldOnly);
    assert.deepEqual(d.authorizedWorkIds, foldOnly ? [] : ["done"]);
    assert.equal(validateDeletionBoundary(d, ["r0"]), false);
  }
});

test("a work-only decision or new turn independently revokes summary authorization", () => {
  for (const reset of ["turn", "decision"]) {
    const policy = new PolicyController({ usableWindow: 100000, rates, rentCost: () => 0 });
    const summaries = [node("x0", "summary", 18000), node("x1", "summary", 18000)];
    const user = node("u", "user", 100);
    assert.equal(policy.decide([...summaries, user], 99999).mode, "fold");
    if (reset === "turn") policy.onUserTurn();
    const nodes = [...summaries, node("r3", "work", 45000), user, node("x5", "summary", 18000)];
    const next = policy.decide(nodes, reset === "turn" ? 60000 : 99999);
    assert.equal(next.mode, reset === "turn" ? "none" : "urgent");
    assert.equal(next.piggybackFold, false);
    for (const d of [next, policy.decide(nodes, 60000)]) {
      assert.equal(d.foldOnlyAuthorized, false);
      assert.deepEqual(d.authorizedSummaryIds, []);
      assert.deepEqual(d.authorizedIds, ["r3"]);
    }
  }
});

test("quiet requests accrue rent without firing a cliff or spending economic triggers", () => {
  const p = new PolicyController({ usableWindow: 1000000, rates, cliff: 272000, rentCost: () => 1e7 });
  assert.equal(p.decide(history, 271000, { quiet: true }).mode, "none");
  assert.equal(p.lastCliffHeadroom, undefined);
  assert.equal(p.rentDone, 1e7);
  assert.equal(p.decide(history, 271000).mode, "cliff");
  assert.equal(p.decide(history, 90000, { quiet: true }).mode, "none");
  assert.equal(p.decide(history, 90000).mode, "done");
});

test("only delivery consumes urgent headroom, including legacy two-argument calls", () => {
  const p = new PolicyController({ usableWindow: 1000000, rates });
  const options = { quiet: true, deferNotice: true };
  assert.equal(p.decide(history, 999999, { ...options, allowUrgent: false }).shouldNotify, false);
  const offer = p.decide(history, 999999, options);
  assert.equal(offer.urgent, true);
  assert.equal(offer.urgentHeadroom, 1);
  assert.equal(p.lastUrgentHeadroom, undefined);
  p.onNoticeDelivered(offer);
  assert.equal(p.lastUrgentHeadroom, 1);
  p.onNoticeDelivered(p.decide(history, 100000, options));
  assert.equal(p.lastUrgentHeadroom, 1);
  assert.equal(p.decide(history, 1000002).urgent, true);
  assert.equal(p.lastUrgentHeadroom, -2);
});

test("urgent fallback respects the relief floor for work, summaries, mixed and protected work", () => {
  const user = node("u", "user", 100);
  const summaries = [node("x1", "summary", 1000), node("x2", "summary", 1000)];
  const work = node("r1", "work", 1000);
  for (const nodes of [[work, user], [...summaries, user], [...summaries, work, user],
    [user, work, node("r2", "work", 1000)]]) {
    const p = new PolicyController({ usableWindow: 100000, rates });
    const mixed = nodes.includes(work) && nodes.includes(summaries[0]);
    const relief = (nodes.includes(work) ? 1000 - p.est.expectedSummaryOut(1000) : 0) +
      (nodes.includes(summaries[0]) ? 2000 - p.est.expectedFoldOut(2000, mixed) : 0);
    const decide = minimumRelief => p.decide(nodes, 99999, { quiet: true, minimumRelief });
    assert.equal(decide(relief + 1).shouldNotify, false);
    assert.equal(p.lastUrgentHeadroom, undefined);
    assert.equal(p.emergencyTailStartId, undefined);
    const atFloor = decide(relief);
    assert.ok(atFloor.urgent);
    assert.equal(atFloor.piggybackFold, mixed);
  }
});

const deliveryFields = [
  "rentDone", "rentActive", "rentSummary", "rentMixed", "lastUrgentHeadroom", "lastCliffHeadroom",
  "emergencyTailStartId", "activeSplitUnlocked", "foldAuthorized", "foldOnlyLatch",
];
const deliveryState = policy => Object.fromEntries(deliveryFields.map(key => [key, policy[key]]));

for (const scenario of ["emergency", "cliff", "summary", "mixed", "done"]) {
  test(`deferred ${scenario} preserves rent and authorization until delivery and matches legacy decide`, () => {
    const cfg = { usableWindow: 100000, rates, rentCost: () => 0,
      ...(scenario === "cliff" && { cliff: 65000 }) };
    const user = node("u", "user", 100);
    const summaries = [node("x1", "summary", 12000), node("x2", "summary", 12000)];
    const work = Array.from({ length: 4 }, (_, i) => node("a" + i, "work", 5000));
    const nodes = scenario === "emergency" ? [user, ...work] :
      scenario === "summary" ? [...summaries, user] :
      scenario === "mixed" ? [...summaries, node("r", "work", 2000), user] :
      [node("r", "work", 45000), user];
    const pressure = scenario === "cliff" ? 64999 : scenario === "done" ? 60000 : 99999;
    if (scenario === "done") cfg.rentCost = ({ pool }) => pool === "done" ? 1e7 : 0;
    const create = () => Object.assign(new PolicyController(cfg), {
      rentDone: 101, rentActive: 102, rentSummary: 103, rentMixed: 104,
      lastUrgentHeadroom: 30000, lastCliffHeadroom: 30000,
      emergencyTailStartId: "old", activeSplitUnlocked: scenario !== "emergency",
      foldAuthorized: scenario !== "summary", foldOnlyLatch: scenario !== "summary",
    });
    const p = create(), immediate = create();
    const before = deliveryState(p);
    const offer = p.decide(nodes, pressure, { deferNotice: true });
    assert.equal(offer.shouldNotify, true);
    if (scenario === "done") before.rentDone += 1e7;
    assert.deepEqual(deliveryState(p), before);
    if (scenario === "emergency") assert.equal(offer.emergencyTailRelaxed, true);
    if (scenario === "mixed") assert.equal(offer.piggybackFold, true);
    if (scenario === "cliff") assert.equal(offer.mode, "cliff");
    if (scenario === "summary") assert.equal(offer.mode, "fold");
    const legacy = immediate.decide(nodes, pressure);
    const { urgentHeadroom, ...publicDecision } = offer;
    assert.deepEqual(legacy, publicDecision);
    p.onNoticeDelivered(offer);
    assert.deepEqual(deliveryState(p), deliveryState(immediate));
    p.rentDone = 99;
    p.onNoticeDelivered(offer);
    assert.equal(p.rentDone, 99, "replaying a delivery cannot spend fresh rent");
  });
}

for (const boundary of ["delivery", "decision", "turn", "compaction", "prune", "config"]) {
  test(`deferred authorization cannot cross a newer ${boundary}`, () => {
    for (const scenario of ["summary", "emergency"]) {
      const cfg = { usableWindow: 100000, rates, rentCost: () => 0 };
      const p = new PolicyController(cfg);
      const user = node("u", "user", 100);
      const summaries = [node("x1", "summary", 12000), node("x2", "summary", 12000), user];
      const active = [user, ...Array.from({ length: 4 }, (_, i) => node("a" + i, "work", 5000))];
      const offer = nodes => p.decide(nodes, 99999, { deferNotice: true });
      const stale = offer(scenario === "summary" ? summaries : active);
      assert.equal(stale.shouldNotify, true);
      if (scenario === "summary") assert.equal(stale.mode, "fold");
      else assert.equal(stale.emergencyTailRelaxed, true);
      switch (boundary) {
        case "delivery": {
          const current = offer(scenario === "summary" ? active : summaries);
          assert.equal(current.shouldNotify, true);
          p.onNoticeDelivered(current);
          assert.equal(p.foldAuthorized, scenario === "emergency");
          break;
        }
        case "decision": p.decide(history, 30000); break;
        case "turn": p.onUserTurn(); break;
        case "compaction": p.onCompacted({ kind: "native" }); break;
        case "prune": p.onLocalWorkPruned("active", 500, 1500); break;
        case "config": p.updateConfig({ ...cfg, usableWindow: 200000 }); break;
      }
      const current = deliveryState(p);
      p.onNoticeDelivered(stale);
      assert.deepEqual(deliveryState(p), current, scenario);
    }
  });
}
