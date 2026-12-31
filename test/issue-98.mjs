import Entry from "../shell.js";
import { TokenMeter } from "@deepseek-ai/dsh-token-meter";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Context, Service } from "@deepseek-ai/cordis";
import { SessionStore, Session } from "@deepseek-ai/dsh-session-store";
import { buildSessionHeader } from "@deepseek-ai/dsh-session";
import { ArraySessionData, SessionDataService } from "@deepseek-ai/dsh-session-data";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { createRuntimeResolution, evaluatePluginCompatibility, PluginPackages } from "@deepseek-ai/dsh-app-boot";
import { createUserMessage, createAssistantMessage, createToolResultMessage } from "@deepseek-ai/dsh-llm";
import { join } from "node:path";
import Spine, { selectNewestChunk, isCheckpoint } from "../index.js";
import { tmpdir } from "node:os";
import { registerSwitch101 } from "./model-switch.mjs";
const old = { provider: "oldprovider", model: "oldmodel" },
  next = { provider: "newprovider", model: "newmodel" };
// Standalone DSH 0.3 gate. No provider discovery or credentials.
const dir = fs.mkdtempSync(join(tmpdir(), "lc98-"));
for (const key of Object.keys(process.env)) if (key.startsWith("SPINE_")) delete process.env[key];
process.env.SPINE_SHADOW_DIR = dir;
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let i = 0;
async function setup(t, config = {}, Engine = Spine) {
  const ctx = new Context();
  t.after(async () => ctx.fiber.dispose());
  ctx.logger = {
    info() {},
    warn() {},
    debug() {},
    error(...s) {
      console.error("error", ...s);
    },
  };
  const data = new SessionDataService(ctx);
  new SessionStore(ctx);
  new SessionProjectionRegistry(ctx);
  const prompt = new SystemPrompt(ctx, SystemPrompt.Config({
    includeRuntimeContext: false,
    includeHarnessIdentity: true,
    personaPrefix: "",
    personaSuffix: "",
  }));
  await prompt[Service.init]();
  await new Promise((r) => setImmediate(r));
  const session = Session.fromData(
    new ArraySessionData(
      { header: buildSessionHeader("test" + ++i), events: [], inheritedEventCount: 0 },
      data,
    ),
    { mode: "create" },
  );
  const price = new Map(),
    calls = [],
    guards = [];
  const meter = new TokenMeter(ctx.isolate("tokenMeter"));
  await meter[Service.init]();
  const measure = () => {
    const nodes = session.surface.nodes.map((seq) => ({
      seq,
      tokens: price.get(seq) ?? 200,
      heuristicTokens: price.get(seq) ?? 200,
    }));
    const totalTokens = nodes.reduce((s, n) => s + n.tokens, 0);
    return { nodes, surfaceTokens: totalTokens, totalTokens, totalHeuristicTokens: totalTokens };
  };
  ctx.provide("tokenMeter", { measure, estimateMessage: (m) => meter.estimateMessage(m) });
  ctx.sessions.flush = async () => {};
  const llm = {
    async resolveModelInfo() {
      return { context: { contextWindow: 200000 } };
    },
    async *stream(options) {
      calls.push([options.provider, options.model]);
      yield { type: "text-delta", index: 0, text: "Summary of a completed task." };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  if (Engine) ctx.llm = llm;
  else ctx.provide("llm", llm);
  if (Engine) ctx.provide("toolResultPruner", {
    pruneContent() { return null; },
    pruneSession() {
      guards.push(Boolean(ctx.get("toolResultPruner").pruneSession.__spineGuarded));
    },
  });
  const engine = Engine && new Engine(ctx.isolate("compaction"), { auto: false, retainTokens: 100, ...config });
  if (engine) {
    await engine.answeredRoute;
    engine.engineFor = () => ({ engine: "cloud", source: "fixture" });
  }
  const agent = { session, options: old, model: { current: () => undefined }, runMaintenance: (fn) => fn(new AbortController().signal) };
  const signal = new AbortController().signal;
  function add(type, body, cost = 30, opts = { surfaceOp: "append" }) {
    const e = session.append(type, body, opts);
    price.set(e.seq, cost);
    return e.seq;
  }
  const sys = async () => {
    const updates = (await prompt.assemble({ session })).systemUpdates(false);
    for (const u of updates) add("system/message", { message: u.message }, 90, u.intent);
    return updates;
  };
  let step = 0;
  const round = (id, size = 3000) => {
    step++;
    add("step/start", { turn: 1, step }, 0, {});
    add("assistant/message", {
      step,
      turn: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: "tool-call", id, name: "shell", arguments: '{"command":"pwd"}' }],
        source: old,
      }),
    });
    add(
      "tool/result",
      {
        turn: 1,
        message: createToolResultMessage({
          callId: id,
          content: [{ type: "text", text: "INFO ok\n".repeat(400) }],
          isError: false,
        }),
      },
      size,
    );
    add("step/end", { turn: 1, step }, 0, {});
  };
  add("turn/start", { turn: 1 }, 0, {});
  await sys();
  add(
    "user/message",
    createUserMessage({ content: [{ type: "text", text: "test request" }], source: { kind: "user" } }),
    80,
  );
  add("request/header", { header: { config: old }, reason: "initial" }, 0, {});
  return {
    data,
    meter,
    ctx,
    engine,
    session,
    prompt,
    sys,
    price,
    add,
    round,
    agent,
    signal,
    measure,
    calls,
    guards,
  };
}

test("L3 uses Agent Loop markers after DSH has cached the profile LLM import", async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(dir, "profile-markers-")));
  const host = join(home, "host"), profileDir = join(home, "profiles", "web");
  const loop = "@deepseek-ai/dsh-agent-loop", llm = "@deepseek-ai/dsh-llm";
  const plugin = join(profileDir, "node_modules", "dsh-live-compact");
  function manifest(folder, name, dependencies = {}) {
    fs.mkdirSync(folder, { recursive: true });
    const path = join(folder, "package.json");
    fs.writeFileSync(path, JSON.stringify({ name, type: "module", main: "index.js", dependencies }));
    return path;
  }
  const installAnchor = manifest(host, "host", { [loop]: "*" });
  const loopDir = join(host, "node_modules", loop);
  manifest(loopDir, loop, { [llm]: "*" });
  manifest(profileDir, "profile");
  manifest(plugin, "dsh-live-compact");
  for (const parent of [loopDir, plugin]) {
    const peer = join(parent, "node_modules", llm);
    manifest(peer, llm);
    fs.writeFileSync(join(peer, "index.js"),
      "export function isAgentLoopRequest() {} export function markAgentLoopRequest() {}");
  }
  fs.writeFileSync(join(loopDir, "index.js"), `export * from "${llm}";`);
  fs.copyFileSync(new URL("../adapter.js", import.meta.url), join(plugin, "adapter.js"));
  const profile = { dir: profileDir, name: "web", layers: [], patches: [], skippedBundles: [] };
  const resolution = await createRuntimeResolution({ home, installAnchor, profile });
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const packages = new PluginPackages(ctx, { resolution });
  const hostLlm = await import(pathToFileURL(join(loopDir, "index.js")));
  const adapter = await import(pathToFileURL(join(plugin, "adapter.js")));
  const local = await adapter.loadLlm();
  assert.notEqual(local.isAgentLoopRequest, hostLlm.isAgentLoopRequest);
  const markers = adapter.agentLoopMarkers(packages, local);
  assert.equal(markers.isAgentLoopRequest, hostLlm.isAgentLoopRequest);
  assert.equal(markers.markAgentLoopRequest, hostLlm.markAgentLoopRequest);
  assert.equal(await adapter.loadLlm(), local);
});

