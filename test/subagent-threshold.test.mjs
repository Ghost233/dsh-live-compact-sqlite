import assert from "node:assert/strict";
import test from "node:test";
import { STOCK_ENGINE, usesWindowPressure } from "../adapter.js";
import { rewritePresetConfig } from "../gate.js";
import { setup } from "./helpers/hybrid.mjs";

function child(root, explicit = {}) {
  const group = { group: true, isolate: { compaction: true }, presetId: "subagent" };
  const [plugin] = rewritePresetConfig([{ name: STOCK_ENGINE, config: explicit }], true, root, group);
  assert.equal(plugin.name, "dsh-live-compact");
  return plugin.config;
}

test("sub-agent presets inherit the configured 0.25 ratio, respecting preset and model overrides", () => {
  const root = { thresholdRatio: { get: () => 0.25 } };
  assert.equal(child(root).thresholdRatio, 0.25);
  assert.equal(child(root, { thresholdRatio: 0.4 }).thresholdRatio, 0.4);
  assert.equal(child({}, { thresholdRatio: 0.25 }).thresholdRatio, 0.25);
  assert.equal(child({}).thresholdRatio, 0.8);
  const modelPolicies = [{ provider: "fixture", model: "gpt-5.4", thresholdRatio: 0.25 }];
  assert.deepEqual(child({ modelPolicies }).modelPolicies, modelPolicies);
});

// Before RC, the route's 8,192 output tokens also count against headroom.
const windowPressure = usesWindowPressure();
for (const [label, config, threshold] of [
  ["root", { thresholdRatio: 0.25 }, 50000],
  ["model", { modelPolicies: [{ provider: "fixture", model: "gpt-5.4", thresholdRatio: 0.25 }] }, 50000],
  ["headroom", { thresholdRatio: 0.25, headroomTokens: 150000 }, windowPressure ? 50000 : 41808],
  ["tight headroom", { thresholdRatio: 0.25, headroomTokens: 160000 }, windowPressure ? 40000 : 31808],
]) test("host pressure boundary on an isolated child preset: " + label, async t => {
  const x = await setup(t, child({ ...config, localCut: false }));
  x.agent.options.maxTokens = 8192;
  x.begin();
  x.round("earlier");
  const latest = x.round("latest");

  // DSH 0.4 RC can go straight from pressure to range selection without
  // pruning first. Keep the real surface and observe the common boundary.
  let tokens = threshold - 1;
  const measure = x.meter.measure.bind(x.meter);
  t.mock.method(x.meter, "measure", (...args) => ({ ...measure(...args), totalTokens: tokens }));
  const compact = t.mock.method(x.engine, "compactRange", async () => {
    tokens = threshold - 1;
    return null;
  });
  const check = () => x.engine.compactIfNeeded(x.agent, "pressure", x.signal);
  await check();
  assert.equal(compact.mock.callCount(), 0);
  tokens = threshold;
  await check();
  assert.equal(compact.mock.callCount(), 1);
  const [start, end] = compact.mock.calls[0].arguments;
  assert.ok(start <= end && end < latest.seq);
});
