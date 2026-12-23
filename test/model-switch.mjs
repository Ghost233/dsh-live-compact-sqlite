import assert from "node:assert/strict";
import nodeTest from "node:test";
import { pathToFileURL } from "node:url";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { createUserMessage, createAssistantMessage, createToolResultMessage } from "@deepseek-ai/dsh-llm";

// The 0.3 suite imports only registerSwitch101. Its host has a different
// Session API, so load and register the 0.2 fixtures only at this entry point.
const direct = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const { fixture, runtime } = direct ? await import("./helpers/runtime.mjs") : {};
const test = (...args) => { if (direct) nodeTest(...args); };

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

if (direct && !supportsSwitch) {
  nodeTest("#101 legacy host keeps its own pressure loop and region dispatch", async t => {
    const { f, engine, calls, pressure } = setup(t, {}, { fail: null });
    f.add("turn/start", { turn: 2 }, 0, {});
    const region = t.mock.method(engine, "compactRegion");
    const result = await pressure();
    assert.equal(region.mock.callCount(), 1);
    assert.equal(result.compactionId, f.summaries()[0].data.compactionId);
    assert.deepEqual(calls, [old]);
  });
} else if (direct) {
  registerSwitch101((t, config) => {
    const x = setup(t, config, { fail: null });
    const request = async (target, signal) => {
      assert.deepEqual(await x.ctx.waterfall("agent/request", { agent: x.agent, signal }, async () => target), target);
    };
    return { ...x, old, next, request, session: x.f.session };
  });
}