test("DSH version gate accepts the 0.4.x track and rejects unsupported lines", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)));
  assert.equal(pkg.engines.dsh, ">=0.2.0-rc.2 <0.3.0-0 || 0.2.2-rc.1 || >=0.3.0-rc.2 <=0.3.0 || >=0.4.0-alpha.1 <0.5.0-0 || >=0.4.1-alpha.1 <0.5.0-0");
  for (const v of ["0.2.0-rc.2", "0.2.2-rc.1", "0.3.0-rc.2", "0.3.0-rc.3", "0.3.0-rc.4", "0.3.0-rc.5", "0.3.0",
    "0.4.0-alpha.1", "0.4.0-rc.1", "0.4.0", "0.4.1-alpha.1", "0.4.1-alpha.2", "0.4.1", "0.4.2-alpha.1", "0.4.2"])
    assert.equal(evaluatePluginCompatibility(pkg, {}, v), undefined, v);
  for (const v of ["0.1.9", "0.3.0-alpha.1", "0.3.0-rc.1", "0.3.1-rc.1", "0.3.1", "0.4.0-alpha.0",
    "0.5.0-alpha.1", "0.5.0"])
    assert.ok(evaluatePluginCompatibility(pkg, {}, v), v);
  for (const name of ["compaction", "compaction-basic", "llm"])
    assert.equal(pkg.peerDependencies["@deepseek-ai/dsh-" + name], pkg.engines.dsh);
});

registerSwitch101(async (t, config) => {
  const retain = BasicCompactionEngine.Config.dict.retainTail ? { retainTail: true } : {};
  // #101 needs a 34,464 pressure line below the 100k hard budget.
  // RC no longer counts the 100k output reservation towards that line.
  const boundary = usesWindowPressure() ? { thresholdRatio: 34464 / 200000 } : {};
  const x = await setup(t, { ...retain, ...boundary, ...config });
  x.add("turn/end", { turn: 1 }, 0, {});
  const request = async (target, signal, turn) => {
    const decision = await x.ctx.waterfall("agent/pre-step",
      { agent: x.agent, signal, modelSelection: target, turn, step: 1 }, async () => ({ kind: "enter" }));
    assert.deepEqual(decision, { kind: "enter" });
  };
  return { ...x, old, next, request };
});

