import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessage } from "@deepseek-ai/dsh-llm";
import { resolveEngine } from "../plan.js";
import { resolvePriceRates } from "../penro-rates.js";
import { archivePut, archiveRead, archiveReady, archiveStat } from "../sqlite-archive.js";
import { sessionDir } from "../shadow.js";
import { setup } from "./helpers/hybrid.mjs";

test("#162 bridge families use cloud economics without a URL, respecting explicit local routes", () => {
  for (const provider of ["antigravity", "Antigravity-cli", "workbuddy", "workbuddy-global", "workbuddy2"]) {
    assert.deepEqual(resolveEngine({ provider, env: {} }), { engine: "cloud", source: "provider" });
    assert.equal(resolveEngine({ provider, engineMode: "local", cacheObserved: true }).engine, "local");
    assert.equal(resolveEngine({ provider, baseURL: "bridge://127.0.0.1", env: {} }).engine, "cloud");
    for (const baseURL of ["http://localhost", "HTTPS://127.0.0.1", "127.0.0.1:9000"]) {
      assert.equal(resolveEngine({ provider, baseURL, cacheObserved: true, env: {} }).engine, "local");
    }
  }
  assert.equal(resolveEngine({ provider: "custom", env: {} }).engine, "local");
  for (const baseURL of ["", "custom+ipc://127.0.0.1"]) {
    assert.deepEqual(resolveEngine({ provider: "custom", baseURL, cacheObserved: true, env: {} }),
      { engine: "cloud", source: "observed-cache" });
  }
});

test("#162 Gemini aliases use family estimates only when host pricing is absent", () => {
  for (const id of ["gemini-helium", "gemini-pro-orchestrator-neon", "gemini-4-pro-001", "gemini-4-flash-001"]) {
    const rates = resolvePriceRates("bridge/" + id);
    assert.deepEqual(rates, resolvePriceRates(id.includes("flash") ? "gemini-2.5-flash" : "gemini-2.5-pro"));
    assert.deepEqual(resolvePriceRates(id, null, { input: 4, cacheRead: 2, output: 7 }), [4, 2, 7]);
  }
});

async function batch(t, { provider = "antigravity", config, usage, interrupted, window = 1000000, tail = 6500, prior = 11000, growth = 0, extraBetween = null } = {}) {
  // Isolate the rewrite guard on an admitted metered batch, including
  // local-transport proxies and the explicit no-budget scenario.
  const x = await setup(t, { auto: true, minTokens: 20000, billingMode: "metered", ...config });
  delete x.engine.engineFor;
  Object.assign(x.agent.options, { provider, model: "gemini-helium", maxTokens: 8192 });
  x.begin("prior context\n".repeat(prior));
  x.round("small", "ok\n".repeat(1500));
  if (extraBetween) extraBetween(x);
  for (let i = 0; i < 3; i++) x.round("recent" + i, "recent data\n".repeat(tail));
  x.end();
  x.capture();
  x.session.requestContext = () => ({ ...x.agent.options, contextWindow: window });
  const events = x.session.snapshotEvents().map(e => e.type === "assistant/message"
    ? { ...e, data: { ...e.data, usage, interrupted } } : e);
  x.engine.stateFor(x.agent).turnBase = x.meter.measure(x.session).totalTokens - growth;
  const before = [...x.session.surface.nodes], rows = [];
  t.mock.method(x.engine, "recordDecision", (_, row) => rows.push(row));
  const writes = t.mock.method(x.engine, "saveShadowBodyAsync");
  await x.engine.finishTurn(x.agent, events, { skipCapture: true });
  const engine = rows.find(r => r.phase === "engine");
  const above = rows.find(r => r.reason === "above-big-gate");
  if (above) {
    assert.equal(above.usableWindow, above.bigGate);
    assert.ok(above.totalTokens >= above.bigGate);
    assert.deepEqual([...x.session.surface.nodes], before);
    assert.equal(writes.mock.callCount(), 0);
    return { above };
  }
  assert.ok(engine, JSON.stringify(rows));
  assert.equal(x.engine.engineFor(x.agent).engine, engine.engine);
  const skip = rows.find(r => r.reason === "turn-end-low-gain");
  if (skip) {
    assert.deepEqual([...x.session.surface.nodes], before);
    assert.equal(writes.mock.callCount(), 0);
  }
  return { engine, skip, committed: rows.some(r => r.result === "committed") };
}