// Run identical assertions through the actual 0.2.2 request hook and 0.3 pre-step hook.
// Only request accounting and provider I/O are synthetic. The host selects ranges,
// frames summaries, writes checkpoints, retries and wraps the switch error.
export function registerSwitch101(host) {
  async function scenario(t, { fixed = 41_800, history = 70_000, retained = 0, config = {},
    explicit = true, onStream } = {}) {
    const { engine, session, ctx, agent, old, next, request } = await host(t, {
      auto: true, retainTokens: retained ? 4096 : 100, headroomTokens: 65_536, compactionRetries: 1, ...config,
    });
    const cap = explicit ? { maxTokens: 100_000 } : {};
    const previous = { ...old, ...cap };
    const target = { ...next, ...cap };
    const controller = new AbortController();
    const { signal } = controller;
    const add = (type, data) => session.append(type, data, { surfaceOp: "append" }).seq;
    const user = text => add("user/message", createUserMessage({
      content: [{ type: "text", text }], source: { kind: "user" },
    }));
    session.append("request/header", { header: { config: previous }, reason: "initial" });
    session.append("turn/start", { turn: 18 });
    user("Earlier context");
    // The 0.4 range selector requires an answered prefix.
    if (engine.config.maxPressureFailures != null) add("assistant/message", {
      turn: 18, step: 0, stream: [], message: createAssistantMessage({
        content: [{ type: "text", text: "Prior context received." }], source: old,
      }),
    });
    const [system, ...prefix] = session.surface.nodes;
    assert.equal(session.eventAt(system).type, "system/message");
    const prices = new Map(prefix.map(seq => [seq, 10]));
    prices.set(prefix[0], history - (prefix.length - 1) * 10);
    prices.set(system, fixed - 20_000);
    const pair = [];
    if (retained) {
      pair.push(add("assistant/message", { turn: 18, step: 1, stream: [], message: createAssistantMessage({
        content: [{ type: "tool-call", id: "retained", name: "shell", arguments: "{}" }], source: old,
      }) }));
      pair.push(add("tool/result", { turn: 18, message: createToolResultMessage({
        callId: "retained", content: [{ type: "text", text: "tool output" }], isError: false,
      }) }));
      prices.set(pair[0], 100);
      prices.set(pair[1], retained - 100);
    }
    // DSH always leaves the newest node outside the range, even at retainTokens=0.
    const tail = user("Continue the task");
    prices.set(tail, 100);
    const calls = [], decisions = [], costs = [], warnings = [], infos = [];
    const events = type => session.snapshotEvents().filter(e => e.type === type);
    const meter = ctx.tokenMeter;
    meter.estimateMessage = message => message.source?.kind === "compact-checkpoint" ? 19_900 : 100;
    meter.measure = (current, header) => {
      const nodes = current.surface.nodes.map(seq => {
        const tokens = prices.get(seq) ?? 19_900;
        return { seq, tokens, heuristicTokens: tokens };
      });
      const totalTokens = nodes.reduce((sum, node) => sum + node.tokens, 20_000); // tool schemas
      if (header?.config?.model === next.model) costs.push(totalTokens);
      return { nodes, surfaceTokens: totalTokens - 20_000, totalTokens, totalHeuristicTokens: totalTokens };
    };
    ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200_000 },
      defaultMaxTokens: explicit ? 40_000 : 100_000 });
    ctx.llm.stream = async function* (options) {
      calls.push(options);
      onStream?.({ controller, calls, prices, prefix });
      yield { type: "text-delta", index: 0, text: "Earlier work completed." };
      yield { type: "finish", reason: { kind: "stop" } };
    };
    ctx.logger.warn = line => warnings.push(line);
    ctx.logger.info = line => infos.push(line);
    const record = engine.recordDecision.bind(engine);
    engine.recordDecision = (state, decision) => {
      if (decision.phase === "official-compaction" && decision.trigger === "model-switch") decisions.push(decision);
      return record(state, decision);
    };
    const pressure = t.mock.method(engine, "compactPressure");
    const run = async (turn = 18) => {
      const before = pressure.mock.callCount();
      await request(target, signal, turn);
      assert.equal(pressure.mock.callCount(), before + 1);
      const call = pressure.mock.calls.at(-1);
      assert.equal(call.arguments[3], true);
      assert.deepEqual(call.arguments[1].config, target);
      assert.deepEqual(session.requestHeader().config, previous);
      return call.result;
    };
    function counts(attempts, summaries) {
      assert.equal(calls.length, attempts, "summary streams");
      assert.equal(events("compaction/start").length, attempts, "starts");
      assert.equal(events("compaction/end").length, attempts, "ends");
      assert.equal(events("compaction/summary").length, summaries, "committed summaries");
    }
    function accepted(totalTokens) {
      assert.equal(costs.at(-1), totalTokens);
      const { result, totalTokens: total, messageBudgetTokens: budget } = decisions.at(-1);
      assert.deepEqual([result, total, budget], ["accepted-within-budget", totalTokens, 100_000]);
      assert.ok(infos.some(line => line.includes(String(totalTokens)) && line.includes("100000")));
    }
    return { engine, ctx, session, agent, events, prefix, pair, tail, run, signal, controller, calls, previous, target,
      decisions, warnings, costs, counts, accepted };
  }

  nodeTest("#101 Turn 18 commits once above 34,464, Turn 19 skips a lone checkpoint", async t => {
    const x = await scenario(t);
    const result = await x.run();
    assert.deepEqual(result.shadowedSeqs, x.prefix);
    assert.equal(result.compactionId, x.events("compaction/summary")[0].data.compactionId);
    x.counts(1, 1);
    x.accepted(61_800);
    const [, checkpoint, tail] = x.session.surface.nodes;
    assert.equal(x.session.eventAt(checkpoint).data.source.kind, "compact-checkpoint");
    assert.equal(tail, x.tail);
    x.session.append("turn/end", { turn: 18 });
    x.session.append("turn/start", { turn: 19 });
    assert.equal(await x.run(19), null);
    x.counts(1, 1);
    assert.equal(x.decisions.length, 2);
    x.accepted(61_800);
  });

  nodeTest("#101 non-shrinking multi-node summary is harmless inside the adapter default budget", async t => {
    const x = await scenario(t, { history: 19_900, explicit: false });
    const before = [...x.session.surface.nodes];
    assert.equal(await x.run(), null);
    x.counts(1, 0);
    assert.deepEqual(x.session.surface.nodes, before);
    assert.match(JSON.stringify(x.events("compaction/end")[0].data.error), /summary is not smaller/);
    x.accepted(61_800);
  });

  nodeTest("#101 exhausted retry budget preserves the last successful result", async t => {
    const x = await scenario(t, { config: { compactionRetries: 0 } });
    assert.deepEqual((await x.run()).shadowedSeqs, x.prefix);
    x.counts(1, 1);
    x.accepted(61_800);
  });

  nodeTest("#101 no safe range below the hard budget needs no summary", async t => {
    const x = await scenario(t, { history: 1000, config: { retainTokens: 4096 } });
    assert.equal(await x.run(), null);
    x.counts(0, 0);
    x.accepted(42_900);
  });

  nodeTest("#101 one tighter range merges the checkpoint and retained tool pair, preserving the newest node", async t => {
    const x = await scenario(t, { retained: 39_000 });
    const result = await x.run();
    x.counts(2, 2);
    assert.ok(x.costs.includes(100_800));
    const [first, second] = x.events("compaction/summary");
    assert.deepEqual(first.data.shadowedSeqs, x.prefix);
    assert.equal(result.compactionId, second.data.compactionId);
    const [checkpoint, ...rest] = result.shadowedSeqs;
    assert.equal(x.session.eventAt(checkpoint).data.source.kind, "compact-checkpoint");
    assert.deepEqual(rest, x.pair);
    assert.equal(x.session.surface.nodes.at(-1), x.tail);
    x.accepted(61_800);
  });

  async function rejected(x, check) {
    await assert.rejects(x.run(), error => {
      assert.equal(error.code, "MODEL_SWITCH_COMPACTION_FAILED");
      check?.(error.cause);
      return true;
    });
    assert.deepEqual(x.session.requestHeader().config, x.previous);
    assert.deepEqual(x.decisions, []);
  }

  for (const [fixed, retained] of [[80_000, 0], [100_100, 39_000]]) {
    nodeTest("#101 hard rejection after " + (retained ? "one tightening" : "reaching exact capacity"), async t => {
      const x = await scenario(t, { fixed, retained });
      await rejected(x);
      assert.equal(x.costs.at(-1), fixed + 20_000);
      x.counts(retained ? 2 : 1, retained ? 2 : 1);
    });
  }

  for (const [attempt, message] of [
    [1, "quota exhausted"],
    [1, "compaction still above threshold after 2 compaction attempts (from provider)"],
    [2, "summary is not smaller than the shadowed content (from provider)"],
  ]) {
    nodeTest("#101 stream error on attempt " + attempt + " stays fatal: " + message, async t => {
      const failure = new Error(message);
      const x = await scenario(t, { history: 40_000, retained: attempt === 2 ? 39_000 : 0,
        onStream({ calls }) { if (calls.length === attempt) throw failure; } });
      await rejected(x, error => assert.equal(error, failure));
      x.counts(attempt, attempt - 1);
    });
  }

  nodeTest("#101 missing target window preserves TargetPressureConfigError", async t => {
    const x = await scenario(t, { history: 40_000 });
    x.ctx.llm.resolveModelInfo = async () => ({});
    await rejected(x, error => assert.equal(error.constructor.name, "TargetPressureConfigError"));
    x.counts(0, 0);
  });

  nodeTest("#101 invalid capacity on recheck preserves the host no-range failure", async t => {
    const x = await scenario(t, { explicit: false, history: 1000, config: { retainTokens: 4096 } });
    for (const bad of [{}, { context: { contextWindow: 200_000 }, defaultMaxTokens: -1 },
      { context: { contextWindow: 200_000 }, defaultMaxTokens: 200_000 }]) {
      let lookups = 0;
      x.ctx.llm.resolveModelInfo = async () => ++lookups === 1
        ? { context: { contextWindow: 200_000 }, defaultMaxTokens: 100_000 } : bad;
      await rejected(x, error => assert.match(error.message, /^no safe compaction range .*threshold 34464/));
      assert.equal(lookups, 2);
    }
    x.counts(0, 0);
  });

  nodeTest("#101 a changed selected span cannot be admitted by the budget check", async t => {
    const x = await scenario(t, { history: 40_000,
      onStream({ prices, prefix }) { prices.set(prefix[0], prices.get(prefix[0]) + 1); } });
    await rejected(x, error => assert.equal(error.constructor.name, "SurfaceChangedError"));
    x.counts(1, 0);
  });

  nodeTest("#101 aborted capacity lookup throws the original reason", async t => {
    const x = await scenario(t, { history: 1000, config: { retainTokens: 4096 } });
    const reason = new Error("cancelled during switch");
    let lookups = 0;
    x.ctx.llm.resolveModelInfo = async () => {
      if (++lookups === 2) x.controller.abort(reason);
      return { context: { contextWindow: 200_000 } };
    };
    await assert.rejects(x.run(), error => error === reason);
    assert.equal(lookups, 2);
    x.counts(0, 0);
    assert.deepEqual(x.decisions, []);
  });

  nodeTest("#101 cancellation wins when the capacity lookup itself rejects", async t => {
    const x = await scenario(t, { history: 1000, config: { retainTokens: 4096 } });
    const reason = new Error("cancelled on budget recheck");
    let lookups = 0;
    x.ctx.llm.resolveModelInfo = async () => {
      if (++lookups === 1) return { context: { contextWindow: 200_000 } };
      x.controller.abort(reason);
      throw new Error("adapter failed");
    };
    await assert.rejects(x.engine.compactPressure(x.agent, { config: x.target }, x.signal, true),
      error => error === reason);
    assert.equal(lookups, 2);
    x.counts(0, 0);
    assert.deepEqual(x.decisions, []);
  });

  nodeTest("#101 cancellation wins over a concurrent failure during tightening", async t => {
    const cancelled = new Error("cancelled while tightening");
    const x = await scenario(t, { retained: 39_000, onStream({ controller, calls }) {
      if (calls.length === 2) {
        controller.abort(cancelled);
        throw new Error("stream failed");
      }
    } });
    // Test the engine directly. The outer host also checks cancellation.
    await assert.rejects(x.engine.compactPressure(x.agent, { config: x.target }, x.signal, true),
      error => error === cancelled);
    x.counts(2, 1);
    assert.deepEqual(x.decisions, []);
  });

  nodeTest("#101 non-shrinking tighter summary preserves the original pressure failure", async t => {
    const x = await scenario(t, { retained: 39_000, config: { compactionRetries: 0 } });
    const estimate = x.ctx.tokenMeter.estimateMessage;
    x.ctx.tokenMeter.estimateMessage = message =>
      x.calls.length === 2 && message.source?.kind === "compact-checkpoint" ? 60_000 : estimate(message);
    await rejected(x, error => assert.match(error.message, x.engine.config.maxPressureFailures == null
      ? /^compaction still above threshold after 1 / : /^compaction still above threshold \(/));
    x.counts(2, 1);
    assert.match(JSON.stringify(x.events("compaction/end").at(-1).data.error), /summary is not smaller/);
  });

  nodeTest("#101 a live compaction lock is never treated as exhausted pressure", async t => {
    const x = await scenario(t, { history: 40_000 });
    x.session.append("compaction/start", { turn: 18, compactionId: "in-flight" });
    await rejected(x, error => assert.match(error.message, /compaction already in progress/));
    assert.equal(x.calls.length, 0);
  });

  nodeTest("#101 normal pressure stops quietly on a lone checkpoint without switch acceptance", async t => {
    const x = await scenario(t);
    const pressure = () => x.engine.compactIfNeeded(x.agent, "pressure", x.signal);
    if (x.engine.config.maxPressureFailures != null) {
      // 0.4 commits once and reports remaining pressure to its failure counter.
      await assert.rejects(pressure(), /^Error: compaction still above threshold \(61800 /);
      assert.deepEqual(x.events("compaction/summary")[0].data.shadowedSeqs, x.prefix);
    } else assert.deepEqual((await pressure()).shadowedSeqs, x.prefix);
    assert.equal(await pressure(), null);
    await x.ctx.waterfall("agent/pre-step",
      { agent: x.agent, signal: x.signal, modelSelection: x.previous, turn: 18, step: 2 }, async () => ({ kind: "enter" }));
    x.counts(1, 1);
    assert.deepEqual(x.decisions, []);
    assert.ok(!x.warnings.some(line => line.includes("step compaction failed")));
  });

  nodeTest("#101 a lone Spine checkpoint remains eligible for pressure compaction", async t => {
    const x = await scenario(t);
    const card = x.session.append("user/message", createUserMessage({
      content: [{ type: "text", text: "Spine extract." }],
      source: { kind: "spine-checkpoint", compactionId: "local" },
    }), {
      surfaceOp: { op: "replace", startSeq: x.prefix[0], endSeq: x.prefix.at(-1) },
      sourceEventSeqs: x.prefix,
    });
    x.ctx.tokenMeter.estimateMessage = () => 100;
    if (x.engine.config.maxPressureFailures != null) {
      // 0.4 leaves an unanswered user card alone.
      assert.equal(await x.run(), null);
      assert.ok(x.session.surface.nodes.includes(card.seq));
      return x.counts(0, 0);
    }
    assert.deepEqual((await x.run()).shadowedSeqs, [card.seq]);
    x.counts(1, 1);
  });

  for (const trigger of ["compactNow", "context-overflow", "compactRegion"]) {
    nodeTest("#101 " + trigger + " can still compact a lone official checkpoint outside pressure", async t => {
      const x = await scenario(t);
      await x.run();
      const checkpoint = x.session.surface.nodes[1];
      x.ctx.tokenMeter.estimateMessage = () => 100;
      let result;
      if (trigger === "compactNow") {
        x.session.append("turn/end", { turn: 18 });
        result = await x.engine.compactNow(x.agent, x.signal);
      } else if (trigger === "compactRegion") {
        // Reuse the actual operation signal to detect context leaks after finally.
        result = await x.engine.compactRegion(checkpoint, checkpoint, x.agent, x.calls[0].signal);
      } else {
        result = await x.engine.compactIfNeeded(x.agent, trigger, x.signal);
      }
      if (trigger !== "compactRegion" && x.engine.config.maxPressureFailures != null) {
        assert.equal(result, null);
        assert.ok(x.session.surface.nodes.includes(checkpoint));
        return x.counts(1, 1);
      }
      assert.deepEqual(result.shadowedSeqs, [checkpoint]);
      assert.deepEqual([x.calls[1].provider, x.calls[1].model], [x.previous.provider, x.previous.model]);
      x.counts(2, 2);
      assert.equal(x.decisions.length, 1);
    });
  }
}