function history(x) {
  // 0.4 also validates this synthetic price against the 200k summary window.
  x.round("large", BasicCompactionEngine.Config.dict.minSummaryTokens ? 145000 : 210000);
  for (let n = 0; n < 4; n++) x.round("r" + n, 200);
  x.add("turn/end", { turn: 1 }, 0, {});
}
function capture(x) {
  for (const ev of x.session.snapshotEvents()) {
    x.engine.noteEvent(x.session, ev);
    if (ev.type === "tool/result") x.engine.captureOne(x.session, ev);
  }
  x.engine.captureSession(x.session);
}
const pin = { summarizationProvider: "summaryroute", summarizationModel: "dedicated" };
const dedicated = { provider: "summaryroute", model: "dedicated" };
async function pressureFixture(t, config) {
  // Keep the five-failure plugin backoff scenario below the 0.4 host pause.
  const pause = BasicCompactionEngine.Config.dict.maxPressureFailures ? { maxPressureFailures: 6 } : {};
  const x = await setup(t, { auto: true, ...pause, ...config });
  history(x);
  x.add("turn/start", { turn: 2 }, 0, {});
  const warnings = [];
  const failure = new Error("fixture pressure failure");
  x.ctx.logger.warn = line => warnings.push(line);
  x.ctx.llm.stream = async function* ({ provider, model }) {
    x.calls.push([provider, model]);
    if (x.calls.length < 6) throw failure;
    yield { type: "text-delta", index: 0, text: "Recovered the summary." };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const { engine } = x;
  engine.listedProviders = () => [old, next, dedicated].map(({ provider, model }) => ({
    id: provider, visibleModels: [model], baseURL: `https://${provider}.invalid/v1`,
  }));
  engine.providerLayers = engine.configurableProviders = engine.catalogProviders = () => [];
  engine.profilePatchText = () => "";
  return { ...x, warnings, failure };
}

if (BasicCompactionEngine.Config.dict.maxPressureFailures) {
  test("0.4 pauses the summary after three failures even when plugin backoff expires", async t => {
    const x = await pressureFixture(t, { maxPressureFailures: 3 });
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const pressure = () => x.engine.compactIfNeeded(x.agent, "pressure", x.signal);
    for (let n = 0; n < 3; n++) {
      await assert.rejects(pressure(), error => error === x.failure);
      now += 30_001;
    }
    assert.equal(await pressure(), null);
    assert.equal(x.calls.length, 3);
  });
}

for (const [name, config, want, change] of [
  ["ordinary", {}, old],
  ["new header", {}, next, "before"],
  ["global", pin, dedicated],
  ["policy", { modelPolicies: [{ ...old, ...pin }] }, dedicated],
  ["new header + global", pin, dedicated, "before"],
  ["new header + policy", { modelPolicies: [{ ...next, ...pin }] }, dedicated, "before"],
  ["policy clears global", { ...pin, modelPolicies: [
    { ...next, summarizationProvider: "", summarizationModel: "" },
  ] }, next, "before"],
  ["force current", { ...pin, forceCurrentModel: true }, next, "before"],
  ["shared global after failure", pin, dedicated, "after"],
]) {
  test("0.3 pressure route: " + name, async t => {
    const x = await pressureFixture(t, config);
    const { engine, agent, calls, failure, warnings } = x;
    const projection = await engine.answeredRoute;
    const changeHeader = () => {
      x.add("request/header", { header: { config: next }, reason: "initial" }, 0, {});
      assert.deepEqual(projection.stateOf(x.session), old);
    };
    if (change === "before") changeHeader();
    const compact = () => engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
    const state = engine.stateFor(agent);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (let attempt = 1; attempt <= 5; attempt++) {
      await assert.rejects(compact, error => error === failure);
      assert.deepEqual(calls.at(-1), [want.provider, want.model]);
      const { provider, model, baseURL, until, consecutiveFailures } = state.officialPressureBackoff;
      assert.deepEqual({ provider, model }, want);
      assert.equal(baseURL, `https://${want.provider}.invalid/v1`);
      assert.equal(until, now + 30_000);
      assert.equal(consecutiveFailures, attempt);
      assert.equal(warnings.filter(line => line.includes("3 consecutive")).length, attempt < 3 ? 0 : 1);
      if (attempt === 1 && change === "after") changeHeader();
      now += 29_999;
      assert.equal(await compact(), null);
      assert.equal(calls.length, attempt);
      now++;
    }
    assert.ok(await compact());
    assert.equal(calls.length, 6);
    assert.deepEqual(calls.at(-1), [want.provider, want.model]);
    assert.equal(state.officialPressureBackoff.consecutiveFailures, 0);
  });
}

test("0.3 pressure route: delay expires while awaiting the answered route", async t => {
  const x = await pressureFixture(t, pin);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const compact = () => x.engine.compactIfNeeded(x.agent, "pressure", x.signal);
  await assert.rejects(compact, error => error === x.failure);
  now += 29_999;
  const pending = compact();
  now++;
  await assert.rejects(pending, error => error === x.failure);
  assert.equal(x.calls.length, 2);
});

test("0.3 pressure route: a different target or replacement immediately permits a retry", async t => {
  const x = await pressureFixture(t, { modelPolicies: [{ ...old, ...pin }] });
  const fail = () => assert.rejects(x.engine.compactIfNeeded(x.agent, "pressure", x.signal),
    error => error === x.failure);
  await fail();
  x.add("request/header", { header: { config: next }, reason: "initial" }, 0, {});
  await fail();
  const user = x.session.snapshotEvents().find(e => e.type === "user/message");
  x.add("user/message", user.data, 80, {
    surfaceOp: { op: "replace", startSeq: user.seq, endSeq: user.seq }, sourceEventSeqs: [user.seq],
  });
  await fail();
  assert.deepEqual(x.calls, [[dedicated.provider, dedicated.model], [next.provider, next.model], [next.provider, next.model]]);
  assert.equal(x.engine.stateFor(x.agent).officialPressureBackoff.consecutiveFailures, 1);
});

for (const [name, config, want] of [
  ["default", {}, next],
  ["force", { ...pin, forceCurrentModel: true }, next],
  ["pinned", pin, dedicated],
  ["per-model", { modelPolicies: [{ ...next, ...pin, maxTokens: 4096 }] }, dedicated],
]) {
  test("0.3 pre-step switch: " + name, async (t) => {
    const x = await setup(t, { auto: true, ...config });
    history(x);
    x.add("turn/start", { turn: 2 }, 0, {});
    let continued = false;
    await x.ctx.waterfall(
      "agent/pre-step",
      { agent: x.agent, signal: x.signal, modelSelection: next, turn: 2, step: 1 },
      async () => {
        continued = true;
        return { kind: "enter" };
      },
    );
    assert.ok(continued);
    assert.deepEqual(x.session.requestHeader().config, old);
    assert.deepEqual(x.calls, [[want.provider, want.model]]);
    assert.equal(x.ctx.get("toolResultPruner").pruneSession.__spineGuarded, true);
    assert.deepEqual(x.guards, [], "missing backup must prevent pruning");
    const summary = x.session.snapshotEvents().find((e) => e.type === "compaction/summary");
    assert.ok(summary);
    if (name === "per-model") assert.equal(summary.data.maxTokens, 4096);
    assert.equal(x.prompt.admission.stateOf(x.session).needsRebuild, true);
  });
}
test("host pressure with valid backups respects the host pruning policy", async (t) => {
  const x = await setup(t);
  history(x);
  capture(x);
  x.add("turn/start", { turn: 2 }, 0, {});
  await x.engine.compactPressure(x.agent, { config: next }, x.signal, true);
  assert.deepEqual(x.guards, usesWindowPressure() ? [] : [true]);
  assert.deepEqual(x.calls, [[next.provider, next.model]]);
});
for (const kind of ["manual", "updated-header", "same-provider", "quota", "small-window", "missing-window"]) {
  test("0.3 summary: " + kind, async (t) => {
    const x = await setup(t, kind === "manual" ? { ...pin, forceCurrentModel: true } : {});
    history(x);
    const target = kind === "same-provider" ? { ...next, provider: old.provider } : next;
    if (kind === "updated-header")
      x.add("request/header", { header: { config: target }, reason: "initial" }, 0, {});
    else x.agent.model = { current: () => target };
    const original = x.ctx.llm.stream;
    x.ctx.llm.stream = async function* (o) {
      if (o.model === old.model) throw new Error("old provider exhausted");
      if (kind === "quota") {
        x.calls.push([o.provider, o.model]);
        throw Error("destination exhausted");
      }
      yield* original(o);
    };
    if (kind === "small-window" || kind === "missing-window")
      x.ctx.llm.resolveModelInfo = async () =>
        kind === "small-window" ? { context: { contextWindow: 1024 } } : {};
    const call = () => x.engine.compactNow(x.agent, x.signal);
    const before = [...x.session.surface.nodes];
    if (["small-window", "missing-window", "quota"].includes(kind)) {
      await assert.rejects(call, (e) =>
        /context window|destination exhausted/.test(e.cause?.message ?? e.message),
      );
      assert.deepEqual(x.session.surface.nodes, before);
      assert.ok(!x.session.snapshotEvents().some((e) => e.type === "compaction/summary"));
      assert.deepEqual(x.calls, kind === "quota" ? [[target.provider, target.model]] : []);
    } else {
      await call();
      assert.deepEqual(x.calls, [[target.provider, target.model]]);
    }
  });
}
test("0.3 system messages are a hard floor at selection and commit", async (t) => {
  const x = await setup(t);
  x.round("a");
  x.round("b");
  x.prompt.section({ name: "dynamic", order: 2000, text: "additional context" });
  await x.sys();
  const mid = x.session.surface.nodes.at(-1);
  for (let n = 0; n < 8; n++) x.round("r" + n, 2300);
  for (const engine of ["cloud", "local"]) {
    const chunk = selectNewestChunk(x.session, x.measure(), "test", {
      engine,
      drain: true,
      totalTokens: 65000,
    });
    assert.ok(chunk && chunk.start > mid);
    await assert.rejects(
      () => x.engine.commitSelectedSpan(x.agent, { ...chunk, start: mid }, x.signal),
      /system boundary/,
    );
  }
});
for (const dynamic of [true, false])
  test("prompt " + dynamic, async (t) => {
    // Price the same admitted batch with and without the dynamic prompt.
    const x = await setup(t, { minTokens: 48000 });
    x.round("a", 800);
    x.round("b", 800);
    const head = x.session.surface.nodes[0];
    if (dynamic) {
      x.prompt.section({ name: "dynamic", order: 2000, text: "additional context" });
      await x.sys();
    }
    const mid = dynamic ? x.session.surface.nodes.at(-1) : null;
    for (let n = 0; n < 17; n++) x.round("r" + n, 3100);
    x.add("turn/end", { turn: 1 }, 0, {});
    const pending = () => x.prompt.admission.stateOf(x.session).needsRebuild;
    assert.equal(pending(), false);
    const init = (await x.prompt.assemble({ session: x.session })).systemUpdates(false);
    assert.equal(init.length, 0);
    const prior = x.meter.measure(x.session);
    const n = x.session.seq;
    capture(x);
    await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
    const evs = x.session.snapshotEvents().slice(n);
    assert.equal(pending(), false);
    const updates = (await x.prompt.assemble({ session: x.session })).systemUpdates(false);
    const event = evs.find((e) => ["compaction/summary", "compaction/prune"].includes(e.type));
    assert.equal(event?.type, "compaction/prune");
    assert.ok(x.session.surface.nodes.includes(head));
    if (dynamic) assert.ok(x.session.surface.nodes.includes(mid));
    const price = prior.nodes
      .filter((z) => event.data.shadowedSeqs.includes(z.seq))
      .reduce((a, b) => a + b.heuristicTokens, 0);
    const checkpoint = evs.find((e) => e.type === "user/message");
    const replay = Session.fromData(
      new ArraySessionData(
        { header: x.session.header, events: [...x.session.snapshotEvents()], inheritedEventCount: 0 },
        x.data,
      ),
      { mode: "restore" },
    );
    const replayState = x.prompt.admission.stateOf(replay);
    const replayMeter = x.meter.measure(replay);
    const delta =
      prior.surfaceTokens - price + x.meter.estimateMessage(x.session.deriveEventMessage(checkpoint));
    assert.equal(isCheckpoint(replay, checkpoint.seq), true);
    assert.deepEqual([...replay.surface.nodes], [...x.session.surface.nodes]);
    assert.equal(replayMeter.surfaceTokens, delta);
    assert.equal(replayState.needsRebuild, false);
    assert.equal(updates.length, 0);
    {
      assert.equal(event.data.shadowedTokenCount, price);
      assert.equal(event.seq + 1, checkpoint.seq);
      assert.deepEqual(checkpoint.sourceEventSeqs, [event.seq, ...event.data.shadowedSeqs]);
      assert.ok(!evs.some(e => ["compaction/start", "compaction/end"].includes(e.type)));
    }
  });

test("mid-turn extract protects dynamic prompts and the most recent tool rounds", async (t) => {
  const x = await setup(t, { auto: true });
  x.agent.status = "running";
  x.round("earlier", 18000);
  x.prompt.section({ name: "dynamic", order: 2000, text: "continue with a different plan" });
  await x.sys();
  const mid = x.session.surface.nodes.at(-1);
  for (let n = 0; n < 10; n++) x.round("tool" + n, 3500);
  const keep = x.session.surface.nodes.slice(-6);
  capture(x);
  const enter = { kind: "enter", messages: [] };
  await x.ctx.waterfall(
    "agent/pre-step",
    { agent: x.agent, signal: x.signal, turn: 1, step: 12, messages: [], modelSelection: old },
    async () => enter,
  );
  const extracts = x.session.snapshotEvents().filter((e) => e.type === "compaction/prune");
  assert.equal(extracts.length, 1);
  assert.ok(extracts[0].data.shadowedRange.start > mid);
  assert.deepEqual(x.session.surface.nodes.slice(-6), keep);
  assert.equal(x.prompt.admission.stateOf(x.session).needsRebuild, false);
  assert.deepEqual((await x.prompt.assemble({ session: x.session })).systemUpdates(false), []);
  assert.deepEqual(x.calls, []);
});
for (const kind of ["tool-cost", "invalid-price", "cancelled"]) {
  test("guard actual 0.3 summary payload: " + kind, async (t) => {
    const x = await setup(t, { forceCurrentModel: true, maxTokens: 1024 });
    x.agent.model = { current: () => next };
    const controller = new AbortController();
    x.ctx.llm.resolveModelInfo = async () => {
      if (kind === "cancelled") controller.abort();
      return { context: { contextWindow: 16384 } };
    };
    if (kind === "invalid-price") x.ctx.tokenMeter.estimateMessage = () => -1;
    const input = {
      inputTokens: 100,
      messages: [
        createUserMessage({ content: [{ type: "text", text: "summary request" }], source: { kind: "user" } }),
      ],
      tools: [{ name: "large", description: "x".repeat(100000) }],
    };
    await assert.rejects(
      () => x.engine.summarizeOfficial(input, x.agent, controller.signal),
      kind === "cancelled"
        ? /abort/i
        : kind === "invalid-price"
          ? /invalid summary input price/
          : /context window/,
    );
    assert.deepEqual(x.calls, []);
  });
}

test("shell activates Spine with the host projections for manual compaction", async (t) => {
  assert.deepEqual(Entry.inject, BasicCompactionEngine.inject);
  const x = await setup(t, { forceCurrentModel: true }, Entry);
  assert.ok(x.engine instanceof Spine);
  await x.engine[Service.init]?.();
  history(x);
  x.agent.model = { current: () => next };
  await x.engine.compactNow(x.agent, x.signal);
  assert.deepEqual(x.calls, [[next.provider, next.model]]);
});

test("long reads and pointer expansion cannot reach behind the newest system section", async (t) => {
  const x = await setup(t);
  const calls = new Map();
  const read = (id) => {
    calls.set(id, { name: "read" });
    x.round(id, 50000);
  };
  const section = async (n) => {
    x.prompt.section({ name: "dynamic-" + n, order: 2000 + n, text: "updated context " + n });
    await x.sys();
    const last = x.session.surface.nodes.at(-1);
    assert.equal(x.session.eventAt(last).type, "system/message");
    return last;
  };
  read("early");
  await section(1);
  read("middle");
  const boundary = await section(2);
  const pick = () =>
    selectNewestChunk(x.session, x.measure(), "test", {
      engine: "cloud",
      calls,
      drain: true,
      totalTokens: x.measure().totalTokens,
      forceLongRead: true,
    });
  assert.equal(pick(), null);
  read("late");
  for (let n = 0; n < 3; n++) x.round("kept" + n, 100);
  const span = pick();
  assert.ok(span && span.start > boundary);
  assert.equal(x.session.eventAt(span.start).type, "assistant/message");
});

import { fileURLToPath, pathToFileURL } from "node:url";
import Loader, { Group } from "@deepseek-ai/cordis-plugin-loader";
import Include from "@deepseek-ai/cordis-plugin-include";
import Agents from "@deepseek-ai/dsh-agent";
import AgentPresets from "@deepseek-ai/dsh-agent-preset-registry";
import { createScope } from "@deepseek-ai/dsh-scope";
import Commands from "@deepseek-ai/dsh-commands";
import ToolsService from "@deepseek-ai/dsh-tools";
import { mountPtc } from "./helpers/ptc.mjs";
import { STOCK_ENGINE, usesWindowPressure } from "../adapter.js";
import { ENGINE_GENERATION, ENGINE_GENERATION_KEY, installPresetGate, isCurrentEngine, rewritePresetConfig } from "../gate.js";

const tick102 = () => new Promise(resolve => setImmediate(resolve));
async function preset102(t, { native = false } = {}) {
  const x = await setup(t, {}, null);
  const { ctx } = x;
  const info = [], warnings = [], writes = [], loads = [];
  ctx.logger = { debug() {}, info: line => info.push(line), warn: line => warnings.push(String(line)),
    error: error => warnings.push(String(error)) };
  let baseUrl;
  if (native) {
    const fixture = fs.mkdtempSync(join(dir, "mounted121-"));
    const pkg = join(fixture, "node_modules", "dsh-live-compact");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(join(fixture, "package.json"), JSON.stringify({ private: true, type: "module" }));
    fs.writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "dsh-live-compact", version: "1.1.23", type: "module", exports: "./shell.js" }));
    // The pre-hybrid mounted shape: a compaction provider with recordDecision,
    // but no generation stamp and no live_compact_context owner registration.
    fs.writeFileSync(join(pkg, "shell.js"), `import { BasicCompactionEngine } from ${JSON.stringify(import.meta.resolve("@deepseek-ai/dsh-compaction-basic"))};\nexport default class Legacy1123 extends BasicCompactionEngine { recordDecision() {} }\n`);
    fs.symlinkSync(fileURLToPath(new URL("../../", import.meta.resolve("@deepseek-ai/cordis-plugin-loader"))), join(fixture, "node_modules", "@deepseek-ai"), process.platform === "win32" ? "junction" : "dir");
    baseUrl = pathToFileURL(join(fixture, "profile.yml")).href;
    ctx.baseUrl = baseUrl;
  }
  await ctx.plugin(Loader, { baseUrl }).await();
  for (const plugin of [Commands, Agents]) await ctx.plugin(plugin).await();
  ctx.loader.builtins.group = { apply: Group, inject: ["loader"] };
  await ctx.plugin(AgentPresets, { default: "standard" }).await();
  if (!native) ctx.loader.internal = {
    async import(name) {
      loads.push(name);
      if (name === "include-fixture") return { default: Include };
      if (name === "dsh-live-compact") return import("../shell.js");
      assert.ok([STOCK_ENGINE, "@deepseek-ai/dsh-command-compact", "@deepseek-ai/dsh-compaction-tool-result-pruner"].includes(name));
      return import(name);
    },
  };
  async function register(id, config = {}) {
    const rows = [{
      id: "compaction", name: "cordis:group", group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: "off", name: STOCK_ENGINE, disabled: true },
        { id: "basic", name: native ? "dsh-live-compact" : STOCK_ENGINE, config: { thresholdRatio: 0.6, ...(id === "fish" ? { retainTokens: 1024 } : { retainRatio: 0.05 }), ...config } },
        { id: "cmd", name: "@deepseek-ai/dsh-command-compact" },
        { id: "pruner", name: "@deepseek-ai/dsh-compaction-tool-result-pruner" },
      ],
    }];
    const file = join(dir, id + ".cordis.yml");
    const bytes = JSON.stringify(rows);
    fs.writeFileSync(file, bytes);
    const plugins = id === "qq-chat"
      ? [{ id: "standard", name: "include-fixture", config: { path: pathToFileURL(file).href } }] : rows;
    await ctx.agentPresets.register({ id, plugins });
    const mount = ctx.agentPresets.definitions.get(id).generation?.mount;
    assert.ok(mount, warnings.join("\n"));
    const group = [...mount.tree.entries()].find(e => e.options.id === "compaction").subgroup;
    const { basic, cmd, pruner } = group.tree.store;
    for (const entry of [basic, cmd, pruner]) {
      await entry.fiber.await();
      assert.equal(entry.fiber.state, 2, entry.options.name + warnings.join("\n"));
    }
    for (const tree of new Set([ctx.loader, mount.tree, group.tree])) {
      for (const method of ["commit", "writeConfig"]) tree[method] = () => writes.push(method);
    }
    const data = group.data, original = structuredClone(data);
    const previous = basic.fiber, pruning = pruner.fiber, consumer = cmd.fiber;
    const agent = { ...x.agent, model: { current: () => next } };
    const scope = createScope(ctx, agent);
    agent.ctx = scope.ctx;
    await ctx.agentPresets.mount(agent.ctx, id);
    const command = ctx.commands.find(agent, "compact");
    assert.ok(command);
    return { id, mount, agent, command, group, basic, cmd, pruner, previous, pruning, consumer, data, original,
      clean() {
        assert.deepEqual(rows, JSON.parse(bytes));
        assert.equal(fs.readFileSync(file, "utf8"), bytes);
        assert.deepEqual(data, original);
        assert.equal(group.tree.store.off.fiber, undefined);
        assert.equal(group.data[0].name, STOCK_ENGINE);
        assert.equal(group.data[0].disabled, true);
        assert.deepEqual(writes, []);
        assert.equal(ctx.get("compaction"), undefined);
        assert.equal(pruner.fiber, pruning);
        assert.equal(pruning.state, 2);
        assert.equal(cmd.fiber, consumer);
        assert.equal(consumer.state, 2);
      } };
  }
  const install = async (takeoverPresets = true) => {
    const gate = ctx.plugin(owner => {
      installPresetGate(owner, { takeoverPresets, minTokens: 9000, retainTokens: 8192, forceCurrentModel: true });
    });
    await gate.await();
    return gate;
  };
  return { ...x, register, install, loads, info, warnings };
}