test("#162 default guard defers a 300K suffix even above 48K with known headroom", async t => {
  const { engine, skip, committed } = await batch(t, { tail: 36000 });
  assert.equal(engine.cacheEconomicsActive, true);
  assert.equal(engine.gainGuardReason, "cache-rewrite");
  assert.ok(skip.estimatedSaved > 0 && skip.estimatedRewrite > 300000);
  assert.ok(skip.estimatedRewrite > 100 * skip.estimatedSaved);
  assert.equal(committed, false);
});

test("#162 observed cache promotes unknown bridges only for real completed usage", async t => {
  for (const field of ["cacheReadTokens", "cacheWriteTokens"]) {
    const args = { provider: "custom", usage: { [field]: 10 } };
    const { engine, skip } = await batch(t, args);
    assert.equal(engine.engine, "cloud");
    assert.equal(engine.source, "observed-cache");
    assert.equal(engine.cacheEconomicsActive, true);
    assert.ok(skip);
    const local = await batch(t, { ...args, interrupted: true });
    assert.equal(local.engine.cacheEconomicsActive, false);
  }
  assert.equal((await batch(t, { provider: "custom", usage: { cacheReadTokens: 0 } })).engine.engine, "local");
});

test("#162 explicit floor including zero and pressure take precedence over automatic deferral", async t => {
  for (const config of [{ turnEndMinGain: 0 }, { turnEndMinGain: 1 }]) {
    assert.ok((await batch(t, { config })).committed);
  }
  assert.ok((await batch(t, { config: { turnEndMinGain: 2000 } })).skip);
  // Pressure inside the budget lifts deferral. At or above the host
  // limit the adaptive L2 gate leaves the operation to native compaction.
  const near = await batch(t, { config: { thresholdRatio: 0.105 } });
  assert.ok(near.committed);
  assert.ok((await batch(t, { window: 85000 })).above);
  assert.ok((await batch(t, { config: { thresholdRatio: 0.08 } })).above);
});

test("#162 without a route budget only non-urgent cached turns defer", async t => {
  const small = { window: null, prior: 3000, tail: 2600, growth: 4000 };
  const { skip } = await batch(t, small);
  assert.ok(skip && skip.totalTokens < 48000);
  assert.ok((await batch(t, { window: null })).committed);
  assert.ok((await batch(t, { ...small, provider: "custom", usage: { cacheWriteTokens: 1 } })).skip);
  const forced = await batch(t, { ...small, config: { engineMode: "local" } });
  assert.equal(forced.engine.maxRewriteRatio, 0);
});

test("#162 rewrite ratio guard still defers when residual tail >= chunkMin causes priceOpening to return null", async t => {
  const extraAssistant = (x) => {
    const pair = x.nextStep();
    x.append("step/start", pair);
    x.append("assistant/message", {
      ...pair,
      stream: [],
      message: createAssistantMessage({
        source: x.agent.options,
        content: [{ type: "text", text: "intermediate summary\n".repeat(400) }],
      }),
    }, { surfaceOp: "append" });
    x.append("step/end", pair);
  };
  const { engine, skip, committed } = await batch(t, { tail: 36000, extraBetween: extraAssistant });
  assert.equal(engine.maxRewriteRatio, 8);
  assert.ok(skip, "residual tail >= chunkMin must not bypass maxRewriteRatio");
  assert.equal(skip.rewriteBound, true);
  assert.ok(skip.residualBound >= 1000);
  assert.ok(skip.estimatedRewrite > 8 * skip.estimatedSaved);
  assert.equal(committed, false);
});

