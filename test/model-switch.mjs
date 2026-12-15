import assert from "node:assert/strict";
import test from "node:test";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { fixture, runtime } from "./helpers/runtime.mjs";

const old = { provider: "exhausted", model: "old" };
const next = { provider: "available", model: "new" };
const pinned = { provider: "summaries", model: "fixed" };
const pin = { summarizationProvider: pinned.provider, summarizationModel: pinned.model };
const supportsSwitch = typeof BasicCompactionEngine.prototype.compactPressure === "function";

function setup(t, config = {}, { fail = old } = {}) {
  const calls = [];
  const h = runtime(t, { modelTransport: async function* (options) {
    const { provider, model, purpose } = options;
    calls.push({ provider, model });
    assert.equal(purpose, "compaction");
    if (provider === fail?.provider && model === fail?.model) throw new Error("quota exhausted");
    yield { type: "text-delta", index: 0, text: "Completed work and retained the current task." };
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const f = h.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 150000 } }));
  const header = (route) => f.add("request/header", { header: { config: route }, reason: "initial" }, 0, {});
  const select = (route) => f.add("model/selection", route, 0, {});
  header(old);
  const { engine, ctx } = h.engine({ retainTokens: 100, ...config }, "cloud");
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200000 } });
  const agent = { ...f.agent(), options: { ...old } };
  const signal = new AbortController().signal;
  const manual = () => engine.compactNow(agent, signal);
  const request = (route) => ctx.waterfall("agent/request", { agent, signal }, async () => route);
  const pressure = (trigger = "pressure") => engine.compactIfNeeded(agent, trigger, new AbortController().signal);
  return { h, f, header, select, engine, agent, ctx, calls, manual, request, pressure, signal };
}

test("manual compact after a selection never calls the exhausted provider", async t => {
  const { f, select, manual, calls } = setup(t);
  select(next);
  await manual();
  assert.deepEqual(calls, [next]);
  assert.deepEqual(f.session.requestHeader().config, old);
  const summary = f.summaries()[0].data;
  assert.equal(summary.provider, next.provider);
  assert.equal(summary.model, next.model);
});

test("DSH switch check uses the proposed route before request/header is published", { skip: !supportsSwitch }, async t => {
  const { f, request, calls } = setup(t, { auto: true });
  f.add("turn/start", { turn: 2 }, 0, {});
  assert.deepEqual(await request(next), next);
  assert.deepEqual(calls, [next]);
  assert.deepEqual(f.session.requestHeader().config, old);
});

test("switch bypasses the previous provider's pressure failure backoff", async t => {
  const { f, select, pressure, calls } = setup(t);
  f.add("turn/start", { turn: 2 }, 0, {});
  await assert.rejects(pressure(), /quota exhausted/);
  assert.equal(await pressure(), null);
  select(next);
  await pressure();
  assert.deepEqual(calls, [old, next]);
});

test("an explicit summary pair is preserved unless forceCurrentModel is enabled", async t => {
  for (const forceCurrentModel of [false, true]) {
    const { select, manual, calls, engine } = setup(t, { ...pin, forceCurrentModel });
    select(next);
    await manual();
    assert.deepEqual(calls, [forceCurrentModel ? next : pinned]);
    assert.equal(engine.config.summarizationModel, pinned.model);
    assert.equal(Object.hasOwn(engine.config, "forceCurrentModel"), false);
  }
});

test("per-model policy follows the destination, including caps and a cleared pin", async t => {
  const { select, manual, calls, f } = setup(t, {
    ...pin, modelPolicies: [{ ...next, maxTokens: 4096, summarizationProvider: "", summarizationModel: "" }],
  });
  select(next);
  await manual();
  assert.deepEqual(calls, [next]);
  assert.equal(f.summaries()[0].data.maxTokens, 4096);
});

test("switching within a provider works and the last explicit selection wins", async t => {
  const { select, manual, calls } = setup(t);
  const sameProvider = { provider: old.provider, model: "new" };
  select(next);
  select(sameProvider);
  await manual();
  assert.deepEqual(calls, [sameProvider]);
});

test("an already consumed selection cannot overrule a more recent request or stale agent defaults", async t => {
  const { select, header, manual, calls, engine, agent } = setup(t);
  select(next);
  assert.equal(engine.summaryRoute(agent).model, next.model);
  header(next);
  header(pinned);
  await manual();
  assert.deepEqual(calls, [pinned]);
});

test("failed destination does not fall back, replace history or create a summary", async t => {
  const { f, select, manual, calls } = setup(t, {}, { fail: next });
  const nodes = [...f.session.surface.nodes];
  select(next);
  await assert.rejects(manual());
  assert.deepEqual(calls, [next]);
  assert.deepEqual(f.session.surface.nodes, nodes);
  assert.equal(f.summaries().length, 0);
  assert.deepEqual(f.session.requestHeader().config, old);
});

test("new selection survives reopening a session before the first new request", async t => {
  const { f, h, select, manual, agent, calls } = setup(t);
  select(next);
  agent.session = f.session = f.session.constructor.create(f.session.id, JSON.parse(JSON.stringify(f.session.snapshotEvents())));
  h.use(f);
  await manual();
  assert.deepEqual(calls, [next]);
});