test("preset102: standard, fish and include mounted before commit", { timeout: 8000 }, async t => {
  const x = await preset102(t);
  const presets = [];
  for (const id of ["standard", "fish", "qq-chat"]) presets.push(await x.register(id));
  for (const p of presets) assert.ok(p.group.ctx.get("compaction") instanceof BasicCompactionEngine);
  await x.install();
  await settle102();
  for (const p of presets) {
    p.clean();
    console.log("preset102", p.id, "before", p.original[1].name, "after", p.basic.options.name,
      "same fiber", p.previous === p.basic.fiber, "warnings", x.warnings.length, "writes", 0);
  }
  assert.deepEqual(presets.map(p => p.basic.options.name), presets.map(() => "dsh-live-compact"), x.warnings.join("\n"));
  for (const p of presets) verify102(x, p, true);
});

async function settle102() {
  for (let n = 0; n < 30; n++) await tick102();
}

test("mounted121: existing OURS entries inherit root hybrid settings without changing disabled entries", () => {
  const config = { id: "preset-ptc", plugins: [
    { id: "live", name: "dsh-live-compact", config: { retainRatio: 0.05, stageFold: false } },
    { id: "disabled", name: "dsh-live-compact", disabled: true },
  ] };
  const original = structuredClone(config);
  const rewritten = rewritePresetConfig(config, true, { minTokens: 9000, retainTokens: 8192, ingressOffload: false });
  assert.equal(rewritten.plugins[0].name, "dsh-live-compact");
  assert.equal(rewritten.plugins[0].config.minTokens, 9000);
  assert.equal(rewritten.plugins[0].config.ingressOffload, false);
  assert.equal(rewritten.plugins[0].config.stageFold, false);
  assert.equal(rewritten.plugins[0].config.retainRatio, 0.05);
  assert.equal(rewritten.plugins[0].config.retainTokens, undefined);
  assert.equal(rewritten.plugins[1], config.plugins[1]);
  assert.equal(rewritePresetConfig(config, false).plugins[0], config.plugins[0]);
  assert.deepEqual(config, original);
});

