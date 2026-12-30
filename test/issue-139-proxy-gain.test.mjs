import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveEngine } from "../plan.js";
import { setup } from "./helpers/hybrid.mjs";

test("#139 config wins over env, including explicit auto", () => {
  const baseURL = "http://localhost:8080/v1";
  const env = { SPINE_ENGINE: "cloud" };
  for (const engineMode of ["cloud", "local"]) {
    assert.deepEqual(resolveEngine({ baseURL, engineMode, env }), { engine: engineMode, source: "config" });
  }
  assert.deepEqual(resolveEngine({ baseURL, env }), { engine: "cloud", source: "env" });
  assert.deepEqual(resolveEngine({ baseURL, env, engineMode: "auto" }), { engine: "local", source: "address" });
});

async function run(t, config, usage, window = 256000) {
  const x = await setup(t, { billingMode: "metered", auto: true, minTokens: 20000, bigGate: 256000, ...config });
  delete x.engine.engineFor;
  Object.assign(x.agent.options, { maxTokens: 8192, baseURL: "http://127.0.0.1:8080/v1" });
  x.begin("prior context\n".repeat(11000));
  x.round("small", "ok\n".repeat(1500));
  for (let i = 0; i < 3; i++) x.round("recent" + i, "recent data\n".repeat(6500));
  x.end();
  x.capture();
  x.session.requestContext = () => ({ ...x.agent.options, contextWindow: window });
  const events = x.session.snapshotEvents();
  const sample = events.findIndex(e => e.type === "assistant/message");
  const replay = events.map((e, i) => i === sample ? { ...e, data: { ...e.data, usage } } : e);
  await x.engine.finishTurn(x.agent, replay, { skipCapture: true });
  const rows = readFileSync(join(process.env.SPINE_SHADOW_DIR, "spine-decisions.jsonl"), "utf8")
    .trim().split("\n").map(JSON.parse);
  const row = rows.find(r => r.phase === "engine");
  assert.ok(row);
  return { row, skipped: rows.some(r => r.reason === "turn-end-low-gain"),
    committed: rows.some(r => r.result === "committed") };
}

for (const field of ["cacheReadTokens", "cacheWriteTokens"]) {
  test("#139 localhost proxy observes " + field + " without opt-in stats", async t => {
    const { row, skipped } = await run(t, { turnEndMinGain: 2000 }, { [field]: 11 });
    assert.equal(row.engine, "local");
    assert.equal(row.cacheEconomicsActive, true);
    assert.equal(row.configuredTurnEndMinGain, 2000);
    assert.equal(row.effectiveTurnEndMinGain, 2000);
    assert.equal(row.gainGuardReason, "proxy-cache");
    assert.ok(skipped);
  });
}

test("#139 explicit gain applies on local and never defeats pressure", async t => {
  const key = "SPINE_TURN_END_MIN_GAIN", prior = process.env[key];
  t.after(() => { if (prior == null) delete process.env[key]; else process.env[key] = prior; });
  process.env[key] = "2000";
  const local = await run(t, { engineMode: "local" }, { cacheReadTokens: 100 });
  assert.equal(local.row.source, "config");
  assert.equal(local.row.cacheEconomicsActive, false);
  assert.equal(local.row.gainGuardReason, "explicit-local");
  assert.ok(local.skipped);
  const urgent = await run(t, {}, { cacheWriteTokens: 50 }, 85000);
  assert.equal(urgent.row.effectiveTurnEndMinGain, 0);
  assert.ok(urgent.committed);
  const disabled = await run(t, { turnEndMinGain: 0 }, { cacheReadTokens: 0 });
  assert.equal(disabled.row.cacheEconomicsActive, true); // Metered proxy, even before a cache hit.
  assert.equal(disabled.row.gainGuardReason, "disabled");
  assert.ok(disabled.committed);
  const forced = await run(t, { engineMode: "cloud" });
  assert.equal(forced.row.engine, "cloud");
  assert.equal(forced.row.source, "config");
  assert.ok(forced.skipped);
});