test("projection is authoritative for pending and consumed selections", async t => {
  const { engine, ctx, agent, select, manual, calls } = setup(t);
  select(pinned);
  let pending = null;
  ctx.provide("sessionProjections", { stateOf(session, key) {
    assert.equal(session, agent.session);
    assert.equal(key, "modelSelection");
    return { pending };
  } });
  assert.equal(engine.summaryRoute(agent), undefined);
  pending = next;
  await manual();
  assert.deepEqual(calls, [next]);
});

test("invalid or cancelled selections do not contact the old provider", async t => {
  const { engine, select, agent, manual, calls } = setup(t);
  select({ provider: next.provider, model: "" });
  await assert.rejects(manual());
  select(next);
  await assert.rejects(engine.compactNow(agent, AbortSignal.abort()));
  assert.deepEqual(calls, []);
});

test("context overflow uses the selected model immediately", async t => {
  const { f, select, pressure, calls } = setup(t);
  f.add("turn/start", { turn: 2 }, 0, {});
  select(next);
  await pressure("context-overflow");
  assert.deepEqual(calls, [next]);
});

test("a failed new route backs off independently and does not suppress another switch", async t => {
  const { f, select, pressure, calls } = setup(t, {}, { fail: next });
  f.add("turn/start", { turn: 2 }, 0, {});
  select(next);
  await assert.rejects(pressure(), /quota exhausted/);
  assert.equal(await pressure(), null);
  select(pinned);
  await pressure();
  assert.deepEqual(calls, [next, pinned]);
});

test("two concurrent switch checks cannot share an override or mutate the engine", { skip: !supportsSwitch }, async t => {
  const { f, h, engine, ctx, agent, calls, signal } = setup(t, { auto: true, ...pin, forceCurrentModel: true });
  const other = h.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 150000 } }));
  other.add("request/header", { header: { config: old }, reason: "initial" }, 0, {});
  for (const item of [f, other]) item.add("turn/start", { turn: 2 }, 0, {});
  const route = { provider: next.provider, model: "other" };
  const send = (owner, target) => ctx.waterfall("agent/request", { agent: owner, signal }, async () => target);
  await Promise.all([send(agent, next), send({ ...other.agent(), options: old }, route)]);
  assert.equal(calls.length, 2);
  assert.equal(f.summaries()[0].data.model, next.model);
  assert.equal(other.summaries()[0].data.model, route.model);
  assert.equal(engine.config.summarizationModel, pinned.model);
  assert.equal(engine.summaryRoute(agent).model, old.model);
});

test("stand-down also guards the model switch hook", { skip: !supportsSwitch }, async t => {
  const { f, request, engine, calls } = setup(t, { auto: true });
  f.add("turn/start", { turn: 2 }, 0, {});
  engine.standDown = () => true;
  assert.deepEqual(await request(next), next);
  assert.deepEqual(calls, []);
});

test("failed switch preserves host error and releases the proposed route", { skip: !supportsSwitch }, async t => {
  const { f, request, agent, engine, calls } = setup(t, { auto: true }, { fail: next });
  f.add("turn/start", { turn: 2 }, 0, {});
  const nodes = [...f.session.surface.nodes];
  await assert.rejects(request(next), { code: "MODEL_SWITCH_COMPACTION_FAILED" });
  assert.deepEqual(f.session.surface.nodes, nodes);
  assert.equal(engine.summaryRoute(agent), undefined);
  assert.deepEqual(calls, [next]);
  await request(pinned);
  assert.deepEqual(calls, [next, pinned]);
});

test("ordinary low pressure adds no projection or transcript reads over stock", async t => {
  const { f, ctx, engine, agent, pressure, signal } = setup(t);
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 } });
  ctx.provide("sessionProjections", { stateOf() { assert.fail("unexpected projection read"); } });
  const reads = t.mock.method(f.session, "eventAt");
  assert.equal(await BasicCompactionEngine.prototype.compactIfNeeded.call(engine, agent, "pressure", signal), null);
  const stockReads = reads.mock.callCount();
  reads.mock.resetCalls();
  assert.equal(await pressure(), null);
  assert.equal(reads.mock.callCount(), stockReads);
});

test("DSH AgentModel selects the new route before the first new header", { skip: !supportsSwitch }, async t => {
  const { AgentModel, modelSelectionProjectionDefinition: projection } = await import("@deepseek-ai/dsh-agent");
  const { ctx, f, agent, manual, calls } = setup(t);
  ctx.provide("sessionProjections", { stateOf() { assert.fail("used deprecated projection reader"); } });
  const read = () => f.session.snapshotEvents().reduce(projection.apply, projection.init());
  agent.model = new AgentModel(read, f.session, agent.options);
  assert.deepEqual(agent.model.current(), old);
  agent.model.select(next);
  assert.deepEqual(agent.model.current(), next);
  await manual();
  assert.deepEqual(calls, [next]);
  assert.deepEqual(read().pending, next);
  assert.deepEqual(f.session.requestHeader().config, old);
});

test("adapter-default effort retires a pending route in headless recovery", async t => {
  const { select, header, f, manual, calls } = setup(t);
  select(next);
  f.add("request/header", { header: { config: { ...next, reasoningEffort: "high" },
    adapterDefaults: { reasoningEffort: true } }, reason: "initial" }, 0, {});
  header(pinned);
  await manual();
  assert.deepEqual(calls, [pinned]);
});