test("mounted121: real loader upgrades a cached 1.1.23-shaped preset-ptc provider and binds its tool", { timeout: 12000 }, async t => {
  const x = await preset102(t, { native: true });
  const tools = new ToolsService(x.ctx);
  const p = await x.register("preset-ptc");
  const legacy = p.group.ctx.get("compaction");
  const cached = await p.group.tree.import("dsh-live-compact", p.basic.getOuterStack);
  const importer = p.group.tree.import;
  assert.equal(p.basic.moduleNamespace, cached);
  assert.equal(isCurrentEngine(legacy), false);
  assert.equal(legacy instanceof Spine, false);
  const scope = x.ctx.isolate("compaction");
  const config = { auto: false, takeoverPresets: ["preset-ptc"], minTokens: 9000, ingressOffload: false };
  const root = scope.plugin(Entry, config);
  await root.await();
  const tool = (tools.getRegistration ?? tools.registered).call(tools, "live_compact_context", p.agent);
  assert.ok(tool);
  const args = { action: "find", queries: ["test request"] };
  await assert.rejects(tool.execute(args, { agent: p.agent, signal: x.signal }), /other-compaction-engine/);
  await settle102();
  p.clean();
  const engine = p.group.ctx.get("compaction");
  assert.equal(p.basic.fiber.state, 2, x.warnings.join("\n"));
  assert.ok(engine instanceof Spine, x.warnings.join("\n"));
  assert.ok(isCurrentEngine(engine));
  assert.equal(p.previous.uid, null);
  assert.equal(p.basic.options.config.minTokens, 9000);
  assert.equal(p.basic.options.config.ingressOffload, false);
  assert.equal(p.basic.options.config.retainRatio, 0.05);
  assert.equal(p.cmd.fiber.committed.compaction.ctx.fiber, p.basic.fiber.ctx.fiber);
  await mountPtc(x.ctx, dir, x.session);
  const batch = await tools.execute({ calls: [{ type: "tool-call", id: "mounted121-outer", name: "run_code",
    arguments: JSON.stringify({ code: 'await tools.live_compact_context({action:"find",queries:["test request"]})', description: "Read prior work" }) }],
    agent: p.agent, signal: x.signal });
  assert.equal(batch.results[0].result.isError, false, JSON.stringify(batch.results[0].result));
  assert.ok(x.session.snapshotEvents().some(e => e.type === "tool/ptc-dispatch" && e.data.rootCallId === "mounted121-outer"));
  assert.equal(p.group.tree.import, importer);
  assert.equal(await p.group.tree.import("dsh-live-compact", p.basic.getOuterStack), cached, "old Node cache remains isolated from the replacement");
  const current = p.basic.fiber;
  await root.dispose();
  await scope.plugin(Entry, config).await();
  await settle102();
  assert.equal(p.basic.fiber, current, "a current engine must never be re-swapped");
  const original = value => value?.[Symbol.for("cordis.original")] ?? value;
  assert.equal(original(p.group.ctx.get("compaction")), original(engine));
  assert.deepEqual(x.warnings.filter(line => !line.startsWith("subprocess-local is using weaker process-tree containment")), []);
  console.log("mounted121 preset-ptc: cached legacy -> current generation; run_code live_compact_context find passed; current fiber retained; writes=0");
});

