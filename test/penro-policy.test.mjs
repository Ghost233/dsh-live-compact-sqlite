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