test("#162 rewrite ratio bound does not veto when residual tail can amortize the rewrite", async t => {
  const largeExtra = (x) => {
    const pair = x.nextStep();
    x.append("step/start", pair);
    x.append("assistant/message", {
      ...pair,
      stream: [],
      message: createAssistantMessage({
        source: x.agent.options,
        content: [{ type: "text", text: "intermediate summary\n".repeat(3000) }],
      }),
    }, { surfaceOp: "append" });
    x.append("step/end", pair);
  };
  const { engine, skip, committed } = await batch(t, { tail: 6500, prior: 1000, extraBetween: largeExtra });
  assert.equal(engine.maxRewriteRatio, 8);
  assert.equal(skip, undefined);
  assert.equal(committed, true);
});

test("#162 cache evidence is confined to the observed route and endpoint", async t => {
  const x = await setup(t);
  delete x.engine.engineFor;
  const a = { provider: "private-a", model: "a", baseURL: "custom+ipc://a" };
  let route = a;
  x.engine.providerRoute = () => route;
  const events = [{ type: "assistant/message", data: { usage: { cacheReadTokens: 12 }, message: { source: a } } }];
  assert.equal(x.engine.engineFor(x.agent, events).source, "observed-cache");
  for (const change of [{ provider: "private-b" }, { model: "b" }, { baseURL: "custom+ipc://b" }]) {
    route = { ...a, ...change };
    assert.equal(x.engine.engineFor(x.agent).engine, "local");
    assert.equal(x.engine.engineFor(x.agent, events).engine, "local");
  }
  route = a;
  assert.equal(x.engine.engineFor(x.agent).source, "observed-cache");
});

test("#162 endpoint-free history cannot borrow the lookup endpoint or override proven usage", async t => {
  const x = await setup(t);
  delete x.engine.engineFor;
  const model = { provider: "private", model: "same" };
  const a = { ...model, baseURL: "custom+ipc://a" }, b = { ...model, baseURL: "custom+ipc://b" };
  const usage = { type: "assistant/message", data: { usage: { cacheReadTokens: 12 }, message: { source: model } } };
  const events = [usage];
  const lookup = route => {
    x.engine.providerRoute = () => route;
    return x.engine.engineFor(x.agent, events);
  };
  const unknown = { engine: "local", source: "unknown" };
  assert.deepEqual(lookup(b), unknown);
  assert.deepEqual(lookup(a), unknown);
  assert.equal(lookup(model).source, "observed-cache");
  events.push({ type: "request/header", data: { header: { config: a } } }, usage);
  assert.deepEqual(lookup(b), unknown);
  assert.equal(lookup(a).source, "observed-cache");
  events.push({ type: "request/header", data: { header: { config: model } } }, usage);
  assert.deepEqual(lookup(b), unknown);
  assert.equal(lookup(a).source, "observed-cache");
});

test("official backups larger than the read limit are refused before rotation", async (t) => {
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  process.env.SPINE_SHADOW_MAX_BYTES = "1024";
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });

  const x = await setup(t, { auto: false });
  const key = "oversize-session";
  const dir = sessionDir(process.env.SPINE_SHADOW_DIR, key);
  mkdirSync(dir, { recursive: true });
  const keeper = join(dir, "cut-1-11111111.txt");
  const official = join(dir, "official-1-aaaaaaaa.txt");
  const sqlite = archiveReady(process.env.SPINE_SHADOW_DIR);
  if (sqlite) archivePut(keeper, "keep");
  else writeFileSync(keeper, "keep");
  const readKeeper = () => sqlite ? archiveRead(keeper)?.toString() : readFileSync(keeper, "utf8");
  assert.equal(readKeeper(), "keep");

  await assert.rejects(
    x.engine.saveShadowBodyAsync("x".repeat(2048), false, official, key, [], {}, { markPendingCut: true }),
    /exceeds read limit/,
  );
  assert.equal(readKeeper(), "keep", "an unreadable official backup must not rotate older backups");
  if (sqlite) assert.equal(archiveStat(official), null);
  assert.equal(existsSync(official), false, "an unreadable official backup must not be published");
});