function registerOldTool(tools) {
  return tools.register({
    name: "live_compact_context", host: "independent", description: "Old shared registration",
    parameters: { type: "object", properties: {} }, isConcurrencySafe: () => false,
    output: { schema: { type: "string" }, render: () => [] },
    async execute() { throw new Error("stale owner"); },
  });
}

test("mounted121: disposing a waiting engine cancels deferred tool registration", async t => {
  const x = await preset102(t);
  const tools = new ToolsService(x.ctx);
  const release = registerOldTool(tools);
  const root = x.ctx.isolate("compaction").plugin(Entry, { auto: false });
  await root.await();
  assert.equal(root.state, 2);
  await root.dispose();
  release();
  await settle102();
  assert.equal((tools.getRegistration ?? tools.registered).call(tools, "live_compact_context"), undefined);
  assert.deepEqual(x.warnings, []);
});

test("mounted121: root and earlier upgrades join after the last 1.2.0 preset releases its tool", async t => {
  const x = await preset102(t, { native: true });
  const tools = new ToolsService(x.ctx);
  const release = registerOldTool(tools);
  const ptc = await x.register("preset-ptc");
  const standard = await x.register("preset-standard");
  standard.previous.ctx.effect(() => release);
  const scope = x.ctx.isolate("compaction");
  const root = scope.plugin(Entry, { auto: false });
  await root.await();
  await settle102();
  const tool = (tools.getRegistration ?? tools.registered).call(tools, "live_compact_context");
  for (const agent of [ptc.agent, standard.agent, { ...x.agent, ctx: scope }]) {
    const reply = await tool.execute({ action: "find", queries: ["absent"] }, { agent, signal: x.signal });
    assert.deepEqual(JSON.parse(reply), { matches: [] });
  }
  for (const p of [ptc, standard]) {
    p.clean();
    assert.ok(isCurrentEngine(p.group.ctx.get("compaction")));
  }
  assert.deepEqual(x.warnings, []);
});

for (const fault of ["import", "activate", "cancel-import", "cancel-retire", "cancel-activate"]) {
  test("mounted121: cached OURS rollback restores the original module on " + fault, { timeout: 8000 }, async t => {
    const x = await preset102(t, { native: true });
    const p = await x.register("preset-ptc");
    const callback = p.previous.runtime.callback;
    const namespace = p.basic.moduleNamespace;
    const importer = p.group.tree.import;
    const gate = await x.install();
    const failure = { default: class {
      static [ENGINE_GENERATION_KEY] = ENGINE_GENERATION;
      constructor() { throw Error("fixture current generation activation failed"); }
    } };
    const injected = p.group.tree.import = async function (name, ...args) {
      if (name === "dsh-live-compact") {
        if (fault === "import") throw Error("fixture native import failed");
        if (fault === "cancel-import") await gate.dispose();
      }
      if (name === new URL("../shell.js", import.meta.url).href && fault === "activate") return failure;
      return importer.call(this, name, ...args);
    };
    if (fault === "cancel-retire") p.previous.ctx.effect(() => () => gate.dispose());
    if (fault === "cancel-activate") {
      const update = p.basic.update;
      p.basic.update = async function (options, ...args) {
        await update.call(this, options, ...args);
        await gate.dispose();
      };
    }
    await settle102();
    p.clean();
    assert.equal(p.basic.options.name, "dsh-live-compact");
    assert.equal(p.basic.fiber.state, 2, x.warnings.join("\n"));
    assert.equal(p.basic.fiber.runtime.callback, callback);
    assert.equal(p.basic.moduleNamespace, namespace);
    assert.equal(isCurrentEngine(p.group.ctx.get("compaction")), false);
    assert.equal(p.cmd.fiber.committed.compaction.ctx.fiber, p.basic.fiber.ctx.fiber);
    assert.equal(p.group.tree.import, injected, "entry import pin must be removed");
    assert.equal(x.info.filter(s => s.includes("已接管")).length, 0);
    if (["import", "cancel-import"].includes(fault)) assert.equal(p.basic.fiber, p.previous);
    else assert.equal(p.previous.uid, null);
    console.log("mounted121 rollback", fault, "original callback restored, active provider and command rebound, writes=0");
  });
}

function verify102(x, p, changed) {
  p.clean();
  const engine = p.group.ctx.get("compaction");
  assert.equal(p.basic.fiber.state, 2);
  assert.equal(p.basic.options.name, changed ? "dsh-live-compact" : STOCK_ENGINE, x.warnings.join("\n"));
  assert.equal(p.group.data[1], p.basic.options);
  assert.ok(engine instanceof BasicCompactionEngine);
  assert.equal(engine instanceof Spine, changed);
  assert.equal(p.cmd.fiber.committed.compaction.ctx.fiber, p.basic.fiber.ctx.fiber);
  assert.equal(p.cmd.fiber.committed.compaction.value instanceof Spine, changed);
  if (!changed) {
    assert.equal(p.previous, p.basic.fiber);
    assert.equal(p.group.data, p.data);
    assert.equal(x.ctx.commands.find(p.agent, "compact"), p.command);
    return;
  }
  assert.equal(p.previous.uid, null);
  assert.notEqual(x.ctx.commands.find(p.agent, "compact"), p.command);
  assert.equal(p.basic.options.config.minTokens, 9000);
  assert.equal(p.basic.options.config.thresholdRatio, 0.6);
  if (p.id === "fish") {
    assert.equal(p.basic.options.config.retainTokens, 1024);
    assert.equal(p.basic.options.config.retainRatio, undefined);
  } else {
    assert.equal(p.basic.options.config.retainRatio, 0.05);
    assert.equal(p.basic.options.config.retainTokens, undefined);
  }
  assert.equal(x.info.filter(s => s.includes(p.id) && s.includes("dsh-live-compact")).length, 1);
}

test("#195: automatic hooks follow the mounted preset, not a lower global threshold", async t => {
  const x = await preset102(t);
  const root = new Spine(x.ctx, { auto: true, thresholdRatio: 0.2, headroomTokens: 0, retainTokens: 1024, maxTokens: 4096 });
  await root.answeredRoute;
  const p = await x.register("standard", { maxTokens: 16000 });
  await x.install();
  await settle102();
  const owner = p.group.ctx.get("compaction");
  assert.ok(owner instanceof Spine);
  const raw = engine => engine[Symbol.for("cordis.original")] ?? engine;
  assert.ok(raw(p.agent.ctx.get("compaction")) === raw(root));
  assert.ok(raw(x.ctx.agentPresets.serviceFor(p.agent, "compaction")) === raw(owner));
  root.engineFor = owner.engineFor = () => ({ engine: "cloud", source: "fixture" });
  const step = () => x.ctx.waterfall("agent/pre-step",
    { agent: p.agent, signal: x.signal, modelSelection: old, turn: 1, step: 3 }, async () => ({ kind: "enter" }));
  x.round("between-thresholds", 50000);
  x.round("tail", 3000);
  const before = x.session.seq;
  assert.deepEqual(await step(), { kind: "enter" });
  assert.equal(x.session.seq, before);
  assert.deepEqual(x.calls, []);

  x.round("over-both", 85000);
  x.round("retained", 15000);
  assert.equal(await root.compactPressure(p.agent, { config: next }, x.signal, true), null);
  assert.equal(await root.compactIfNeeded(p.agent, "context-overflow", x.signal), null);
  assert.deepEqual(await step(), { kind: "enter" });
  assert.equal(x.calls.length, 1);
  const summary = x.session.snapshotEvents().find(e => e.type === "compaction/summary");
  assert.equal(summary.data.maxTokens, 16000);
});

test("preset102: official /compact runs the rebound command and writes its decision", { timeout: 8000 }, async t => {
  const x = await preset102(t);
  const p = await x.register("standard");
  const gate = await x.install();
  await settle102();
  verify102(x, p, true);
  const engine = p.group.ctx.get("compaction");
  engine.engineFor = () => ({ engine: "cloud", source: "fixture" });
  history(x);
  const file = join(dir, "spine-decisions.jsonl");
  const offset = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const { result } = await x.ctx.commands.execute(p.agent, "/compact", [], x.signal);
  assert.equal(result.kind, "success", result.text);
  assert.ok(result.sourceEventSeq != null);
  assert.deepEqual(x.calls, [[next.provider, next.model]]);
  const decisions = fs.readFileSync(file).subarray(offset).toString().trim().split("\n").map(line => JSON.parse(line));
  const results = decisions.filter(row => row.phase === "official-summary").map(row => row.result);
  assert.deepEqual(results, ["started", "usable"]);
  console.log("preset102 /compact spine-decisions.jsonl official-summary:", results.join(" -> "));
  const provider = p.basic.fiber;
  await gate.dispose();
  await x.install();
  await settle102();
  assert.equal(p.basic.fiber, provider);
  verify102(x, p, true);
  assert.deepEqual(x.warnings, []);
});

for (const selector of [["standard"], ["qq-chat"], [], false, "SPINE_STAND_DOWN", "bili-native", "billion-context", "dsh-compaction-weave", "dispose"]) {
  test("preset102: mounted selection " + JSON.stringify(selector), { timeout: 8000 }, async t => {
    const x = await preset102(t);
    const all = [];
    for (const id of ["standard", "fish", "qq-chat"]) all.push(await x.register(id));
    if (selector === "SPINE_STAND_DOWN") {
      process.env.SPINE_STAND_DOWN = "1";
      t.after(() => { delete process.env.SPINE_STAND_DOWN; });
    } else if (["bili-native", "billion-context", "dsh-compaction-weave"].includes(selector)) {
      await x.ctx.plugin({ name: selector, apply() {} }).await();
    }
    const gate = await x.install(typeof selector === "string" ? true : selector);
    if (selector === "dispose") await gate.dispose();
    await settle102();
    for (const p of all) verify102(x, p, Array.isArray(selector) && selector.includes(p.id));
    assert.equal(x.warnings.length, typeof selector === "string" && selector !== "dispose" ? 1 : 0);
  });
}

for (const selector of [true, ["qq-chat"], ["standard"]]) {
  test("preset102: registration after gate " + JSON.stringify(selector), { timeout: 8000 }, async t => {
    const x = await preset102(t);
    await x.install(selector);
    const a = await x.register("standard");
    const b = await x.register("qq-chat");
    await settle102();
    for (const p of [a, b]) {
      p.clean();
      assert.equal(p.group.ctx.get("compaction") instanceof Spine, selector === true || selector.includes(p.id), x.warnings.join("\n"));
    }
  });
}

for (const fault of ["import", "activate", "cancel-import", "cancel-retire", "cancel-activate", "stand-down", "deselect"]) {
  test("preset102: handoff safety " + fault, { timeout: 8000 }, async t => {
    const x = await preset102(t);
    const p = await x.register("standard");
    const loader = x.ctx.loader.internal;
    const original = loader.import;
    let count = 0, enabled = true;
    const gate = await x.install({ get: () => enabled });
    loader.import = async function (name, ...args) {
      if (name === "dsh-live-compact") {
        count++;
        if (fault === "import") throw new Error("fixture import failed");
        if (fault === "activate") return { [ENGINE_GENERATION_KEY]: ENGINE_GENERATION, apply() { throw new Error("fixture activation failed"); } };
        if (fault === "cancel-import") await gate.dispose();
        if (fault === "stand-down") process.env.SPINE_STAND_DOWN = "1";
        if (fault === "deselect") enabled = false;
      }
      return original.call(this, name, ...args);
    };
    if (fault === "cancel-activate") {
      const update = p.basic.update;
      p.basic.update = async function (options, ...args) {
        await update.call(this, options, ...args);
        if (options.name === "dsh-live-compact") await gate.dispose();
      };
    }
    if (fault === "cancel-retire") p.previous.ctx.effect(() => () => gate.dispose());
    t.after(() => { delete process.env.SPINE_STAND_DOWN; });
    await settle102();
    assert.ok(count > 0);
    p.clean();
    assert.equal(p.basic.options.name, STOCK_ENGINE);
    assert.equal(p.basic.fiber.state, 2);
    assert.equal(p.group.ctx.get("compaction") instanceof Spine, false);
    assert.equal(p.cmd.fiber.committed.compaction.ctx.fiber, p.basic.fiber.ctx.fiber);
    assert.ok(x.ctx.commands.find(p.agent, "compact"));
    if (!["activate", "cancel-retire", "cancel-activate"].includes(fault)) assert.equal(p.previous, p.basic.fiber);
    if (["import", "activate"].includes(fault)) assert.ok(x.warnings.some(s => s.includes("未接管")));
    assert.equal(x.info.filter(s => s.includes("已接管")).length, 0);
  });
}

test("preset102: a successor gate waits for interrupted activation to roll back", { timeout: 8000 }, async t => {
  const x = await preset102(t);
  const p = await x.register("fish");
  const gate = await x.install();
  const update = p.basic.update;
  let interrupted = false;
  p.basic.update = async function (options, ...args) {
    await update.call(this, options, ...args);
    if (options.name === "dsh-live-compact" && !interrupted) {
      interrupted = true;
      await gate.dispose();
      await x.install(["fish"]);
      await tick102();
    }
  };
  await settle102();
  assert.equal(interrupted, true);
  verify102(x, p, true);
  assert.deepEqual(x.warnings, []);
});

for (const cancel of [false, true]) {
  test("preset102: shell commit after fiber.await, dispose=" + cancel, { timeout: 8000 }, async t => {
    const x = await preset102(t);
    const p = await x.register("standard");
    const shell = x.ctx.isolate("compaction").plugin(Entry, { takeoverPresets: ["standard"], minTokens: 9000 });
    await shell.await();
    assert.equal(p.basic.fiber, p.previous);
    if (cancel) await shell.dispose();
    await settle102();
    verify102(x, p, !cancel);
    assert.deepEqual(x.warnings, []);
  });
}
