import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createAssistantMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import SpineCompactionEngine, { freshShadowFile } from "../index.js";
import { captureOwnedToolResult, contentHash, pointerFor, PRUNE_MARKER, rawName, readRawToolResult, verifiedIds, verifiedRaw } from "../raw.js";
import { acquireExclusiveClaimChain, appendDecision, bumpSessionRawPinEpoch, canAdoptPreMetaRaw, claimSharedSessionOwner, clearSessionCutPending, dirSupportsHardlinks, inspectLinklessMarkers, isLiveInProcessPendingBackup, listShadowEntries, lookupStrandedWxi, readSessionRawPinSeq, recordSessionRawPin, recoverTimedOutShadowWorker, registerActiveShadowWorkerOwner, registerLivePendingBackup, releaseExclusiveClaim, resetShadowAccessState, rotateShadow, saveShadowTransaction, shadowAccessFused, shadowFileBody, shadowFileIdentity, shadowRawPinBusBuffer, unregisterActiveShadowWorkerOwner, unregisterLivePendingBackup, win32Tool, withShadowRoot, writeShadowFile } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";
import { windowsAclCall } from "./helpers/windows-acl.mjs";
import { ancestorClock, withRecoveryClock } from "./helpers/recovery-clock.mjs";

const provider = "commandcode";
const model = "native-test-model";

// NTFS disallows moving the parent of an open file. Inject the same swap
// after both handles close, before readRawToolResult checks the directory.
function swapDuringRead(t, swap) {
  const open = fs.openSync, close = fs.closeSync;
  let raw = null, fired = false;
  const onOpen = t.mock.method(fs, "openSync", (p, ...args) => {
    const fd = open(p, ...args);
    if (process.platform === "win32") {
      if (String(p).endsWith(rawName("long"))) raw = fd;
    } else if (!fired && String(p).endsWith(`${rawName("long")}.meta.json`)) {
      swap();
      fired = true;
    }
    return fd;
  });
  const onClose = t.mock.method(fs, "closeSync", (fd) => {
    close(fd);
    if (!fired && fd === raw) {
      swap();
      fired = true;
    }
  });
  syncBuiltinESMExports();
  return () => {
    onOpen.mock.restore();
    onClose.mock.restore();
    syncBuiltinESMExports();
    assert.ok(fired, "raw read must reach directory swap");
  };
}

function makeWxiMarker(rawPath, body, pid = 999999997, owner = "c".repeat(48), rand = "abcdef01") {
  const st = statSync(rawPath, { bigint: true });
  return `${rawPath}.wxi-${pid}-${owner}-${st.dev.toString(16)}-${st.ino.toString(16)}-${st.birthtimeNs.toString(16)}-${Buffer.byteLength(body, "utf8")}-${contentHash(body)}-${rand}`;
}

function route(f, extraConfig = {}) {
  f.add("request/header", {
    header: { config: { provider, model, ...extraConfig } },
    reason: "initial",
  }, 0, {});
}

function turnEnd(f, turn) {
  f.add("turn/end", { turn, reason: { kind: "completed" } }, 0, {});
}

function addProtectedTurn(f, turn) {
  f.add("turn/start", { turn }, 0, {});
  f.user("Keep the preceding task intact.");
  turnEnd(f, turn);
}

function addRecentTurn(f, extraTokens = 0) {
  turnEnd(f, 1);
  // Recovery and rotation fixtures need a completed phase older than both
  // protected turns, even after a first cut brings us below pressure.
  addProtectedTurn(f, 2);
  f.add("turn/start", { turn: 3 }, 0, {});
  const recent = [f.user("Keep this current task intact.")];
  if (extraTokens) recent.push(...f.round("current-work", {
    tokens: extraTokens, turn: 3, text: "INFO current diagnostic entry.\n".repeat(90),
  }));
  for (let index = 0; index < 3; index++) recent.push(...f.round(`recent-${index}`, { turn: 3 }));
  turnEnd(f, 3);
  return recent;
}

for (const { name, allowCut, closedTurn, longTokens, baseURL, missingBackup, olderTail } of [
  { name: "native provider without baseURL", allowCut: true, closedTurn: true, longTokens: 129721 },
  { name: "loopback provider", allowCut: true, closedTurn: true, longTokens: 129721, baseURL: "http://127.0.0.1:8080" },
  { name: "short results after an older large result", allowCut: true, closedTurn: true, longTokens: 129721, olderTail: true },
  { name: "same-turn steering", allowCut: false, closedTurn: false, longTokens: 129721 },
  { name: "ordinary turn", allowCut: false, closedTurn: true, longTokens: 10000 },
  { name: "missing backup", allowCut: false, closedTurn: true, longTokens: 129721, missingBackup: "content" },
  { name: "missing backup metadata", allowCut: false, closedTurn: true, longTokens: 129721, missingBackup: "metadata" },
]) {
  test(`historical drain respects pressure and turn boundaries (${name})`, async (t) => {
    const h = runtime(t);
    const oldText = "INFO large tool result\n".repeat(400);
    const f = h.use(fixture({
      totalTokens: longTokens === 10000 ? 24000 : 155000,
      longLast: !olderTail,
      long: { name: "shell", text: oldText, tokens: longTokens },
    }));
    route(f, { contextWindow: 400000, ...(baseURL && { baseURL }) });
    if (closedTurn) turnEnd(f, 1);
    const turn = closedTurn ? 2 : 1;
    if (closedTurn) f.add("turn/start", { turn }, 0, {});
    const recent = [f.user("继续核对当前任务，请保留最近的工具结果。")];
    for (let index = 0; index < 3; index++) recent.push(...f.round(`recent-${index}`, { turn }));
    turnEnd(f, turn);

    const savedEngine = process.env.SPINE_ENGINE;
    delete process.env.SPINE_ENGINE;
    t.after(() => {
      if (savedEngine !== undefined) process.env.SPINE_ENGINE = savedEngine;
    });
    const { engine } = h.engine({ penroUsableWindow: 285000 });
    engine.engineFor = SpineCompactionEngine.prototype.engineFor;
    engine.listedProviders = () => [{ id: provider, apiKeyEnv: "UNUSED_ISSUE80_KEY", visibleModels: [model] }];
    engine.providerLayers = () => [];
    engine.configurableProviders = () => [];
    engine.profilePatchText = () => "";
    engine.catalogProviders = () => [];
    assert.deepEqual(engine.engineFor(f.agent()), { engine: "local", source: baseURL ? "address" : "unknown" });
    h.capture(engine, f);
    const raw = engine.rawSeen.get(engine.rawKey(f.session, "long"));
    assert.equal(raw.ok, true);
    if (missingBackup === "content") unlinkSync(raw.path);
    if (missingBackup === "metadata") unlinkSync(`${raw.path}.meta.json`);
    const before = f.measure().totalTokens;
    const tailOriginal = recent.map((seq) => JSON.stringify(f.session.eventAt(seq)));

    await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

    if (allowCut) {
      assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
      assert.deepEqual(f.summaries()[0].data.shadowedSeqs, f.longRound);
      assert.ok(before - f.measure().totalTokens >= 129000);
      assert.equal(readFileSync(raw.path, "utf8"), oldText);
    } else {
      assert.equal(f.summaries().length, 0);
      assert.equal(f.measure().totalTokens, before);
    }
    assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
    assert.deepEqual(recent.map((seq) => JSON.stringify(f.session.eventAt(seq))), tailOriginal);
  });
}

const old = { provider, model };
const next = { provider: "newprovider", model: "newmodel" };
const pin = { summarizationProvider: "summaryroute", summarizationModel: "dedicated" };
const dedicated = { provider: "summaryroute", model: "dedicated" };

function pressureFixture(t, config) {
  const calls = [];
  const failure = new Error("fixture pressure failure");
  const h = runtime(t, { modelTransport: async function* ({ provider, model }) {
    calls.push([provider, model]);
    if (calls.length < 6) throw failure;
    yield { type: "text-delta", index: 0, text: "Recovered the summary." };
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const f = h.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 150000 } }));
  route(f);
  f.add("turn/start", { turn: 2 }, 0, {});
  const { engine, ctx } = h.engine({ retainTokens: 100, ...config });
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200000 } });
  const agent = { ...f.agent(), options: old };
  engine.listedProviders = () => [old, next, dedicated].map(({ provider, model }) => ({
    id: provider, visibleModels: [model], baseURL: `https://${provider}.invalid/v1`,
  }));
  engine.providerLayers = engine.configurableProviders = engine.catalogProviders = () => [];
  engine.profilePatchText = () => "";
  return { engine, agent, f, calls, failure, warnings: h.warnings };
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
  test("0.2 pressure route: " + name, async t => {
    const { engine, agent, f, calls, failure, warnings } = pressureFixture(t, config);
    const changeHeader = () => f.add("request/header", { header: { config: next }, reason: "initial" }, 0, {});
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

test("0.2 pressure route: a different target or replacement immediately permits a retry", async t => {
  const { engine, agent, f, calls, failure } = pressureFixture(t, { modelPolicies: [{ ...old, ...pin }] });
  const fail = () => assert.rejects(engine.compactIfNeeded(agent, "pressure", new AbortController().signal),
    error => error === failure);
  await fail();
  route(f, next);
  await fail();
  const seq = f.lastUser;
  f.add("user/message", f.session.eventAt(seq).data, 80,
    { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq } });
  await fail();
  assert.deepEqual(calls, [[dedicated.provider, dedicated.model], [next.provider, next.model], [next.provider, next.model]]);
  assert.equal(engine.stateFor(agent).officialPressureBackoff.consecutiveFailures, 1);
});

test("an empty pressure summary is not immediately sent again on the next step", async (t) => {
  let fail = true;
  const h = runtime(t, { modelTransport: async function* () {
    if (!fail) yield { type: "text-delta", index: 0, text: "Recovered historical work and preserved the current task." };
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const f = h.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 150000 } }));
  route(f, { baseURL: "https://endpoint-a.invalid/v1" });
  f.add("turn/start", { turn: 2 }, 0, {});
  const { engine, ctx } = h.engine({ retainTokens: 100 });
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200000 } });
  const agent = { ...f.agent(), options: { provider, model } };
  const nodes = [...f.session.surface.nodes];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const compact = (trigger = "pressure") => engine.compactIfNeeded(agent, trigger, new AbortController().signal);
  const empty = /no usable summary|no text|empty/i;
  const decision = engine.recordDecision.bind(engine);
  let failStorage = true;
  t.mock.method(engine, "recordDecision", (state, event) => {
    if (failStorage && event.phase === "official-summary") throw new Error("fixture decision storage failed");
    return decision(state, event);
  });

  await assert.rejects(compact, /fixture decision storage failed/);
  assert.equal(h.modelCalls, 0);
  failStorage = false;
  await assert.rejects(compact, empty);
  assert.equal(h.modelCalls, 1);
  f.add("step/start", { turn: 2, step: 1 }, 0, {});
  assert.equal(await compact(), null);
  assert.equal(h.modelCalls, 1);
  await assert.rejects(() => compact("context-overflow"), empty);
  assert.equal(h.modelCalls, 2, "a provider-confirmed overflow bypasses pressure backoff");
  assert.deepEqual(f.session.surface.nodes, nodes);
  route(f, { baseURL: "https://endpoint-b.invalid/v1" });
  await assert.rejects(compact, empty);
  assert.equal(h.modelCalls, 3, "a new endpoint gets its own pressure attempt");
  assert.equal(engine.stateFor(agent).officialPressureBackoff.consecutiveFailures, 1);
  assert.equal(h.warnings.some(line => line.includes("consecutive")), false);
  assert.equal(await compact(), null);
  assert.equal(h.modelCalls, 3);
  now += 31_000;
  fail = false;
  assert.ok((await compact())?.shadowedSeqs.length, "pressure can recover after the backoff expires");
  assert.equal(h.modelCalls, 4);
});

test("pressure summary warns once on three consecutive failures and recovers on attempt six", async t => {
  const h = runtime(t, { modelTransport: async function* () {
    if (h.modelCalls === 6) yield { type: "text-delta", index: 0, text: "Recovered the summary." };
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const f = h.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 150000 } }));
  route(f, { baseURL: "https://private-endpoint.invalid/v1" });
  f.add("turn/start", { turn: 2 }, 0, {});
  const { engine, ctx } = h.engine({ retainTokens: 100 });
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200000 } });
  const agent = { ...f.agent(), options: { provider, model } };
  const compact = () => engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
  const alerts = () => h.warnings.filter(line => line.includes("consecutive"));
  let now = Date.now();
  const start = now;
  t.mock.method(Date, "now", () => now);
  for (let attempt = 1; attempt <= 5; attempt++) {
    await assert.rejects(compact, /no usable summary|no text|empty/i);
    assert.equal(alerts().length, attempt < 3 ? 0 : 1);
    now += 29999;
    assert.equal(await compact(), null);
    assert.equal(h.modelCalls, attempt);
    now++;
    if (attempt === 2) {
      ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 } });
      assert.equal(await compact(), null, "a pressure check below threshold does not end the streak");
      assert.equal(h.modelCalls, 2);
      ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200000 } });
    }
  }
  assert.ok((await compact())?.shadowedSeqs.length);
  assert.equal(h.modelCalls, 6);
  assert.equal(engine.stateFor(agent).officialPressureBackoff?.consecutiveFailures ?? 0, 0);
  assert.match(alerts()[0], /3 consecutive/);
  const rows = readFileSync(join(h.root, "spine-decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
    .filter(row => row.reason === "pressure-summary-backoff");
  assert.deepEqual(rows.map(row => row.consecutiveFailures), [1, 2, 3, 4, 5]);
  for (const row of rows) {
    assert.equal(row.retryAfterMs, 30000);
    assert.equal(row.retryNotBefore, new Date(start + 30000 * row.consecutiveFailures).toISOString());
  }
  assert.doesNotMatch(JSON.stringify([alerts(), rows]), /private-endpoint/);
});

test("pressure warnings isolate sessions and diagnostic failures never replace the original error", async t => {
  const h = runtime(t, { modelTransport: async function* () { throw new Error("fixture summary failure"); } });
  const { engine, ctx } = h.engine({ retainTokens: 100 });
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200000 } });
  const agents = [1, 2].map(() => {
    const f = h.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 150000 } }));
    route(f);
    f.add("turn/start", { turn: 2 }, 0, {});
    return { ...f.agent(), options: { provider, model } };
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let alerts = 0;
  ctx.logger.warn = line => {
    if (line.includes("consecutive")) {
      alerts++;
      throw new Error("fixture logger failure");
    }
  };
  const record = engine.recordDecision.bind(engine);
  t.mock.method(engine, "recordDecision", (state, event) => {
    if (event.reason === "pressure-summary-backoff") throw new Error("fixture storage failure");
    return record(state, event);
  });
  for (const index of [0, 1, 0, 1, 0]) {
    assert.equal(alerts, 0);
    now += 30000;
    await assert.rejects(engine.compactIfNeeded(agents[index], "pressure", new AbortController().signal),
      /fixture summary failure/);
  }
  assert.equal(alerts, 1);
  assert.equal(h.modelCalls, 5);
  assert.equal(await engine.compactIfNeeded(agents[0], "pressure", new AbortController().signal), null);
  assert.equal(h.modelCalls, 5);
});

test("ordinary local selection still runs when projected growth crosses the stop line", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 28500, long: { name: "shell" } }));
  const { engine } = h.engine({}, "local");
  const agent = f.agent();
  engine.stateFor(agent).turnBase = 22000;
  h.capture(engine, f);
  await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });
  assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, f.longRound);
});

test("the local stop line does not suppress an otherwise legal ordinary cut", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 59230, long: { name: "shell" } }));
  const { engine } = h.engine({ keepRoundTokens: 64000 }, "local");
  assert.ok(f.measure().totalTokens > 48000 && f.measure().totalTokens <= 64000);
  h.capture(engine, f);
  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });
  assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, f.longRound);
});

test("an oversized result is cut before a small suffix can strand it", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  f.round("small-suffix", { tokens: 1100, text: "INFO End of the previous diagnostics." });
  const recent = addRecentTurn(f);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, f.longRound);
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(f.measure().totalTokens < 48000);
});

test("urgent history is drained before an ordinary cut can strand it from the current user phase", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const recent = addRecentTurn(f, 1100);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, f.longRound);
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(f.measure().totalTokens < 48000);
});

test("historical drain cuts the entire completed parallel tool round", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 30 } }));
  const ids = ["parallel-large", "parallel-small"];
  const call = f.add("assistant/message", { turn: 1, message: createAssistantMessage({
    content: ids.map((id) => ({ type: "tool-call", id, name: "shell", arguments: "{}" })),
    source: { provider: "test", model: "no-network" },
  }) });
  const returned = ids.map((id, index) => f.add("tool/result", { turn: 1, message: createToolResultMessage({
    callId: id, content: [{ type: "text", text: "INFO completed diagnostic" }], isError: false,
  }) }, index === 0 ? 129721 : 30));
  const recent = addRecentTurn(f);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, [call, ...returned]);
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(f.measure().totalTokens < 48000);
});

// A cut larger than the read limit is refused before rotation (#129).
// Keep the cut readable but force actual eviction on every requested save.
function forceCutRotation(t, h, engine, pass = 1) {
  const save = engine.saveShadowBodyAsync.bind(engine);
  let calls = 0, rotated = false;
  t.mock.method(engine, "saveShadowBodyAsync", async (body, ...rest) => {
    if (++calls !== pass) return save(body, ...rest);
    const stale = join(h.root, "cut-9-11111111.txt");
    writeFileSync(stale, "x".repeat(4096), { flag: "wx" });
    const used = listShadowEntries(h.root).reduce((sum, entry) => sum + entry.size, 0);
    process.env.SPINE_SHADOW_MAX_BYTES = String(used + Buffer.byteLength(body) - 1);
    const result = await save(body, ...rest);
    rotated = result.ok && !existsSync(stale);
    return result;
  });
  t.after(() => assert.ok(rotated, "the cut must reclaim the stale backup"));
}

for (const cancel of [false, true]) {
  test(`tight rotation preserves visible raw backups (${cancel ? "canceled" : "committed"} cut)`, async (t) => {
    const h = runtime(t);
    const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
    addRecentTurn(f);
    const { engine } = h.engine({}, "local");
    const agent = f.agent();
    h.capture(engine, f);
    const visibleBefore = [...f.session.surface.nodes];
    const backups = visibleBefore.flatMap((seq) => {
      const event = f.session.eventAt(seq);
      if (event.type !== "tool/result") return [];
      const raw = engine.rawSeen.get(engine.rawKey(f.session, event.data.message.toolCallId));
      assert.equal(raw.ok, true);
      return [{ seq, paths: [raw.path, `${raw.path}.meta.json`],
        bytes: [readFileSync(raw.path), readFileSync(`${raw.path}.meta.json`)] }];
    });
    forceCutRotation(t, h, engine);
    if (cancel) {
      const stop = new AbortController();
      agent.runMaintenance = (fn) => fn(stop.signal);
      const summarize = engine.summarize.bind(engine);
      t.mock.method(engine, "summarize", async (...args) => {
        const result = await summarize(...args);
        stop.abort();
        return result;
      });
    }

    await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });

    if (cancel) {
      assert.equal(f.summaries().length, 0);
      assert.deepEqual(f.session.surface.nodes, visibleBefore);
    } else {
      assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, f.longRound);
      const original = backups.find((backup) => backup.seq === f.longRound[1]).bytes[0].toString("utf8");
      assert.ok(readFileSync(engine.stateFor(agent).lastCardPath, "utf8").includes(original.trim()));
    }
    for (const backup of backups.filter(({ seq }) => f.session.surface.nodes.includes(seq))) {
      assert.deepEqual(backup.paths.map((path) => readFileSync(path)), backup.bytes);
    }
  });
}

test("a canceled second historical cut preserves the first checkpoint recovery files", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const second = f.round("second-large", { tokens: 129721, text: "INFO Second large diagnostic.\n".repeat(500) });
  route(f, { contextWindow: 400000 });
  addRecentTurn(f);
  const { engine } = h.engine({}, "local");
  const stop = new AbortController();
  const agent = { ...f.agent(), runMaintenance: (fn) => fn(stop.signal) };
  h.capture(engine, f);
  const firstRaw = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const original = readFileSync(firstRaw.path);
  forceCutRotation(t, h, engine, 2);
  const summarize = engine.summarize.bind(engine);
  let writes = 0;
  let firstShadow;
  t.mock.method(engine, "summarize", async (...args) => {
    const cancel = ++writes === 2;
    if (cancel) firstShadow = engine.stateFor(agent).lastCardPath;
    const result = await summarize(...args);
    if (cancel) stop.abort();
    return result;
  });

  await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });

  assert.equal(writes, 2);
  assert.equal(f.summaries().length, 1);
  assert.deepEqual(f.summaries()[0].data.shadowedSeqs, f.longRound);
  assert.ok(f.session.surface.nodes.includes(second[1]));
  assert.ok(readFileSync(firstShadow, "utf8").includes(original.toString("utf8").trim()));
  assert.deepEqual(readFileSync(firstRaw.path), original);
  assert.ok(readFileSync(`${firstRaw.path}.meta.json`).length > 0);
});

test("historical backup rotation preserves a tool backup captured after the save was queued", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  addRecentTurn(f);
  const { engine } = h.engine({}, "local");
  const agent = f.agent();
  h.capture(engine, f);
  forceCutRotation(t, h, engine);
  const save = engine.saveShadowBodyAsync.bind(engine);
  let lateRaw;
  let lateResult;
  t.mock.method(engine, "saveShadowBodyAsync", async (...args) => {
    f.add("turn/start", { turn: 3 }, 0, {});
    f.user("Preserve this newer task.");
    const late = f.round("late-capture", { turn: 3, text: "INFO Newly captured evidence." });
    lateResult = late[1];
    for (const seq of late) engine.noteEvent(f.session, f.session.eventAt(seq));
    engine.captureOne(f.session, f.session.eventAt(lateResult));
    lateRaw = engine.rawSeen.get(engine.rawKey(f.session, "late-capture"));
    assert.ok(lateRaw?.ok);
    return save(...args);
  });

  await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });

  assert.equal(f.summaries().length, 0);
  assert.ok(f.session.surface.nodes.includes(lateResult));
  assert.equal(readFileSync(lateRaw.path, "utf8"), "INFO Newly captured evidence.");
  assert.ok(readFileSync(`${lateRaw.path}.meta.json`).length > 0);
});

test("changing a configured endpoint escapes the old pressure delay", async (t) => {
  const h = runtime(t, { modelTransport: async function* () {
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const f = h.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 150000 } }));
  route(f);
  f.add("turn/start", { turn: 2 }, 0, {});
  const { engine, ctx } = h.engine({ retainTokens: 100 });
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200000 } });
  let baseURL = "https://endpoint-a.invalid/v1";
  engine.listedProviders = () => [{ id: provider, baseURL, visibleModels: [model] }];
  engine.providerLayers = () => [];
  engine.configurableProviders = () => [];
  engine.profilePatchText = () => "";
  engine.catalogProviders = () => [];
  const agent = { ...f.agent(), options: { provider, model } };
  const compact = () => engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
  const empty = /no usable summary|no text|empty/i;

  await assert.rejects(compact, empty);
  assert.equal(await compact(), null);
  assert.equal(h.modelCalls, 1);
  baseURL = "https://endpoint-b.invalid/v1";
  await assert.rejects(compact, empty);
  assert.equal(await compact(), null);
  assert.equal(h.modelCalls, 2);
});

test("ongoing historical drain continues below the urgent entry threshold", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 129721 } }));
  route(f, { contextWindow: 262144 });
  const second = f.round("second-large", { tokens: 35000 });
  const recent = addRecentTurn(f, 1100);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries().map((event) => event.data.shadowedSeqs), [f.longRound, second]);
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(f.measure().totalTokens <= 32000);
});

test("a missing historical sidecar does not hold up a verified current span", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const recent = addRecentTurn(f, 30000);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const raw = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  unlinkSync(`${raw.path}.meta.json`);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, recent.slice(1, 3));
  assert.ok(f.session.surface.nodes.includes(f.longRound[1]));
});

for (const cancel of [false, true]) {
  test(`ordinary save after historical drain protects retained raw (${cancel ? "canceled" : "committed"})`, async (t) => {
    const h = runtime(t);
    const f = h.use(fixture({ totalTokens: 42000, long: { name: "shell", tokens: 129721 } }));
    const recent = addRecentTurn(f, 1100);
    const { engine } = h.engine({}, "local");
    const stop = new AbortController();
    const agent = { ...f.agent(), runMaintenance: (fn) => fn(stop.signal) };
    h.capture(engine, f);
    const raw = engine.rawSeen.get(engine.rawKey(f.session, "recent-0"));
    const body = readFileSync(raw.path);
    const meta = readFileSync(`${raw.path}.meta.json`);
    const summarize = engine.summarize.bind(engine);
    let calls = 0;
    forceCutRotation(t, h, engine, 2);
    t.mock.method(engine, "summarize", async (...args) => {
      const second = ++calls === 2;
      const result = await summarize(...args);
      if (second && cancel) stop.abort();
      return result;
    });

    await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });

    assert.equal(calls, 2);
    assert.deepEqual(f.summaries().map((event) => event.data.shadowedSeqs),
      cancel ? [f.longRound] : [f.longRound, recent.slice(1, 3)]);
    assert.deepEqual(readFileSync(raw.path), body);
    assert.deepEqual(readFileSync(`${raw.path}.meta.json`), meta);
  });
}

test("committing a historical cut preserves the earlier ordinary checkpoint backup", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const { engine } = h.engine({ cooldownMs: 0 }, "local");
  const agent = f.agent();
  turnEnd(f, 1);
  h.capture(engine, f);
  await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });
  assert.equal(f.summaries().length, 1);
  const first = engine.stateFor(agent).lastCardPath;
  const original = readFileSync(first);

  f.add("turn/start", { turn: 2 }, 0, {});
  f.user("Read the next diagnostics.");
  const older = f.round("next-large", {
    turn: 2, tokens: 129721, text: "INFO Historical diagnostic entry.\n".repeat(350),
  });
  turnEnd(f, 2);
  addProtectedTurn(f, 3);
  f.add("turn/start", { turn: 4 }, 0, {});
  f.user("Continue the current task.");
  for (let n = 0; n < 3; n++) f.round(`active-${n}`, { turn: 4 });
  turnEnd(f, 4);
  h.capture(engine, f);
  forceCutRotation(t, h, engine);

  await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries().map((event) => event.data.shadowedSeqs), [f.longRound, older],
    [...h.infos, ...h.warnings].join("\n"));
  assert.deepEqual(readFileSync(first), original);
});

test("historical rotation reclaims an obsolete raw file while preserving references", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  addRecentTurn(f);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const live = engine.rawSeen.get(engine.rawKey(f.session, "recent-0"));
  const obsolete = captureOwnedToolResult({
    dir: dirname(old.path), toolCallId: "obsolete", text: "Archived obsolete value.\n".repeat(800),
  });
  assert.ok(obsolete.ok);
  const earlier = new Date(Date.now() - 60_000);
  utimesSync(obsolete.path, earlier, earlier);
  utimesSync(`${obsolete.path}.meta.json`, earlier, earlier);
  process.env.SPINE_SHADOW_MAX_BYTES = String(listShadowEntries(h.root).reduce((sum, file) => sum + file.size, 2000));

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries()[0]?.data.shadowedSeqs, f.longRound);
  assert.equal(existsSync(obsolete.path), false);
  assert.ok(existsSync(live.path));
  assert.ok(existsSync(`${live.path}.meta.json`));
});

test("a user message arriving during card creation invalidates the historical cut", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 155000, long: { name: "shell", tokens: 129721 } }));
  const { engine } = h.engine({}, "local");
  turnEnd(f, 1);
  const retainedUser = f.user("Continue with this current task.");
  h.capture(engine, f);
  const before = [...f.session.surface.nodes];
  let nextUser;
  t.mock.method(engine, "summarize", async () => {
    nextUser = f.user("Preserve this new task as well.");
    return { summary: [{ type: "text", text: "A reference to the recoverable old tool result." }] };
  });

  const committed = await engine.commitSelectedSpan(f.agent(), {
    start: f.longRound[0],
    end: f.longRound[1],
    tokens: 129721,
    retainAfter: retainedUser,
    card: { ok: true, text: "Old tool result." },
  }, new AbortController().signal, { drain: true });

  assert.equal(committed, false);
  assert.ok(nextUser);
  assert.equal(f.summaries().length, 0);
  assert.deepEqual(f.session.surface.nodes, [...before, nextUser]);
});

for (const mode of ["pruned", "same-body", "cached-reuse"]) {
  for (const useRealWorker of [false, true]) {
    test(`queued historical rotation preserves reused raw pair and reclaims obsolete raw (${mode}, ${useRealWorker ? "worker" : "sync"})`, async (t) => {
      const h = runtime(t);
      const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
      addRecentTurn(f);
      const { engine } = h.engine({}, "local");
      h.capture(engine, f);
      const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
      const dir = dirname(old.path);
      const original = "The complete retained diagnostic value.\n".repeat(200);
      const preexisting = captureOwnedToolResult({
        dir, root: h.root, toolCallId: "reused-late", text: original,
      });
      assert.ok(preexisting.ok);
      const obsolete = captureOwnedToolResult({
        dir, root: h.root, toolCallId: "obsolete-unreferenced", text: "Obsolete stale payload.\n".repeat(200),
      });
      assert.ok(obsolete.ok);
      const prior = new Date(Date.now() - 60_000);
      for (const target of [preexisting.path, `${preexisting.path}.meta.json`, obsolete.path, `${obsolete.path}.meta.json`]) {
        utimesSync(target, prior, prior);
      }
      if (mode === "cached-reuse") {
        engine.rawSeen.set(engine.rawKey(f.session, "reused-late"), { ...preexisting, aclVerified: true });
      }
      const save = engine.saveShadowBodyAsync.bind(engine);
      let lateResult;
      let mockError = null;
      let saveEntered = false;
      t.mock.method(engine, "saveShadowBodyAsync", async (...args) => {
        try {
          saveEntered = true;
          assert.equal(existsSync(preexisting.path), true, "preexisting raw must still exist at save dispatch");
          assert.equal(existsSync(obsolete.path), true, "obsolete raw must still exist at save dispatch");
          f.add("turn/start", { turn: 3 }, 0, {});
          f.user("Keep this newly visible result.");
          const lateText = mode === "pruned" ? PRUNE_MARKER : original;
          const round = f.round("reused-late", { turn: 3, text: lateText });
          lateResult = round[1];
          for (const seq of round) engine.noteEvent(f.session, f.session.eventAt(seq));
          engine.captureOne(f.session, f.session.eventAt(lateResult));
          assert.ok(engine.rawSeen.get(engine.rawKey(f.session, "reused-late"))?.ok);
          const used = listShadowEntries(h.root).reduce((sum, entry) => sum + entry.size, 0);
          const cap = used + Buffer.byteLength(args[0]) - statSync(obsolete.path).size;
          process.env.SPINE_SHADOW_MAX_BYTES = String(cap);
          if (!useRealWorker) return await save(...args);
          const [body, required, shadowFile, warnKey, protectPaths, access, rotationIO] = args;
          const worker = new Worker(new URL("../shadow-save-worker.mjs", import.meta.url), {
            workerData: {
              shadow: h.root,
              file: shadowFile,
              body,
              required,
              protectPaths,
              sessionKey: warnKey,
              cap,
              access: access || {},
              rotationIO: rotationIO || {},
              rawPinBus: shadowRawPinBusBuffer(),
            },
          });
          const msg = await new Promise((resolve, reject) => {
            worker.once("message", resolve);
            worker.once("error", reject);
          });
          await worker.terminate();
          assert.equal(msg.ok, true, msg.error?.message);
          return msg.result;
        } catch (error) {
          mockError = error;
          throw error;
        }
      });

      await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

      assert.equal(mockError, null, mockError?.stack || String(mockError));
      assert.equal(saveEntered, true);
      assert.equal(f.summaries().length, 0);
      assert.ok(f.session.surface.nodes.includes(lateResult));
      assert.equal(existsSync(preexisting.path), true);
      assert.equal(existsSync(`${preexisting.path}.meta.json`), true);
      assert.equal(readFileSync(preexisting.path, "utf8"), original);
      assert.equal(readRawToolResult({ dir, toolCallId: "reused-late", tighten: false }).ok, true);
      assert.equal(existsSync(obsolete.path), false);
      assert.equal(existsSync(`${obsolete.path}.meta.json`), false);
    });
  }
}

test("whole-second mtime truncation cannot drop a freshly captured late raw pair during rotation", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  addRecentTurn(f);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const dir = dirname(old.path);
  const obsolete = captureOwnedToolResult({
    dir, root: h.root, toolCallId: "obsolete-before-snapshot", text: "Stale data.\n".repeat(200),
  });
  assert.ok(obsolete.ok);
  const watermark = readSessionRawPinSeq(dir);
  const fresh = captureOwnedToolResult({
    dir, root: h.root, toolCallId: "fresh-coarse-mtime", text: "Freshly captured data.\n".repeat(200),
  });
  assert.ok(fresh.ok);
  const rotated = rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-999-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermark,
    stat(path) {
      const info = statSync(path);
      return { isFile: () => info.isFile(), size: info.size, mtimeMs: Math.floor(info.mtimeMs / 1000) * 1000 - 1000 };
    },
  });
  assert.equal(rotated.ok, true);
  assert.equal(existsSync(fresh.path), true);
  assert.equal(existsSync(`${fresh.path}.meta.json`), true);
  assert.equal(readFileSync(fresh.path, "utf8"), "Freshly captured data.\n".repeat(200));
  assert.equal(existsSync(obsolete.path), false);
  assert.equal(existsSync(`${obsolete.path}.meta.json`), false);
});

for (const fused of ["0", "1"]) {
  for (const outcome of ["empty", "cancel", "commit"]) {
    test(`oversized official summary protects visible ordinary pointer checkpoint and live raw (fused=${fused}, outcome=${outcome})`, async (t) => {
      const savedFused = process.env.SPINE_RESTORE_FUSED;
      process.env.SPINE_RESTORE_FUSED = fused;
      t.after(() => {
        if (savedFused === undefined) delete process.env.SPINE_RESTORE_FUSED;
        else process.env.SPINE_RESTORE_FUSED = savedFused;
      });
      const stop = new AbortController();
      const h = runtime(t, { modelTransport: async function* () {
        if (outcome === "cancel") {
          stop.abort();
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        if (outcome === "commit") {
          yield { type: "text-delta", index: 0, text: "Official summary preserving earlier checkpoint." };
        }
        yield { type: "finish", reason: { kind: "stop" } };
      } });
      const originalPruned = "Full original bytes for pruned ordinary pointer cut.\n".repeat(120);
      const liveText = "Live retained tool result bytes.\n".repeat(80);
      const f = h.use(fixture({
        totalTokens: 20000,
        longLast: true,
        long: { name: "shell", tokens: 60000, text: PRUNE_MARKER },
      }));
      route(f, { baseURL: "https://endpoint-a.invalid/v1" });
      for (let i = 0; i < 3; i++) {
        f.round(`keep-${i}`, { turn: 1, text: i === 0 ? liveText : "INFO short keep" });
      }
      turnEnd(f, 1);
      const { engine, ctx } = h.engine({ retainTokens: 100 }, "local");
      ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 100000 } });
      // Capture original body before the surface was pruned (real prune-guard order).
      const preCaptured = captureOwnedToolResult({
        dir: join(h.root, f.session.id),
        root: h.root,
        toolCallId: "long",
        text: originalPruned,
      });
      assert.equal(preCaptured.ok, true);
      h.capture(engine, f);
      const prunedRaw = engine.rawSeen.get(engine.rawKey(f.session, "long"));
      const liveRaw = engine.rawSeen.get(engine.rawKey(f.session, "keep-0"));
      assert.equal(prunedRaw.ok, true);
      assert.equal(liveRaw.ok, true);
      await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });
      assert.equal(f.summaries().length, 1);
      assert.deepEqual(f.summaries()[0].data.shadowedSeqs, f.longRound);
      const checkpointSeq = f.session.surface.nodes.find((seq) => {
        const event = f.session.eventAt(seq);
        return event?.type === "user/message" && event.data?.source?.kind === "spine-checkpoint";
      });
      assert.ok(checkpointSeq !== undefined);
      const checkpointSource = f.session.eventAt(checkpointSeq).data.source;
      assert.ok(checkpointSource.backupName, "ordinary pointer cut must record backupName");
      assert.ok(checkpointSource.rawNames?.length >= 1, "ordinary pointer cut must record rawNames");
      const cutFile = engine.stateFor(f.agent()).lastCardPath;
      assert.equal(existsSync(cutFile), true);
      const cutBytes = readFileSync(cutFile);
      const rawBytes = readFileSync(prunedRaw.path);
      const rawMetaBytes = readFileSync(`${prunedRaw.path}.meta.json`);
      const liveBytes = readFileSync(liveRaw.path);
      const liveMetaBytes = readFileSync(`${liveRaw.path}.meta.json`);
      assert.ok(cutBytes.toString("utf8").includes("Full original bytes for pruned ordinary pointer cut."));

      const nodesBefore = [...f.session.surface.nodes];
      process.env.SPINE_SHADOW_MAX_BYTES = "1000";
      const agent = { ...f.agent(), options: { provider, model } };
      const callOfficial = () => engine.summarize({
        messages: [
          { role: "user", content: [{ type: "text", text: "Official backup payload.\n".repeat(200) }] },
          { role: "tool", toolCallId: "keep-0", content: [{ type: "text", text: PRUNE_MARKER }] },
        ],
      }, agent, stop.signal);

      if (outcome === "commit") {
        const res = await callOfficial();
        assert.ok(res.summary.length > 0);
      } else {
        await assert.rejects(callOfficial);
        assert.deepEqual(f.session.surface.nodes, nodesBefore);
        assert.equal(engine.stateFor(agent).lastCardPath, cutFile, "failed/canceled official summary must not clobber lastCardPath");
      }
      assert.deepEqual(readFileSync(cutFile), cutBytes);
      assert.deepEqual(readFileSync(prunedRaw.path), rawBytes);
      assert.deepEqual(readFileSync(`${prunedRaw.path}.meta.json`), rawMetaBytes);
      assert.deepEqual(readFileSync(liveRaw.path), liveBytes);
      assert.deepEqual(readFileSync(`${liveRaw.path}.meta.json`), liveMetaBytes);
    });
  }
}

test("mid-drain selects recoverable historical rounds before a small current span can strand them", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 129721 } }));
  const second = f.round("second-30k", { tokens: 30000, text: "INFO Historical 30k diagnostic.\n".repeat(120) });
  const recent = addRecentTurn(f, 1100);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  const shadowed = f.summaries().map((event) => event.data.shadowedSeqs);
  assert.deepEqual(shadowed[0], f.longRound);
  assert.ok(shadowed[1]?.includes(second[0]) && shadowed[1]?.includes(second[1]),
    `expected second historical cut to include 30k round, got ${JSON.stringify(shadowed)}`);
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(f.measure().totalTokens <= 32000, `expected <= 32000, got ${f.measure().totalTokens}`);
});

test("mid-drain respects configured keepRoundTokens stop line after historical cut", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 129721 } }));
  const second = f.round("second-30k", { tokens: 30000, text: "INFO Historical 30k diagnostic.\n".repeat(120) });
  const recent = addRecentTurn(f, 1100);
  const { engine } = h.engine({ keepRoundTokens: 64000 }, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.deepEqual(f.summaries().map((event) => event.data.shadowedSeqs), [f.longRound]);
  assert.ok(f.session.surface.nodes.includes(second[1]));
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(f.measure().totalTokens <= 64000);
});

test("mid-drain cuts an older large historical round before a smaller historical suffix can strand it", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 129721 } }));
  const older31k = f.round("hist-31500", { tokens: 31500, text: "INFO Older 31.5k diagnostic.\n".repeat(120) });
  const suffix1k = f.round("hist-1100", { tokens: 1100, text: "INFO Trailing 1.1k diagnostic.\n".repeat(40) });
  const recent = addRecentTurn(f, 1100);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  const shadowed = f.summaries().map((event) => event.data.shadowedSeqs);
  assert.deepEqual(shadowed[0], f.longRound);
  assert.ok(shadowed.some((seqs) => seqs.includes(older31k[0]) && seqs.includes(older31k[1])),
    `expected 31.5k round not to be stranded by 1.1k suffix: ${JSON.stringify(shadowed)}`);
  assert.ok(f.measure().totalTokens <= 32000, `expected <= 32000, got ${f.measure().totalTokens}`);
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(suffix1k.length === 2);
});

for (const crashLeftover of [false, true]) {
  test(`legacy v1.1.14 checkpoint without backupName preserves its backup while reclaiming an unpublished canceled cut (${crashLeftover ? "leftover on disk" : "normal cancel"})`, async (t) => {
    const h = runtime(t);
    const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 50 } }));
    // Plant a v1.1.14-shaped spine checkpoint lacking source.backupName and its legacy backup file.
    const legacyBackup = freshShadowFile("cut", f.session.id);
    const legacyText = "LEGACY_V1114_BACKUP_CONTENT\n".repeat(250);
    writeShadowFile(legacyBackup, shadowFileBody(f.session.id, legacyText), {}, { root: h.root });
    f.add("user/message", createUserMessage({
      content: [{ type: "text", text: "Spine extract.\nlegacy v1.1.14 card" }],
      source: { kind: "spine-checkpoint", compactionId: "legacy-1114" },
    }), 200);
    f.add("turn/start", { turn: 2 }, 0, {});
    f.user("Continue after legacy checkpoint.");
    const retryText = "RETRY_CUT_ORIGINAL_PAYLOAD\n".repeat(280);
    const targetRound = f.round("retry-target", { turn: 2, tokens: 129721, text: retryText });
    turnEnd(f, 2);
    addProtectedTurn(f, 3);
    f.add("turn/start", { turn: 4 }, 0, {});
    f.user("Keep latest turn intact.");
    for (let i = 0; i < 3; i++) f.round(`tail-${i}`, { turn: 4 });
    turnEnd(f, 4);

    const { engine } = h.engine({ cooldownMs: 0 }, "local");
    h.capture(engine, f);

    const stop = new AbortController();
    const agent = { ...f.agent(), runMaintenance: (fn) => fn(stop.signal) };
    let canceledShadowFile = "";
    if (crashLeftover) {
      // Simulate a save that wrote an 8KB unpublished cut file via summarize(pendingCut:true)
      // and crashed before commitSelectedSpan could commit or clean up.
      canceledShadowFile = freshShadowFile("cut", f.session.id);
      await engine.summarize({
        messages: [{ role: "tool", toolCallId: "retry-target", content: [{ type: "text", text: retryText }] }],
        liveCompact: { card: { ok: true, text: "Unpublished canceled card", needsBackup: true, shadowFile: canceledShadowFile }, pendingCut: true },
      }, agent, new AbortController().signal);
      assert.equal(existsSync(canceledShadowFile), true);
    } else {
      const origSummarize = engine.summarize.bind(engine);
      const mock = t.mock.method(engine, "summarize", async (...args) => {
        canceledShadowFile = args[0]?.liveCompact?.card?.shadowFile || "";
        const res = await origSummarize(...args);
        stop.abort();
        return res;
      });
      await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });
      mock.mock.restore();
      assert.equal(f.summaries().length, 0);
      assert.equal(existsSync(canceledShadowFile), false, "canceled cut should be discarded immediately");
    }

    // Set a tight cap that fits (legacyBackup + raw + retryCut) ONLY if canceledShadowFile is not pinned.
    const existingBytes = listShadowEntries(h.root)
      .filter((entry) => entry.path !== canceledShadowFile)
      .reduce((sum, entry) => sum + entry.size, 0);
    const incomingEstimate = Buffer.byteLength(shadowFileBody(f.session.id, `[assistant]\n\n[tool]\n${retryText}`)) + 512;
    process.env.SPINE_SHADOW_MAX_BYTES = String(existingBytes + incomingEstimate);

    await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

    assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
    assert.deepEqual(f.summaries()[0].data.shadowedSeqs, targetRound);
    assert.equal(existsSync(legacyBackup), true, "legacy v1.1.14 backup must remain intact");
    assert.ok(readFileSync(legacyBackup, "utf8").includes("LEGACY_V1114_BACKUP_CONTENT"));
    if (crashLeftover) {
      assert.equal(existsSync(canceledShadowFile), false, "unpublished leftover cut must be reclaimed by rotation");
    }
    const newCutPath = engine.stateFor(f.agent()).lastCardPath;
    assert.ok(newCutPath && existsSync(newCutPath));
    assert.ok(readFileSync(newCutPath, "utf8").includes("RETRY_CUT_ORIGINAL_PAYLOAD"));
  });
}

test("session/event cached reuse pins before rotation and prune guard refuses prune while worker holds lock", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  addRecentTurn(f);
  const { engine, ctx } = h.engine({}, "local");
  engine.ensurePruneGuard();
  h.capture(engine, f);
  const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const dir = dirname(old.path);
  const original = "Cached reuse body delivered via session/event.\n".repeat(160);
  const preexisting = captureOwnedToolResult({
    dir, root: h.root, toolCallId: "event-cached-reuse", text: original,
  });
  assert.ok(preexisting.ok);
  const prior = new Date(Date.now() - 60_000);
  utimesSync(preexisting.path, prior, prior);
  utimesSync(`${preexisting.path}.meta.json`, prior, prior);
  engine.rawSeen.set(engine.rawKey(f.session, "event-cached-reuse"), { ...preexisting, aclVerified: true });

  // Part 1: session/event arrives BEFORE worker acquires lock -> cached listener pins and advances watermark.
  const protection = engine.shadowProtection(engine.stateFor(f.agent()), f.session);
  const watermarkBefore = protection.rotationIO.protectCurrentRawAfterSeq;
  const lateRound1 = f.round("event-cached-reuse", { turn: 3, text: original });
  ctx.emit("session/event", f.session, f.session.eventAt(lateRound1[1]));
  const watermarkAfter = readSessionRawPinSeq(dir);
  assert.ok(watermarkAfter > watermarkBefore, `expected watermark to advance (${watermarkBefore} -> ${watermarkAfter})`);
  const rot1 = rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-900-aaaaaaaa.txt"),
    protectPaths: protection.protectPaths,
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermarkBefore,
  });
  assert.equal(rot1.ok, true);
  assert.equal(existsSync(preexisting.path), true);
  assert.equal(existsSync(`${preexisting.path}.meta.json`), true);

  // Part 2: Another worker holds .spine-rotation.lock -> captureOne fails retryably AND prune guard refuses pruning.
  const lockFile = join(h.root, ".spine-rotation.lock");
  const holder = JSON.stringify({ v: 1, pid: process.pid, id: "a".repeat(48) }) + "\n";
  writeFileSync(lockFile, holder, { mode: 0o600 });
  t.after(() => { try { unlinkSync(lockFile); } catch {} });
  const prunesBefore = h.pruneCalls;
  const busyCap = engine.captureOne(f.session, f.session.eventAt(lateRound1[1]));
  assert.equal(busyCap.ok, false);
  assert.equal(busyCap.retryable, true);
  ctx.get("toolResultPruner").pruneSession(f.session);
  assert.equal(h.pruneCalls, prunesBefore, "prune guard must refuse pruning while rotation lock is held");
  unlinkSync(lockFile);

  // Once the lock is released, captureOne re-verifies and prune guard resumes cleanly.
  const recovered = engine.captureOne(f.session, f.session.eventAt(lateRound1[1]));
  assert.equal(recovered.ok, true);
  ctx.get("toolResultPruner").pruneSession(f.session);
  assert.equal(h.pruneCalls, prunesBefore + 1);
});

test("mid-drain handles reversed historical order (30k before 129k) without stranding the earlier 30k round", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 30000, text: "INFO First 30k historical.\n".repeat(120) } }));
  const laterOversize = f.round("later-129k", { tokens: 129721, text: "INFO Later 129k historical.\n".repeat(300) });
  const recent = addRecentTurn(f, 1100);
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  const shadowed = f.summaries().map((event) => event.data.shadowedSeqs);
  assert.ok(shadowed[0]?.includes(f.longRound[0]) && shadowed[0]?.includes(f.longRound[1]),
    `expected earlier 30k round to be drained first, got ${JSON.stringify(shadowed)}`);
  assert.deepEqual(shadowed[1], laterOversize);
  assert.deepEqual(f.session.surface.nodes.slice(-recent.length), recent);
  assert.ok(f.measure().totalTokens <= 32000, `expected <= 32000, got ${f.measure().totalTokens}`);
});

test("failed sessions.flush keeps .pending sidecar so reopening a durable legacy surface reclaims the orphan cut", async (t) => {
  const h = runtime(t);
  const makeSession = (id) => {
    const f = h.use(fixture({ id, totalTokens: 9000, long: { name: "shell", tokens: 50 } }));
    f.add("user/message", createUserMessage({
      content: [{ type: "text", text: "Spine extract.\nlegacy v1.1.14 card" }],
      source: { kind: "spine-checkpoint", compactionId: "legacy-flush-1114" },
    }), 200);
    f.add("turn/start", { turn: 2 }, 0, {});
    f.user("Continue after legacy checkpoint.");
    const retryText = "FLUSH_ORPHAN_PAYLOAD\n".repeat(280);
    const targetRound = f.round("flush-target", { turn: 2, tokens: 129721, text: retryText });
    turnEnd(f, 2);
    addProtectedTurn(f, 3);
    f.add("turn/start", { turn: 4 }, 0, {});
    f.user("Keep latest turn intact.");
    for (let i = 0; i < 3; i++) f.round(`tail-${i}`, { turn: 4 });
    turnEnd(f, 4);
    return { f, retryText, targetRound };
  };
  const sessionId = "legacy-flush-crash";
  const firstRun = makeSession(sessionId);
  const legacyBackup = freshShadowFile("cut", sessionId);
  writeShadowFile(legacyBackup, shadowFileBody(sessionId, "LEGACY_FLUSH_BACKUP\n".repeat(250)), {}, { root: h.root });
  const { engine: engine1, ctx: ctx1 } = h.engine({ cooldownMs: 0 }, "local");
  h.capture(engine1, firstRun.f);
  ctx1.sessions.flush = async () => { throw new Error("simulated flush failure"); };

  await engine1.finishTurn(firstRun.f.agent(), firstRun.f.session.snapshotEvents(), { skipCapture: true });
  const orphanCut = engine1.stateFor(firstRun.f.agent()).lastCardPath;
  assert.ok(orphanCut && existsSync(orphanCut));
  assert.equal(existsSync(`${orphanCut}.pending`), true, ".pending sidecar must survive a failed flush");

  // Reopen last durable surface (before the failed flush) in a fresh engine instance.
  const reopened = makeSession(sessionId);
  const { engine: engine2 } = h.engine({ cooldownMs: 0 }, "local");
  h.capture(engine2, reopened.f);
  const existingWithoutOrphan = listShadowEntries(h.root)
    .filter((entry) => entry.path !== orphanCut)
    .reduce((sum, entry) => sum + entry.size, 0);
  const incomingEstimate = Buffer.byteLength(shadowFileBody(sessionId, `[assistant]\n\n[tool]\n${reopened.retryText}`)) + 512;
  process.env.SPINE_SHADOW_MAX_BYTES = String(existingWithoutOrphan + incomingEstimate);

  await engine2.finishTurn(reopened.f.agent(), reopened.f.session.snapshotEvents(), { skipCapture: true });

  assert.equal(reopened.f.summaries().length, 1, h.warnings.join("\n"));
  assert.deepEqual(reopened.f.summaries()[0].data.shadowedSeqs, reopened.targetRound);
  assert.equal(existsSync(legacyBackup), true);
  assert.equal(existsSync(orphanCut), false, "unflushed orphan cut must be reclaimed");
  assert.equal(existsSync(`${orphanCut}.pending`), false);
});

test("overlapping shared/recovered rotation never rolls back pin sequence and preserves concurrent fresh pins", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const dir = dirname(old.path);
  const reused = captureOwnedToolResult({ dir, root: h.root, toolCallId: "overlap-reused", text: "Reused payload.\n".repeat(120) });
  const stale = captureOwnedToolResult({ dir, root: h.root, toolCallId: "overlap-stale", text: "Stale payload.\n".repeat(120) });
  assert.ok(reused.ok && stale.ok);
  const watermark = readSessionRawPinSeq(dir);

  // Plant an old legacy root cut so rotation exercises unlink under recovered
  // shared lock, while asserting per-session raw-* and cut-* files never reach unlink.
  const staleCut = join(h.root, "cut-800-11111111.txt");
  writeShadowFile(staleCut, shadowFileBody(f.session.id, "OLD_STALE_CUT\n".repeat(120)), {}, { root: h.root });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "b".repeat(48) }) + "\n", { mode: 0o600 });
  let fresh;
  let interleaved = false;
  const unlinked = [];
  const rot1 = rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-901-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermark,
    unlink(target) {
      unlinked.push(target);
      if (!interleaved) {
        interleaved = true;
        // Interleave a verified reuse + a fresh capture mid-rotation.
        assert.equal(captureOwnedToolResult({ dir, root: h.root, toolCallId: "overlap-reused", text: "Reused payload.\n".repeat(120) }).ok, true);
        fresh = captureOwnedToolResult({ dir, root: h.root, toolCallId: "overlap-fresh", text: "Fresh payload.\n".repeat(120) });
        assert.equal(fresh.ok, true);
      }
      unlinkSync(target);
    },
  });
  assert.equal(rot1.ok, true);
  assert.equal(interleaved, true);
  assert.equal(existsSync(staleCut), false, "old non-raw cut should still rotate");
  assert.equal(unlinked.some((target) => target.includes("raw-")), false, "shared/recovered rotation must never unlink current-session raw files");
  const seqAfter = readSessionRawPinSeq(dir);
  assert.ok(seqAfter >= watermark + 2, `sequence must not roll back: watermark=${watermark}, after=${seqAfter}`);
  assert.equal(existsSync(fresh.path), true);
  assert.equal(existsSync(reused.path), true, "shared-lock rotation must preserve concurrently reused raw");
  assert.equal(existsSync(stale.path), true, "shared-lock rotation must not unlink current-session raw files");

  // Second rotation with the original watermark must still preserve both fresh and reused pairs.
  const rot2 = rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-902-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermark,
  });
  assert.equal(rot2.ok, true);
  assert.equal(existsSync(fresh.path), true);
  assert.equal(existsSync(reused.path), true);
});

test("deleted or rolled-back established pin ledger fails closed during rotation", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const dir = dirname(old.path);
  const ledgerPath = join(dir, ".spine-raw-pins.json");
  const olderLedger = readFileSync(ledgerPath, "utf8");
  const watermark = readSessionRawPinSeq(dir);
  assert.ok(watermark > 0);
  const late = captureOwnedToolResult({ dir, root: h.root, toolCallId: "late-ledger-loss", text: "Late body.\n".repeat(120) });
  assert.ok(late.ok);

  // Case 1: Ledger deleted (ENOENT) after watermark > 0 -> fail-closed.
  unlinkSync(ledgerPath);
  rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-903-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermark + 1,
  });
  assert.equal(existsSync(late.path), true, "deleted ledger must fail closed");

  // Case 2: Exact dispatch-time ledger restored (seq === watermark) after pin -> fail-closed.
  writeFileSync(ledgerPath, olderLedger, { mode: 0o600 });
  rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-904-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermark,
  });
  assert.equal(existsSync(late.path), true, "exact dispatch-time rollback must fail closed");

  // Case 3: Intervening valid ledger restored (seq === watermark + 1) after pin at watermark + 2 -> fail-closed.
  const other = captureOwnedToolResult({ dir, root: h.root, toolCallId: "intervening-other", text: "Other body.\n".repeat(120) });
  assert.ok(other.ok);
  const interveningLedger = readFileSync(ledgerPath, "utf8");
  const target = captureOwnedToolResult({ dir, root: h.root, toolCallId: "intervening-target", text: "Target body.\n".repeat(120) });
  assert.ok(target.ok);
  writeFileSync(ledgerPath, interveningLedger, { mode: 0o600 });
  rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-905-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermark,
  });
  assert.equal(existsSync(target.path), true, "intervening valid ledger rollback must fail closed");
});

test("near-limit 524KB pin ledger compacts cleanly without stalling subsequent fresh captures", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "bounded-ledger");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pins = {};
  let seq = 15_400;
  for (let i = 1; i <= seq; i += 1) {
    pins[`raw-${i.toString(16).padStart(16, "0")}.txt`] = i;
  }
  while (Buffer.byteLength(JSON.stringify({ v: 1, seq, pins }), "utf8") < 524_200) {
    seq += 1;
    pins[`raw-${seq.toString(16).padStart(16, "0")}.txt`] = seq;
  }
  while (Buffer.byteLength(JSON.stringify({ v: 1, seq, pins }), "utf8") > 524_288) {
    delete pins[`raw-${seq.toString(16).padStart(16, "0")}.txt`];
    seq -= 1;
  }
  const ledgerPath = join(dir, ".spine-raw-pins.json");
  const seeded = JSON.stringify({ v: 1, seq, pins });
  assert.ok(Buffer.byteLength(seeded, "utf8") > 524_000 && Buffer.byteLength(seeded, "utf8") <= 524_288);
  writeFileSync(ledgerPath, seeded, { mode: 0o600 });

  const first = captureOwnedToolResult({ dir, root: h.root, toolCallId: "after-524kb-1", text: "First fresh payload" });
  assert.equal(first.ok, true);
  assert.ok(statSync(ledgerPath).size <= 524_288);
  const second = captureOwnedToolResult({ dir, root: h.root, toolCallId: "after-524kb-2", text: "Second fresh payload" });
  assert.equal(second.ok, true);
  assert.ok(readSessionRawPinSeq(dir) === seq + 2);
});

test("concurrent official summary decision rotation preserves an in-flight pending local cut", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 50 } }));
  const legacyBackup = freshShadowFile("cut", f.session.id);
  writeShadowFile(legacyBackup, shadowFileBody(f.session.id, "LEGACY_CONCURRENT_BACKUP\n".repeat(120)), {}, { root: h.root });
  f.add("user/message", createUserMessage({
    content: [{ type: "text", text: "Spine extract.\nlegacy v1.1.14 card" }],
    source: { kind: "spine-checkpoint", compactionId: "legacy-concurrent" },
  }), 200);
  f.add("turn/start", { turn: 2 }, 0, {});
  f.user("Continue after legacy checkpoint.");
  const targetRound = f.round("concurrent-target", { turn: 2, tokens: 129721, text: "LIVE_PENDING_CUT_BODY\n".repeat(200) });
  turnEnd(f, 2);
  addProtectedTurn(f, 3);
  f.add("turn/start", { turn: 4 }, 0, {});
  f.user("Keep latest turn intact.");
  for (let i = 0; i < 3; i++) f.round(`tail-${i}`, { turn: 4 });
  turnEnd(f, 4);

  const { engine } = h.engine({ cooldownMs: 0 }, "local");
  h.capture(engine, f);
  const origSummarize = engine.summarize.bind(engine);
  let pendingFile = "";
  t.mock.method(engine, "summarize", async (...args) => {
    pendingFile = args[0]?.liveCompact?.card?.shadowFile || "";
    const result = await origSummarize(...args);
    // Simulate a concurrent official summary finishing right after local backup write,
    // before local commit appends the checkpoint, under a 1,000-byte cap.
    process.env.SPINE_SHADOW_MAX_BYTES = "1000";
    engine.recordDecision(engine.stateFor(f.agent()), { phase: "official-summary", result: "usable" });
    assert.equal(existsSync(pendingFile), true, "live pending local cut must survive concurrent decision-log rotation");
    return result;
  });

  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

  assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  assert.deepEqual(f.summaries()[0].data.shadowedSeqs, targetRound);
  assert.equal(existsSync(pendingFile), true);
  assert.ok(readFileSync(pendingFile, "utf8").includes("LIVE_PENDING_CUT_BODY"));
  assert.equal(existsSync(legacyBackup), true);
});

for (const alreadyRetired of [false, true]) {
  test(`live worker rotation preserves marker-only session/event reuse while worker holds lock (retired=${alreadyRetired})`, async (t) => {
    const h = runtime(t);
    const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
    addRecentTurn(f);
    const { engine, ctx } = h.engine({}, "local");
    engine.ensurePruneGuard();
    h.capture(engine, f);
    const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
    const dir = dirname(old.path);
    const original = "Marker-only live-worker reuse payload.\n".repeat(180);
    const preexisting = captureOwnedToolResult({
      dir, root: h.root, toolCallId: "worker-marker-reuse", text: original,
    });
    assert.ok(preexisting.ok);
    const obsolete = captureOwnedToolResult({
      dir, root: h.root, toolCallId: "worker-marker-obsolete", text: "Disposable obsolete payload.\n".repeat(180),
    });
    assert.ok(obsolete.ok);
    const prior = new Date(Date.now() - 60_000);
    for (const target of [preexisting.path, `${preexisting.path}.meta.json`, obsolete.path, `${obsolete.path}.meta.json`]) {
      utimesSync(target, prior, prior);
    }
    engine.rawSeen.set(engine.rawKey(f.session, "worker-marker-reuse"), { ...preexisting, aclVerified: true });
    if (alreadyRetired) {
      engine.sessionBucket(f.session).retiredRawIds.add("worker-marker-reuse");
    }

    let lateSeq = -1;
    const save = t.mock.method(engine, "saveShadowBodyAsync", async (...args) => {
      const [body, required, shadowFile, warnKey, protectPaths, access, rotationIO] = args;
      // Keep both the synchronous pin and its setImmediate retry busy. Otherwise
      // the retry can race the real worker for the lock or mask the ring pin
      // by publishing a new ledger entry before the worker starts.
      const lockFile = join(h.root, ".spine-rotation.lock");
      writeFileSync(lockFile, JSON.stringify({ v: 1, pid: process.pid, id: "c".repeat(48) }) + "\n", { mode: 0o600 });
      try {
        const lateRound = f.round("worker-marker-reuse", { turn: 3, text: PRUNE_MARKER });
        lateSeq = lateRound[1];
        ctx.emit("session/event", f.session, f.session.eventAt(lateSeq));
        const key = engine.rawKey(f.session, "worker-marker-reuse");
        assert.equal(engine.rawSeen.get(key)?.retryable, true);
        await engine.flushPendingCaptures(f.session, ["worker-marker-reuse"]);
        assert.equal(engine.rawSeen.get(key)?.retryable, true);
        // Keep the delayed #302 retry from racing the worker or masking the ring pin.
        engine.cancelRawBackupRetry(key);
        assert.equal(readSessionRawPinSeq(dir), rotationIO.protectCurrentRawAfterSeq);
        if (alreadyRetired) assert.ok(!protectPaths.includes(preexisting.path));
      } finally {
        unlinkSync(lockFile);
      }

      process.env.SPINE_SHADOW_MAX_BYTES = "1000";
      const worker = new Worker(new URL("../shadow-save-worker.mjs", import.meta.url), {
        workerData: {
          shadow: h.root,
          file: shadowFile,
          body,
          required,
          protectPaths,
          sessionKey: warnKey,
          cap: 1000,
          access: access || {},
          rotationIO: rotationIO || {},
          rawPinBus: shadowRawPinBusBuffer(),
        },
      });
      const msg = await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      await worker.terminate();
      assert.equal(msg.ok, true, msg.error?.message);
      assert.equal(msg.result.rotation.oversize, true);
      assert.equal(existsSync(obsolete.path), false, "unreferenced obsolete raw should still be reclaimed");
      assert.equal(existsSync(`${obsolete.path}.meta.json`), false);
      return msg.result;
    });

    await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });

    // finishTurn catches backup failures. Surface the original worker/assertion
    // error here instead of reporting a misleading missing eviction.
    assert.equal(save.mock.callCount(), 1, h.warnings.join("\n"));
    assert.equal((await save.mock.calls[0].result).ok, true);
    assert.equal(f.summaries().length, 0);
    assert.equal(h.pruneCalls, 0);
    assert.equal(existsSync(preexisting.path), true, "marker-only reused raw must survive worker rotation");
    assert.equal(existsSync(`${preexisting.path}.meta.json`), true);
    const retried = engine.captureOne(f.session, f.session.eventAt(lateSeq));
    assert.equal(retried.ok, true, `subsequent capture must recover raw, got ${JSON.stringify(retried)}`);
    assert.equal(readFileSync(retried.path, "utf8"), original);
  });
}

test("retryable pinCachedRaw failure cannot allow a different body to hijack the tool-call identity", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const { engine, ctx } = h.engine({}, "local");
  engine.ensurePruneGuard();
  h.capture(engine, f);
  const original = "FIRST_TRUSTED_BODY\n".repeat(80);
  const round = f.round("hijack-id", { turn: 2, text: original });
  const first = engine.captureOne(f.session, f.session.eventAt(round[1]));
  assert.equal(first.ok, true);

  // Force retryable failure on pinCachedRaw while rotation lock is held, then remove the raw file.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: process.pid, id: "d".repeat(48) }) + "\n", { mode: 0o600 });
  const busy = engine.pinCachedRaw(f.session, first);
  assert.equal(busy.ok, false);
  assert.equal(busy.retryable, true);
  unlinkSync(first.path);
  unlinkSync(`${first.path}.meta.json`);
  unlinkSync(lockFile);

  // Deliver a different full body with the same toolCallId: must be permanently refused.
  const spoofedEvent = {
    seq: 9999,
    type: "tool/result",
    data: { turn: 3, message: createToolResultMessage({ callId: "hijack-id", content: [{ type: "text", text: "SPOOFED_SECOND_BODY\n".repeat(80) }] }) },
  };
  const refused = engine.captureOne(f.session, spoofedEvent);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "duplicate-tool-call-id");
  assert.equal(refused.retryable, false);

  const markerMsg = createToolResultMessage({ callId: "hijack-id", content: [{ type: "text", text: PRUNE_MARKER }] });
  const [restored] = engine.restoreRawMessages([markerMsg], f.session.id);
  assert.equal(restored.content[0].text.includes("SPOOFED_SECOND_BODY"), false);
  const prunesBefore = h.pruneCalls;
  ctx.get("toolResultPruner").pruneSession(f.session);
  assert.equal(h.pruneCalls, prunesBefore, "prune guard must refuse pruning after identity mismatch");
});

test("two engines overlapping on pin-ledger rename in shared-lock mode never drop concurrent pins", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const { engine: engineA } = h.engine({}, "local");
  const { engine: engineB } = h.engine({}, "local");
  h.capture(engineA, f);
  const old = engineA.rawSeen.get(engineA.rawKey(f.session, "long"));
  const dir = dirname(old.path);
  const watermark = readSessionRawPinSeq(dir);

  // Enter recovered shared-lock mode.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "e".repeat(48) }) + "\n", { mode: 0o600 });

  const roundA = f.round("writer-a", { turn: 2, text: "Writer A payload.\n".repeat(120) });
  const roundB = f.round("writer-b", { turn: 2, text: "Writer B payload.\n".repeat(120) });
  const rawA = captureOwnedToolResult({ dir, root: h.root, toolCallId: "writer-a", text: "Writer A payload.\n".repeat(120) });
  assert.ok(rawA.ok);
  const watermarkAfterA = readSessionRawPinSeq(dir);

  const origRename = fs.renameSync;
  let overlapped = false;
  let capB1;
  let capB2;
  const roundB2 = f.round("writer-b2", { turn: 2, text: "Writer B2 payload.\n".repeat(120) });
  const mock = t.mock.method(fs, "renameSync", (src, dst) => {
    if (!overlapped && /\.spine-raw-pin/.test(String(dst))) {
      overlapped = true;
      // While Engine A is paused right at pin publication, let Engine B complete TWO captures (seq 2 and seq 3).
      capB1 = engineB.captureOne(f.session, f.session.eventAt(roundB[1]));
      capB2 = engineB.captureOne(f.session, f.session.eventAt(roundB2[1]));
      assert.equal(capB1.ok, true);
      assert.equal(capB2.ok, true);
    }
    return origRename(src, dst);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(recordSessionRawPin(dir, rawA.path, h.root), true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(overlapped, true);

  // Even after removing the dead lock (forcing exclusive mode), rotation at watermarkAfterA + 1
  // must preserve Writer B2 (proving A never rolled the ledger back) as well as Writer A & B1 at watermarkAfterA.
  unlinkSync(lockFile);
  assert.ok(readSessionRawPinSeq(dir) >= watermarkAfterA + 2, "paused writer A must never roll ledger seq backward");
  rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-906-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: watermarkAfterA,
  });
  assert.equal(existsSync(rawA.path), true, "Writer A raw must survive");
  assert.equal(existsSync(capB1.path), true, "Writer B1 concurrent raw must survive overlapping rename");
  assert.equal(existsSync(capB2.path), true, "Writer B2 higher-seq raw must survive without rollback");
  assert.ok(watermark > 0);
});

for (const fused of ["0", "1"]) {
  test(`concurrent official summaries on one engine preserve each other's active backups (fused=${fused})`, async (t) => {
    const prevFused = process.env.SPINE_RESTORE_FUSED;
    process.env.SPINE_RESTORE_FUSED = fused;
    t.after(() => {
      if (prevFused === undefined) delete process.env.SPINE_RESTORE_FUSED;
      else process.env.SPINE_RESTORE_FUSED = prevFused;
    });
    const h = runtime(t);
    const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine } = h.engine({}, "local");
    h.capture(engine, f);

    let releaseA;
    const holdA = new Promise((resolve) => { releaseA = resolve; });
    let markEnteredA;
    const enteredA = new Promise((resolve) => { markEnteredA = resolve; });
    let calls = 0;
    t.mock.method(engine, "summarizeOfficial", async (input, agent) => {
      calls += 1;
      engine.recordDecision(engine.stateFor(agent), { phase: "official-summary", result: "started" });
      if (calls === 1) {
        markEnteredA();
        await holdA;
      }
      return { summary: [{ type: "text", text: `Official summary ${calls}` }], provider: "test", model: "mock" };
    });

    const msgA = [createUserMessage({ content: [{ type: "text", text: "OFFICIAL_A_PAYLOAD\n".repeat(120) }] })];
    const msgB = [createUserMessage({ content: [{ type: "text", text: "OFFICIAL_B_PAYLOAD\n".repeat(120) }] })];
    const promiseA = engine.summarize({ messages: msgA }, f.agent(), new AbortController().signal);
    await enteredA;
    const state = engine.stateFor(f.agent());
    assert.equal(state.pendingOfficialBackupPaths.size, 1);
    const [backupA] = [...state.pendingOfficialBackupPaths];
    assert.equal(existsSync(backupA), true);

    process.env.SPINE_SHADOW_MAX_BYTES = "1000";
    await engine.summarize({ messages: msgB }, f.agent(), new AbortController().signal);
    assert.equal(existsSync(backupA), true, "official summary A active backup must survive concurrent official summary B");
    assert.ok(readFileSync(backupA, "utf8").includes("OFFICIAL_A_PAYLOAD"));

    releaseA();
    await promiseA;
    assert.equal(state.pendingOfficialBackupPaths.size, 0);
  });
}

test("two engines sharing a session preserve Engine 1's live local cut during Engine 2's official decision rotation", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 50 } }));
  const legacyBackup = freshShadowFile("cut", f.session.id);
  writeShadowFile(legacyBackup, shadowFileBody(f.session.id, "LEGACY_TWO_ENGINE\n".repeat(120)), {}, { root: h.root });
  f.add("user/message", createUserMessage({
    content: [{ type: "text", text: "Spine extract.\nlegacy v1.1.14 card" }],
    source: { kind: "spine-checkpoint", compactionId: "legacy-two-engine" },
  }), 200);
  f.add("turn/start", { turn: 2 }, 0, {});
  f.user("Continue after legacy checkpoint.");
  const targetRound = f.round("two-engine-target", { turn: 2, tokens: 129721, text: "ENGINE1_LIVE_LOCAL_CUT\n".repeat(200) });
  turnEnd(f, 2);
  addProtectedTurn(f, 3);
  f.add("turn/start", { turn: 4 }, 0, {});
  f.user("Keep latest turn intact.");
  for (let i = 0; i < 3; i++) f.round(`tail-${i}`, { turn: 4 });
  turnEnd(f, 4);

  const { engine: engine1 } = h.engine({ cooldownMs: 0 }, "local");
  const { engine: engine2 } = h.engine({ cooldownMs: 0 }, "local");
  h.capture(engine1, f);
  const origSummarize = engine1.summarize.bind(engine1);
  let cutFile = "";
  t.mock.method(engine1, "summarize", async (...args) => {
    cutFile = args[0]?.liveCompact?.card?.shadowFile || "";
    const res = await origSummarize(...args);
    process.env.SPINE_SHADOW_MAX_BYTES = "1000";
    engine2.recordDecision(engine2.stateFor(f.agent()), { phase: "official-summary", result: "usable" });
    assert.equal(existsSync(cutFile), true, "Engine 2 decision rotation must preserve Engine 1's live local cut");
    return res;
  });

  await engine1.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });
  assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  assert.deepEqual(f.summaries()[0].data.shadowedSeqs, targetRound);
  assert.equal(existsSync(cutFile), true);
  assert.equal(existsSync(`${cutFile}.pending`), false);
});

test("standalone orphan .pending markers are swept on rotation and creation-error cleanup refuses multiply-linked markers", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "orphan-pending-edge");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Edge 1: Under a non-exclusive recovered lock, rotation refuses all destructive unlinks
  // (preventing path-replacement TOCTOU). Once an exclusive lock resumes, orphan cut bodies
  // and standalone orphan .pending markers are reclaimed and swept atomically.
  const deadCut = join(dir, "cut-1001-11111111.txt");
  const deadPending = `${deadCut}.pending`;
  writeFileSync(deadPending, JSON.stringify({ v: 1, state: "inflight", pid: 999999999 }), { mode: 0o600 });
  const recoveredOwner = "f".repeat(48);
  const workerCut = join(dir, "cut-1002-22222222.txt");
  const workerPending = `${workerCut}.pending`;
  writeShadowFile(workerCut, shadowFileBody("orphan-pending-edge", "DEAD_HOLDER_CUT\n".repeat(120)), {}, { root: h.root });
  writeFileSync(workerPending, JSON.stringify({ v: 1, state: "inflight", pid: process.pid, owner: recoveredOwner }), { mode: 0o600 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: recoveredOwner }) + "\n", { mode: 0o600 });

  const sharedRot = rotateShadow({ dir: h.root, incomingBytes: 500, sessionKey: "orphan-pending-edge", cap: 1000 });
  assert.equal(sharedRot.ok, false, "non-exclusive recovered lock must fail closed instead of unlinking per-session files by path");
  assert.equal(sharedRot.deleted, 0);
  assert.equal(existsSync(workerCut), true, "recovered lock must not unlink per-session cut files without mutual exclusion");
  assert.equal(existsSync(deadPending), true, "recovered lock must not unlink standalone .pending by path");
  unlinkSync(lockFile);
  const ownedRot = rotateShadow({ dir: h.root, incomingBytes: 500, sessionKey: "orphan-pending-edge", cap: 1000 });
  assert.equal(ownedRot.ok, true);
  assert.equal(existsSync(workerCut), false, "orphan cut body must be reclaimed once exclusive lock resumes");
  assert.equal(existsSync(deadPending), false, "dead-PID standalone .pending must be swept once exclusive lock resumes");
  assert.equal(existsSync(workerPending), false, "orphan standalone .pending must be swept once exclusive lock resumes");

  // Edge 2: Marker fsync failure prevents both .pending publication and cut body publication,
  // and creation-error cleanup refuses to unlink a multiply-linked staged marker file.
  const failCut = join(dir, "cut-1003-33333333.txt");
  const failPending = `${failCut}.pending`;
  const siblingLink = join(dir, "sibling-hardlink.txt");
  const origFsync = fs.fsyncSync;
  let linked = false;
  let stagedTemp = "";
  const mock = t.mock.method(fs, "fsyncSync", (fd) => {
    if (!linked) {
      const tmpName = fs.readdirSync(dir).find((n) => n.startsWith(".cut-1003-33333333.txt.pending-") && n.endsWith(".tmp"));
      if (tmpName) {
        linked = true;
        stagedTemp = join(dir, tmpName);
        linkSync(stagedTemp, siblingLink);
        throw Object.assign(new Error("injected marker fsync error"), { code: "EIO" });
      }
    }
    return origFsync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveShadowTransaction({
      shadow: h.root,
      file: failCut,
      body: shadowFileBody("orphan-pending-edge", "body"),
      sessionKey: "orphan-pending-edge",
      cap: 1024 * 1024,
      rotationIO: { markPendingCut: true },
    }), /injected marker fsync error/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(linked, true);
  assert.equal(existsSync(failCut), false, "cut body must not be written after marker failure");
  assert.equal(existsSync(failPending), false, "atomic marker must never be published on fsync failure");
  assert.equal(existsSync(stagedTemp), true, "multiply-linked temp marker must not be unlinked on error");
  assert.equal(existsSync(siblingLink), true);
});

test("pin ledger sequence at Number.MAX_SAFE_INTEGER fails closed before writing an unreadable overflow", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "seq-overflow");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ledgerPath = join(dir, ".spine-raw-pins.json");
  const seeded = JSON.stringify({ v: 1, seq: Number.MAX_SAFE_INTEGER, pins: {} });
  writeFileSync(ledgerPath, seeded, { mode: 0o600 });

  const cap = captureOwnedToolResult({ dir, root: h.root, toolCallId: "overflow-capture", text: "Overflow payload" });
  assert.equal(cap.ok, false, "capture must fail closed instead of overflowing seq");
  assert.equal(readFileSync(ledgerPath, "utf8"), seeded, "ledger must remain valid and unmodified on disk");
  assert.equal(readSessionRawPinSeq(dir), Number.MAX_SAFE_INTEGER);
});

test("recovered lock writer does not copy dead owner token into fresh .pending marker and saturated pending table fails closed", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 9000, long: { name: "shell", tokens: 50 } }));
  const { engine: engine1 } = h.engine({ cooldownMs: 0 }, "local");
  const { engine: engine2 } = h.engine({ cooldownMs: 0 }, "local");
  h.capture(engine1, f);
  const dir = dirname(engine1.rawSeen.get(engine1.rawKey(f.session, "long")).path);

  // Enter recovered dead-holder lock mode.
  const deadToken = "9".repeat(48);
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: deadToken }) + "\n", { mode: 0o600 });

  // Saturate all 512 slots of the live pending table + overflow into slot 4.
  const fillers = [];
  for (let i = 0; i < 520; i += 1) {
    const p = join(dir, `cut-${2000 + i}-${i.toString(16).padStart(8, "0")}.txt`);
    fillers.push(p);
    registerLivePendingBackup(p);
  }
  t.after(() => {
    for (const p of fillers) unregisterLivePendingBackup(p);
  });

  const liveCut = join(dir, "cut-9999-deadbeef.txt");
  registerLivePendingBackup(liveCut);
  t.after(() => unregisterLivePendingBackup(liveCut));
  const saved = saveShadowTransaction({
    shadow: h.root,
    file: liveCut,
    body: shadowFileBody(f.session.id, "RECOVERED_LIVE_CUT\n".repeat(120)),
    sessionKey: f.session.id,
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  });
  assert.equal(saved.ok, true);
  const marker = JSON.parse(readFileSync(`${liveCut}.pending`, "utf8"));
  assert.equal(marker.owner, undefined, "recovered writer must not copy dead lock owner token into fresh marker");

  // Engine 2 official decision rotation under 1,000-byte cap must preserve liveCut.
  process.env.SPINE_SHADOW_MAX_BYTES = "1000";
  engine2.recordDecision(engine2.stateFor(f.agent()), { phase: "official-summary", result: "usable" });
  assert.equal(existsSync(liveCut), true, "live cut must survive recovered-lock rotation and saturated pending table");
});

test("floorSeq overrides older explicit pin entries and unrelated pin cannot conceal a ledger rollback", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 129721 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const old = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const dir = dirname(old.path);
  const ledgerPath = join(dir, ".spine-raw-pins.json");

  const target = captureOwnedToolResult({ dir, root: h.root, toolCallId: "floor-explicit-target", text: "Target payload.\n".repeat(120) });
  assert.ok(target.ok);
  const dispatchSeq = readSessionRawPinSeq(dir);
  const dispatchLedger = readFileSync(ledgerPath, "utf8");

  // Case 1: Target re-pinned at dispatchSeq + 1, then ledger rolled back to dispatchSeq,
  // then an UNRELATED capture runs before rotation. The unrelated pin must raise floorSeq
  // rather than concealing the rollback.
  assert.equal(recordSessionRawPin(dir, target.path, h.root), true);
  writeFileSync(ledgerPath, dispatchLedger, { mode: 0o600 });
  const unrelated = captureOwnedToolResult({ dir, root: h.root, toolCallId: "unrelated-after-rollback", text: "Unrelated.\n".repeat(80) });
  assert.ok(unrelated.ok);
  const afterUnrelated = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.ok((afterUnrelated.floorSeq || 0) >= dispatchSeq + 1, `floorSeq must cover rolled-back seq: ${JSON.stringify(afterUnrelated)}`);

  // Even though target's explicit pin in the ledger is still <= dispatchSeq, floorSeq > dispatchSeq must protect it.
  rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-907-aaaaaaaa.txt"),
    protectPaths: [old.path, `${old.path}.meta.json`],
    sessionKey: f.session.id,
    cap: 1000,
    protectCurrentRawAfterSeq: dispatchSeq,
  });
  assert.equal(existsSync(target.path), true, "floorSeq must protect target even when explicit pin is older");
  assert.equal(existsSync(`${target.path}.meta.json`), true);
});

test("queued official save dispatched before a local cut flushes preserves the newly flushed cut", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const dir = dirname(engine.rawSeen.get(engine.rawKey(f.session, "long")).path);

  // Snapshot official protection BEFORE the local cut exists.
  const officialProtection = engine.shadowProtection(engine.stateFor(f.agent()), f.session);
  const officialFile = freshShadowFile("official", f.session.id);

  // Now a local cut is written, committed, flushed, and its .pending sidecar is cleared.
  const localCut = freshShadowFile("cut", f.session.id);
  const savedLocal = saveShadowTransaction({
    shadow: h.root,
    file: localCut,
    body: shadowFileBody(f.session.id, "NEWLY_FLUSHED_LOCAL_CUT\n".repeat(120)),
    sessionKey: f.session.id,
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  });
  assert.equal(savedLocal.ok, true);
  assert.equal(clearSessionCutPending(dir, localCut, h.root), true);
  assert.equal(existsSync(`${localCut}.pending`), false);

  // Now the queued official save runs under a tight cap with its earlier protection snapshot.
  const savedOfficial = saveShadowTransaction({
    shadow: h.root,
    file: officialFile,
    body: shadowFileBody(f.session.id, "QUEUED_OFFICIAL_SAVE\n".repeat(120)),
    sessionKey: f.session.id,
    cap: 1000,
    protectPaths: officialProtection.protectPaths,
    rotationIO: officialProtection.rotationIO,
  });
  assert.equal(savedOfficial.ok, true);
  assert.equal(existsSync(localCut), true, "queued official save must not delete a cut flushed after its dispatch");
});

test("compatibility saveShadow with default options protects current-session raw files under shared/recovered lock", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const raw = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "8".repeat(48) }) + "\n", { mode: 0o600 });

  process.env.SPINE_SHADOW_MAX_BYTES = "1000";
  const cut = freshShadowFile("cut", f.session.id);
  const res = engine.saveShadow(
    [createUserMessage({ content: [{ type: "text", text: "COMPAT_SAVE_BODY\n".repeat(120) }] })],
    true,
    cut,
    f.session.id,
  );
  assert.equal(res.ok, true);
  assert.equal(existsSync(raw.path), true, "default saveShadow must preserve current-session raw under recovered lock");
  assert.equal(existsSync(`${raw.path}.meta.json`), true);
});

test("standalone orphan .pending sweep removes 0-byte, legacy, and dead-sibling markers without touching symlinks", async (t) => {
  const h = runtime(t);
  const ownDir = join(h.root, "sweep-own");
  const deadDir = join(h.root, "sweep-dead");
  mkdirSync(ownDir, { recursive: true, mode: 0o700 });
  mkdirSync(deadDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(deadDir, "owner"), "999999999", { mode: 0o600 });

  const zeroMarker = join(ownDir, "cut-2001-11111111.txt.pending");
  const legacyMarker = join(ownDir, "cut-2002-22222222.txt.pending");
  const deadSiblingMarker = join(deadDir, "cut-2003-33333333.txt.pending");
  writeFileSync(zeroMarker, "", { mode: 0o600 });
  writeFileSync(legacyMarker, "1", { mode: 0o600 });
  writeFileSync(deadSiblingMarker, JSON.stringify({ v: 1, state: "inflight", pid: 999999999 }), { mode: 0o600 });

  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "sweep-own", cap: 1024 * 1024 });
  assert.equal(existsSync(zeroMarker), false, "0-byte crash marker must be swept under exclusive lock");
  assert.equal(existsSync(legacyMarker), false, "legacy standalone marker must be swept under exclusive lock");
  assert.equal(existsSync(deadSiblingMarker), false, "dead sibling session standalone marker must be swept");
});

test("65-session LRU eviction preserves first-trusted raw identity across reopened sessions", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine, ctx } = h.engine({}, "local");
  engine.ensurePruneGuard();
  engine.stateFor(f.agent());
  h.capture(engine, f);
  const original = "EVICTION_FIRST_TRUSTED_BODY\n".repeat(80);
  const round = f.round("evict-id", { turn: 2, text: original });
  const first = engine.captureOne(f.session, f.session.eventAt(round[1]));
  assert.equal(first.ok, true);

  // Trigger retryable failure + file loss, then evict the original session via 65 idle sessions.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: process.pid, id: "1".repeat(48) }) + "\n", { mode: 0o600 });
  const busy = engine.pinCachedRaw(f.session, first);
  assert.equal(busy.retryable, true);
  unlinkSync(first.path);
  unlinkSync(`${first.path}.meta.json`);
  unlinkSync(lockFile);

  for (let i = 0; i < 65; i += 1) {
    engine.stateFor({ session: { id: `evict-filler-${i}` } });
  }
  assert.equal(engine.sessionState.has(f.session.id), false, "original session should have been evicted by normal LRU limit");
  assert.equal(engine.sessionTables.has(f.session.id), false, "original session tables should have been evicted by normal LRU limit");

  // Reopen original session with a conflicting full body under the same toolCallId: must still be refused.
  const conflicting = {
    seq: 9999,
    type: "tool/result",
    data: { turn: 3, message: createToolResultMessage({ callId: "evict-id", content: [{ type: "text", text: "CONFLICTING_SECOND_BODY\n".repeat(80) }] }) },
  };
  const refused = engine.captureOne(f.session, conflicting);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "duplicate-tool-call-id");
  assert.equal(refused.retryable, false);
  const markerMsg = createToolResultMessage({ callId: "evict-id", content: [{ type: "text", text: PRUNE_MARKER }] });
  const [restored] = engine.restoreRawMessages([markerMsg], f.session.id);
  assert.equal(restored.content[0].text.includes("CONFLICTING_SECOND_BODY"), false);
  const prunesBefore = h.pruneCalls;
  ctx.get("toolResultPruner").pruneSession(f.session);
  assert.equal(h.pruneCalls, prunesBefore);
});

test("standalone save-worker entry with default options preserves current-session raw under recovered lock", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const raw = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "2".repeat(48) }) + "\n", { mode: 0o600 });

  const dest = freshShadowFile("cut", f.session.id);
  const worker = new Worker(new URL("../shadow-save-worker.mjs", import.meta.url), {
    workerData: {
      shadow: h.root,
      file: dest,
      body: shadowFileBody(f.session.id, "STANDALONE_WORKER_DEFAULT\n".repeat(120)),
      required: true,
      sessionKey: f.session.id,
      cap: 1000,
    },
  });
  const msg = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  await worker.terminate();
  assert.equal(msg.ok, true, msg.error?.message);
  assert.equal(existsSync(raw.path), true, "standalone worker with default options must preserve raw under recovered lock");
  assert.equal(existsSync(`${raw.path}.meta.json`), true);
});

test("revived sibling session's live registered .pending marker survives another session's rotation sweep", async (t) => {
  const h = runtime(t);
  const siblingDir = join(h.root, "revived-sibling");
  const callerDir = join(h.root, "caller-session");
  mkdirSync(siblingDir, { recursive: true, mode: 0o700 });
  mkdirSync(callerDir, { recursive: true, mode: 0o700 });
  // Simulate stale dead owner file while sibling actually registered a live pending backup in this process.
  writeFileSync(join(siblingDir, "owner"), "999999999", { mode: 0o600 });
  const liveCut = join(siblingDir, "cut-3001-abcdef12.txt");
  const livePending = `${liveCut}.pending`;
  registerLivePendingBackup(liveCut);
  t.after(() => unregisterLivePendingBackup(liveCut));
  writeFileSync(livePending, JSON.stringify({ v: 1, state: "inflight", pid: process.pid }), { mode: 0o600 });

  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "3".repeat(48) }) + "\n", { mode: 0o600 });
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "caller-session", cap: 1024 * 1024 });
  assert.equal(existsSync(livePending), true, "live registered sibling .pending marker must never be swept");
});

test("existing destination .pending fails closed, legacy '1' markers reclaim, and recovered lock sweeps standalone 0-byte/'1'", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "marker-modes");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. Existing standalone destination marker must NOT be swept under owned lock before markCutPendingLocked(open "wx").
  const destCut = join(dir, "cut-4001-11111111.txt");
  writeFileSync(`${destCut}.pending`, "1", { mode: 0o600 });
  assert.throws(() => saveShadowTransaction({
    shadow: h.root,
    file: destCut,
    body: shadowFileBody("marker-modes", "SHOULD_FAIL\n".repeat(40)),
    required: true,
    sessionKey: "marker-modes",
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  }), /EEXIST/);
  assert.equal(existsSync(destCut), false, "existing destination .pending must prevent publishing over it");
  unlinkSync(`${destCut}.pending`);

  // 2. Legacy df6ff02 cut accompanied by literal "1" marker is reclaimable as orphan under keepLegacyCuts.
  const legacyOrphanCut = join(dir, "cut-4002-22222222.txt");
  writeShadowFile(legacyOrphanCut, shadowFileBody("marker-modes", "LEGACY_ORPHAN_BODY\n".repeat(120)), {}, { root: h.root });
  writeFileSync(`${legacyOrphanCut}.pending`, "1", { mode: 0o600 });
  const rot = rotateShadow({
    dir: h.root,
    incomingBytes: 1500,
    protectPath: join(dir, "cut-4003-33333333.txt"),
    sessionKey: "marker-modes",
    cap: 2000,
    keepLegacyCuts: true,
  });
  assert.equal(rot.ok, true);
  assert.equal(existsSync(legacyOrphanCut), false, "df6ff02 literal '1' cut must be reclaimed as orphan");
  assert.equal(existsSync(`${legacyOrphanCut}.pending`), false);

  // 3. Standalone 0-byte and "1" markers are NOT swept under non-exclusive recovered lock (preventing stale-sweep TOCTOU),
  // and ARE swept immediately once exclusive lock resumes.
  const zeroMarker = join(dir, "cut-4004-44444444.txt.pending");
  const oneMarker = join(dir, "cut-4005-55555555.txt.pending");
  writeFileSync(zeroMarker, "", { mode: 0o600 });
  writeFileSync(oneMarker, "1", { mode: 0o600 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "4".repeat(48) }) + "\n", { mode: 0o600 });
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "marker-modes", cap: 1024 * 1024 });
  assert.equal(existsSync(zeroMarker), true, "recovered lock must defer standalone .pending sweep");
  assert.equal(existsSync(oneMarker), true, "recovered lock must defer standalone .pending sweep");
  unlinkSync(lockFile);
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "marker-modes", cap: 1024 * 1024 });
  assert.equal(existsSync(zeroMarker), false, "standalone 0-byte marker must be swept under exclusive lock");
  assert.equal(existsSync(oneMarker), false, "standalone '1' marker must be swept under exclusive lock");
});

test("queued managed-worker saves preserve FIFO queue position across main-thread reclaim handoff", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const dir = dirname(engine.rawSeen.get(engine.rawKey(f.session, "long")).path);
  const obsolete = captureOwnedToolResult({ dir, root: h.root, toolCallId: "queue-obsolete", text: "OBSOLETE\n".repeat(200) });
  assert.ok(obsolete.ok);

  process.env.SPINE_SHADOW_MAX_BYTES = "1000";
  const cut1 = freshShadowFile("cut", f.session.id);
  const cut2 = freshShadowFile("cut", f.session.id);
  const p1 = engine.shadowProtection(engine.stateFor(f.agent()), f.session);
  const [r1, r2] = await Promise.all([
    engine.saveShadowAsync(
      [createUserMessage({ content: [{ type: "text", text: "QUEUED_SAVE_ONE\n".repeat(120) }] })],
      true,
      cut1,
      f.session.id,
      p1.protectPaths,
      undefined,
      p1.rotationIO,
    ),
    engine.saveShadowAsync(
      [createUserMessage({ content: [{ type: "text", text: "QUEUED_SAVE_TWO\n".repeat(120) }] })],
      true,
      cut2,
      f.session.id,
      [...p1.protectPaths, cut1],
      undefined,
      p1.rotationIO,
    ),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(existsSync(cut1), true);
  assert.equal(existsSync(cut2), true);
  assert.equal(existsSync(obsolete.path), false);
});

test("saturating 4,096 session bus slots preserves ordinary reclamation and Count-Min Max-Sketch overflow rollback protection", async (t) => {
  const h = runtime(t);
  // Actually fill all 4,096 insert-only slots in shadowRawPinBus v6 via readSessionRawPinSeq.
  const fillBody = JSON.stringify({ v: 1, seq: 1, pins: {} });
  for (let i = 0; i < 4100; i += 1) {
    const fDir = join(h.root, `bus-sat-${i}`);
    mkdirSync(fDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(fDir, ".spine-raw-pins.json"), fillBody, { mode: 0o600 });
    assert.equal(readSessionRawPinSeq(fDir), 1);
    unlinkSync(join(fDir, ".spine-raw-pins.json"));
  }
  const bus = new BigInt64Array(shadowRawPinBusBuffer());
  const filled = Array.from({ length: 4096 }, (_, i) => bus[5 + 2 * i]).filter((v) => v !== 0n).length;
  assert.equal(filled, 4096, "all 4,096 insert-only bus slots must be saturated");

  // Overflow session rollback protection must survive >1,200 additional overflow observations with zero eviction!
  const rbDir = join(h.root, "overflow-rb-target");
  mkdirSync(rbDir, { recursive: true, mode: 0o700 });
  const rbSeed = captureOwnedToolResult({ dir: rbDir, root: h.root, toolCallId: "ov-seed", text: "SEED\n".repeat(40) });
  assert.ok(rbSeed.ok);
  const rbWatermark = readSessionRawPinSeq(rbDir);
  const rbDispatchLedger = readFileSync(join(rbDir, ".spine-raw-pins.json"), "utf8");
  const rbLate = captureOwnedToolResult({ dir: rbDir, root: h.root, toolCallId: "ov-late", text: "LATE\n".repeat(40) });
  assert.ok(rbLate.ok);
  assert.equal(readSessionRawPinSeq(rbDir), 2);
  for (let i = 0; i < 1200; i += 1) {
    const oDir = join(h.root, `overflow-extra-${i}`);
    mkdirSync(oDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(oDir, ".spine-raw-pins.json"), fillBody, { mode: 0o600 });
    assert.equal(readSessionRawPinSeq(oDir), 1);
    unlinkSync(join(oDir, ".spine-raw-pins.json"));
  }
  writeFileSync(join(rbDir, ".spine-raw-pins.json"), rbDispatchLedger, { mode: 0o600 });
  // Use a tight 400B cap so used (560B+) + incoming (360B+) exceeds cap and forces reclamation;
  // rbLate must survive solely due to Count-Min Max-Sketch rollback detection.
  assert.throws(() => saveShadowTransaction({
    shadow: h.root,
    file: join(rbDir, "cut-5000-00000000.txt"),
    body: shadowFileBody("overflow-rb-target", "RB_SAVE\n".repeat(40)),
    required: true,
    sessionKey: "overflow-rb-target",
    cap: 400,
    rotationIO: { protectCurrentRawAfterSeq: rbWatermark },
  }), /shadow backup is full/);
  assert.equal(existsSync(rbLate.path), true, "overflow sketch must force-protect late raw past 1,200+ overflow sessions");
  // Clean up rbDir's live backups so they don't consume post-sat-session's tight 1200B root cap.
  for (const name of fs.readdirSync(rbDir)) {
    try { unlinkSync(join(rbDir, name)); } catch {}
  }

  const dir = join(h.root, "post-sat-session");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const obsolete = captureOwnedToolResult({ dir, root: h.root, toolCallId: "post-sat-obsolete", text: "OLD\n".repeat(250) });
  assert.ok(obsolete.ok);
  const watermark = readSessionRawPinSeq(dir);
  const dest = join(dir, "cut-5001-11111111.txt");
  const saved = saveShadowTransaction({
    shadow: h.root,
    file: dest,
    body: shadowFileBody("post-sat-session", "NEW_REQUIRED_CUT\n".repeat(40)),
    required: true,
    sessionKey: "post-sat-session",
    cap: 1200,
    rotationIO: { protectCurrentRawAfterSeq: watermark },
  });
  assert.equal(saved.ok, true, "required save must not fail as full after 4,096+ session tags");
  assert.equal(existsSync(dest), true);
  assert.equal(existsSync(obsolete.path), false, "obsolete raw must still be reclaimed after session bus saturation");
});

test("recovery paths reject a replacement raw/meta pair with a different hash after 65-session LRU eviction", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine, ctx } = h.engine({}, "local");
  engine.ensurePruneGuard();
  engine.stateFor(f.agent());
  h.capture(engine, f);
  const original = "RECOVER_FIRST_TRUSTED\n".repeat(80);
  const round = f.round("recover-evict-id", { turn: 2, text: original });
  const first = engine.captureOne(f.session, f.session.eventAt(round[1]));
  assert.equal(first.ok, true);

  // Evict session via normal 65-session LRU, then replace BOTH raw + meta files externally with a valid second pair.
  for (let i = 0; i < 65; i += 1) {
    engine.stateFor({ session: { id: `rec-filler-${i}` } });
  }
  assert.equal(engine.sessionState.has(f.session.id), false);
  assert.equal(engine.sessionTables.has(f.session.id), false);
  const dir = dirname(first.path);
  unlinkSync(first.path);
  unlinkSync(`${first.path}.meta.json`);
  const replacement = captureOwnedToolResult({
    dir,
    root: h.root,
    toolCallId: "recover-evict-id",
    text: "EXTERNAL_REPLACEMENT_BODY\n".repeat(80),
  });
  assert.equal(replacement.ok, true);

  // Both recoverVisibleRaw and recoverVisibleRawBatch must reject the mismatched replacement.
  engine.recoverVisibleRaw(f.session);
  const recovered = engine.rawSeen.get(engine.rawKey(f.session, "recover-evict-id"));
  assert.equal(recovered?.ok, false);
  assert.equal(recovered?.reason, "hash-mismatch");
  assert.equal(engine.rawVerifiedSet(f.session).has("recover-evict-id"), false);

  engine.rawSeen.delete(engine.rawKey(f.session, "recover-evict-id"));
  const batch = engine.recoverVisibleRawBatch(f.session, {}, 0, 10, ["recover-evict-id"]);
  assert.equal(batch.progressed, false);
  const recoveredBatch = engine.rawSeen.get(engine.rawKey(f.session, "recover-evict-id"));
  assert.equal(recoveredBatch?.ok, false);
  assert.equal(recoveredBatch?.reason, "hash-mismatch");

  const markerMsg = createToolResultMessage({ callId: "recover-evict-id", content: [{ type: "text", text: PRUNE_MARKER }] });
  const [restored] = engine.restoreRawMessages([markerMsg], f.session.id);
  assert.equal(restored.content[0].text.includes("EXTERNAL_REPLACEMENT_BODY"), false);
  const prunesBefore = h.pruneCalls;
  ctx.get("toolResultPruner").pruneSession(f.session);
  assert.equal(h.pruneCalls, prunesBefore);
});

test("sibling session revived during another session's rotation keeps both its pending cut body and marker", async (t) => {
  const h = runtime(t);
  const siblingDir = join(h.root, "sibling-revive");
  const rotDir = join(h.root, "rot-caller");
  mkdirSync(siblingDir, { recursive: true, mode: 0o700 });
  mkdirSync(rotDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(siblingDir, "owner"), "999999999", { mode: 0o600 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "5".repeat(48) }) + "\n", { mode: 0o600 });

  const body = join(siblingDir, "cut-6001-abcdef12.txt");
  let saved = null;
  rotateShadow({
    dir: h.root,
    sessionKey: "rot-caller",
    cap: 1000,
    incomingBytes: 1001,
    alive: (pid) => {
      if (!saved && pid === 999999999) {
        registerLivePendingBackup(body);
        t.after(() => unregisterLivePendingBackup(body));
        saved = saveShadowTransaction({
          shadow: h.root,
          file: body,
          body: shadowFileBody("sibling-revive", "SIBLING_LIVE_BODY\n".repeat(80)),
          required: true,
          sessionKey: "sibling-revive",
          cap: 99999,
          rotationIO: { markPendingCut: true },
        });
      }
      return pid === process.pid;
    },
  });
  assert.equal(saved?.ok, true);
  assert.equal(existsSync(body), true, "revived sibling's pending cut body must not be deleted by rotation");
  assert.equal(existsSync(`${body}.pending`), true, "revived sibling's pending marker must survive rotation");
});

test("concurrent rotation during saveShadowTransaction body write cannot sweep its active .pending marker", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "inflight-sweep");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "6".repeat(48) }) + "\n", { mode: 0o600 });
  const dest = join(dir, "cut-7001-abcdef12.txt");

  const origOpen = fs.openSync;
  let sweptDuringWrite = null;
  const mock = t.mock.method(fs, "openSync", (p, ...args) => {
    if (sweptDuringWrite === null && typeof p === "string" && basename(p).startsWith(".cut-7001-abcdef12.txt-") && p.endsWith(".tmp")) {
      sweptDuringWrite = false;
      rotateShadow({ dir: h.root, sessionKey: "inflight-sweep", cap: 1000, incomingBytes: 0 });
      sweptDuringWrite = !existsSync(`${dest}.pending`);
    }
    return origOpen.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  const saved = saveShadowTransaction({
    shadow: h.root,
    file: dest,
    body: shadowFileBody("inflight-sweep", "INFLIGHT_BODY\n".repeat(80)),
    required: true,
    sessionKey: "inflight-sweep",
    cap: 1000,
    rotationIO: { markPendingCut: true },
  });
  assert.equal(saved.ok, true);
  assert.equal(sweptDuringWrite, false, "concurrent rotation must not sweep active saveShadowTransaction .pending");
  assert.equal(existsSync(dest), true);
  assert.equal(existsSync(`${dest}.pending`), true);
  clearSessionCutPending(dir, "cut-7001-abcdef12.txt", h.root);
  assert.equal(existsSync(`${dest}.pending`), false);
});

test("default saveShadowTransaction fails closed on existing destination .pending and recovered-lock pins raise floorSeq", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "default-dest-and-floor");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = join(dir, "cut-8001-11111111.txt");
  writeFileSync(`${dest}.pending`, "1", { mode: 0o600 });
  assert.throws(() => saveShadowTransaction({
    shadow: h.root,
    file: dest,
    body: shadowFileBody("default-dest-and-floor", "SHOULD_FAIL_DEFAULT\n".repeat(40)),
    required: true,
    sessionKey: "default-dest-and-floor",
    cap: 1024 * 1024,
  }), /EEXIST/);
  assert.equal(existsSync(dest), false, "default saveShadowTransaction must refuse publishing over existing .pending");
  unlinkSync(`${dest}.pending`);

  // Under a recovered (non-exclusive) lock, recordSessionRawPin writes an immutable
  // append-only journal entry so independent overlapping writers never roll seq backward.
  const seed = captureOwnedToolResult({ dir, root: h.root, toolCallId: "floor-seed", text: "SEED\n".repeat(50) });
  assert.equal(seed.ok, true);
  const watermark = readSessionRawPinSeq(dir);
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "7".repeat(48) }) + "\n", { mode: 0o600 });
  const cap1 = captureOwnedToolResult({ dir, root: h.root, toolCallId: "floor-rec-1", text: "REC1\n".repeat(50) });
  const cap2 = captureOwnedToolResult({ dir, root: h.root, toolCallId: "floor-rec-2", text: "REC2\n".repeat(50) });
  assert.equal(cap1.ok, true);
  assert.equal(cap2.ok, true);
  assert.equal(readSessionRawPinSeq(dir), watermark + 2);
  unlinkSync(lockFile);
  // Exclusive rotation at watermark + 1 must still protect cap2 (seq watermark + 2).
  rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-8002-22222222.txt"),
    sessionKey: "default-dest-and-floor",
    cap: 1000,
    protectCurrentRawAfterSeq: watermark + 1,
  });
  assert.equal(existsSync(cap2.path), true, "append-only shared-lock journal pin must survive owned-lock rotation");
});

test("separate-bus standalone worker preserves registered pending cut and dead-sibling unknown markers survive sweep", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "separate-bus-cut");
  const deadDir = join(h.root, "dead-unknown-sibling");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(deadDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(deadDir, "owner"), "999999999", { mode: 0o600 });

  // 1. Standalone worker (no shared rawPinBus -> separate busId, same OS PID) must preserve parent's registered cut + marker.
  const liveCut = join(dir, "cut-9001-aaaaaaaa.txt");
  registerLivePendingBackup(liveCut);
  t.after(() => unregisterLivePendingBackup(liveCut));
  const savedParent = saveShadowTransaction({
    shadow: h.root,
    file: liveCut,
    body: shadowFileBody("separate-bus-cut", "PARENT_LIVE_CUT\n".repeat(120)),
    required: true,
    sessionKey: "separate-bus-cut",
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  });
  assert.equal(savedParent.ok, true);

  const workerDest = join(dir, "cut-9002-bbbbbbbb.txt");
  const worker = new Worker(new URL("../shadow-save-worker.mjs", import.meta.url), {
    workerData: {
      shadow: h.root,
      file: workerDest,
      body: shadowFileBody("separate-bus-cut", "STANDALONE_WORKER_CUT\n".repeat(120)),
      required: true,
      sessionKey: "separate-bus-cut",
      cap: 1000,
    },
  });
  const msg = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  await worker.terminate();
  assert.equal(msg.ok, true, msg.error?.message);
  assert.equal(existsSync(liveCut), true, "separate-bus standalone worker must not delete live pending cut");
  assert.equal(existsSync(`${liveCut}.pending`), true, "separate-bus standalone worker must not delete live pending marker");

  // 2. Dead-sibling sweep must preserve a standalone nonempty 'unknown' marker.
  const unknownMarker = join(deadDir, "cut-9003-cccccccc.txt.pending");
  writeFileSync(unknownMarker, JSON.stringify({ v: 99, state: "future-format" }), { mode: 0o600 });
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "separate-bus-cut", cap: 1024 * 1024 });
  assert.equal(existsSync(unknownMarker), true, "dead-sibling sweep must preserve standalone nonempty unknown marker");
});

test("destination EEXIST fails before rotation and commitSelectedSpan never deletes pre-existing backup on EEXIST", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "dest-eexist-guard");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const oldCut = join(dir, "cut-9100-00000000.txt");
  writeShadowFile(oldCut, shadowFileBody("dest-eexist-guard", "OLD_RECLAIMABLE\n".repeat(100)), {}, { root: h.root });
  const occupied = join(dir, "cut-9101-11111111.txt");
  registerLivePendingBackup(occupied);
  t.after(() => unregisterLivePendingBackup(occupied));
  saveShadowTransaction({
    shadow: h.root,
    file: occupied,
    body: shadowFileBody("dest-eexist-guard", "OCCUPIED_LIVE_CUT\n".repeat(80)),
    required: true,
    sessionKey: "dest-eexist-guard",
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  });

  // 1. Pre-rotation check: saving to occupied destination fails with EEXIST BEFORE reclaiming oldCut.
  assert.throws(() => saveShadowTransaction({
    shadow: h.root,
    file: occupied,
    body: shadowFileBody("dest-eexist-guard", "DUPLICATE_DEST\n".repeat(100)),
    required: true,
    sessionKey: "dest-eexist-guard",
    cap: 1000,
  }), /EEXIST/);
  assert.equal(existsSync(oldCut), true, "destination EEXIST must fail before rotating older backups");
  assert.equal(existsSync(occupied), true);
  assert.equal(existsSync(`${occupied}.pending`), true);

  // 2. commitSelectedSpan targeting occupied destination must NOT delete occupied body or its .pending marker.
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const fDir = dirname(engine.rawSeen.get(engine.rawKey(f.session, "long")).path);
  const fOccupied = join(fDir, "cut-9102-22222222.txt");
  registerLivePendingBackup(fOccupied);
  t.after(() => unregisterLivePendingBackup(fOccupied));
  saveShadowTransaction({
    shadow: h.root,
    file: fOccupied,
    body: shadowFileBody(f.session.id, "OTHER_WRITER_CUT\n".repeat(80)),
    required: true,
    sessionKey: f.session.id,
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  });
  const ev = f.session.snapshotEvents();
  const toolIdx = ev.findIndex((e) => e.type === "tool/result");
  const startSeq = ev[toolIdx - 1].seq;
  const endSeq = ev[toolIdx].seq;
  await assert.rejects(() => engine.commitSelectedSpan(f.agent(), {
    start: startSeq,
    end: endSeq,
    tokens: 5000,
    card: { ok: true, text: "card", needsBackup: true, shadowFile: fOccupied, rawPaths: [] },
  }, new AbortController().signal), /EEXIST/);
  assert.equal(existsSync(fOccupied), true, "commitSelectedSpan EEXIST must never delete pre-existing cut");
  assert.equal(existsSync(`${fOccupied}.pending`), true, "commitSelectedSpan EEXIST must never delete pre-existing .pending");
});

test("bus v5 retains rollback protection past 16 same-set sessions and rejects seeded rawSeen identity mismatch", async (t) => {
  const h = runtime(t);
  const targetDir = join(h.root, "rollback-target-session");
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const seed = captureOwnedToolResult({ dir: targetDir, root: h.root, toolCallId: "rb-seed", text: "SEED\n".repeat(60) });
  assert.equal(seed.ok, true);
  const watermark = readSessionRawPinSeq(targetDir);
  const dispatchLedger = readFileSync(join(targetDir, ".spine-raw-pins.json"), "utf8");
  const late = captureOwnedToolResult({ dir: targetDir, root: h.root, toolCallId: "rb-late", text: "LATE\n".repeat(60) });
  assert.equal(late.ok, true);

  // Fill 500 distinct session directories (guaranteed >= 16 collisions in targetDir's bucket under any 256-set hash)
  // and verify bumpSessionRawPinEpoch stays strictly monotonic.
  let prevEpoch = bumpSessionRawPinEpoch();
  for (let i = 0; i < 500; i += 1) {
    const otherDir = join(h.root, `bus-v5-other-${i}`);
    mkdirSync(otherDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(otherDir, ".spine-raw-pins.json"), JSON.stringify({ v: 1, seq: 1, pins: {} }), { mode: 0o600 });
    readSessionRawPinSeq(otherDir);
    const nextEpoch = bumpSessionRawPinEpoch();
    assert.ok(nextEpoch > prevEpoch, "bumpSessionRawPinEpoch must remain strictly monotonic");
    prevEpoch = nextEpoch;
  }

  // Restore targetDir's dispatch-time ledger (rollback) and run a tight required save: late raw must survive!
  writeFileSync(join(targetDir, ".spine-raw-pins.json"), dispatchLedger, { mode: 0o600 });
  const saved = saveShadowTransaction({
    shadow: h.root,
    file: join(targetDir, "cut-9201-11111111.txt"),
    body: shadowFileBody("rollback-target-session", "ROLLBACK_SAVE\n".repeat(80)),
    required: true,
    sessionKey: "rollback-target-session",
    cap: 1000,
    rotationIO: { protectCurrentRawAfterSeq: watermark },
  });
  assert.equal(saved.ok, true);
  assert.equal(existsSync(late.path), true, "rollback detection must survive 500+ other sessions without eviction loss");

  // Seeded inconsistent rawSeen entry must still be refused by cachedCaptureFor & captureOne.
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const orig = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  engine.rawSeen.set(engine.rawKey(f.session, "long"), { ...orig, sha256: "0".repeat(64) });
  const markerEv = {
    seq: 9999,
    type: "tool/result",
    data: { turn: 3, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: PRUNE_MARKER }] }) },
  };
  const refused = engine.cachedCaptureFor(f.session, markerEv);
  assert.equal(refused?.ok, false);
  assert.equal(refused?.reason, "hash-mismatch");
});

test("temp unlink failures after linkSync roll back cleanly, contention preserves older backups, and paused shared-lock journals advance past concurrent watermarks", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r8-atomicity");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. Body staging temp unlink failure after linkSync rolls back destination so retry succeeds instead of EEXIST.
  const dest1 = join(dir, "cut-9301-11111111.txt");
  const origUnlink = fs.unlinkSync;
  let injectedBodyUnlink = false;
  let mock = t.mock.method(fs, "unlinkSync", (p) => {
    if (!injectedBodyUnlink && basename(String(p)).startsWith(".cut-9301-11111111.txt-") && String(p).endsWith(".tmp")) {
      injectedBodyUnlink = true;
      throw Object.assign(new Error("injected body temp EIO"), { code: "EIO" });
    }
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveShadowTransaction({
      shadow: h.root,
      file: dest1,
      body: shadowFileBody("r8-atomicity", "RETRY_ME\n".repeat(40)),
      required: true,
      sessionKey: "r8-atomicity",
      cap: 1024 * 1024,
      rotationIO: { markPendingCut: true },
    }), /EIO/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedBodyUnlink, true);
  assert.equal(existsSync(dest1), false, "failed temp unlink must roll back published body");
  assert.equal(existsSync(`${dest1}.pending`), false, "failed save must clean up its own pending marker");
  const retry1 = saveShadowTransaction({
    shadow: h.root,
    file: dest1,
    body: shadowFileBody("r8-atomicity", "RETRY_ME\n".repeat(40)),
    required: true,
    sessionKey: "r8-atomicity",
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  });
  assert.equal(retry1.ok, true, "retry after rolled-back body temp unlink failure must succeed");
  clearSessionCutPending(dir, "cut-9301-11111111.txt", h.root);

  // 2. Marker staging temp unlink failure after linkSync fails closed without stranding an nlink=2 marker.
  const dest2 = join(dir, "cut-9302-22222222.txt");
  let injectedMarkerUnlink = false;
  mock = t.mock.method(fs, "unlinkSync", (p) => {
    if (!injectedMarkerUnlink && basename(String(p)).startsWith(".cut-9302-22222222.txt.pending-") && String(p).endsWith(".tmp")) {
      injectedMarkerUnlink = true;
      throw Object.assign(new Error("injected marker temp EIO"), { code: "EIO" });
    }
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveShadowTransaction({
      shadow: h.root,
      file: dest2,
      body: shadowFileBody("r8-atomicity", "DEFAULT_SAVE\n".repeat(40)),
      required: true,
      sessionKey: "r8-atomicity",
      cap: 1024 * 1024,
    }), /EIO/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedMarkerUnlink, true);
  assert.equal(existsSync(dest2), false, "body must not be published when marker temp unlink fails");
  assert.equal(existsSync(`${dest2}.pending`), false, "marker must be rolled back when temp unlink fails");

  // 3. Contention after preflight (winner publishes during loser's writeShadowOwner) rejects loser BEFORE rotating older backups.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "8".repeat(48) }) + "\n", { mode: 0o600 });
  const oldBackup = join(dir, "cut-9303-33333333.txt");
  assert.equal(saveShadowTransaction({
    shadow: h.root,
    file: oldBackup,
    body: shadowFileBody("r8-atomicity", "OLDER_BACKUP\n".repeat(40)),
    required: true,
    sessionKey: "r8-atomicity",
    cap: 1024 * 1024,
  }).ok, true);
  const contested = join(dir, "cut-9304-44444444.txt");
  const origOpen = fs.openSync;
  const origRename = fs.renameSync;
  let winnerTriggered = false;
  let winnerSaved = null;
  mock = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!winnerTriggered && typeof p === "string" && p.includes(".cut-9304-44444444.txt.pending-") && p.endsWith(".tmp")) {
      winnerTriggered = true;
      winnerSaved = saveShadowTransaction({
        shadow: h.root,
        file: contested,
        body: shadowFileBody("r8-atomicity", "WINNER_PAYLOAD\n".repeat(40)),
        required: true,
        sessionKey: "r8-atomicity",
        cap: 1024 * 1024,
        rotationIO: { markPendingCut: true },
      });
    }
    return origOpen.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveShadowTransaction({
      shadow: h.root,
      file: contested,
      body: shadowFileBody("r8-atomicity", "LOSER_PAYLOAD\n".repeat(40)),
      required: true,
      sessionKey: "r8-atomicity",
      cap: 100,
      rotationIO: { markPendingCut: true },
    }), /EEXIST/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(winnerSaved?.ok, true);
  assert.equal(existsSync(oldBackup), true, "contending loser must fail with EEXIST before rotating older backups");
  assert.equal(readFileSync(contested, "utf8").includes("WINNER_PAYLOAD"), true);

  // 4. Paused shared-lock journal writer sees concurrent higher watermark and republishes above it.
  const late = captureOwnedToolResult({ dir, root: h.root, toolCallId: "late-journal", text: "LATE_J\n".repeat(50) });
  assert.equal(late.ok, true);
  let concurrentWatermark = 0;
  let pausedOnce = false;
  mock = t.mock.method(fs, "renameSync", (src, dst) => {
    if (!pausedOnce && /\.spine-raw-pin-\d+/.test(String(dst))) {
      pausedOnce = true;
      assert.equal(captureOwnedToolResult({ dir, root: h.root, toolCallId: "peer-j1", text: "P1\n".repeat(40) }).ok, true);
      assert.equal(captureOwnedToolResult({ dir, root: h.root, toolCallId: "peer-j2", text: "P2\n".repeat(40) }).ok, true);
      concurrentWatermark = readSessionRawPinSeq(dir);
    }
    return origRename(src, dst);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(recordSessionRawPin(dir, late.path, h.root), true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(pausedOnce, true);
  assert.ok(readSessionRawPinSeq(dir) > concurrentWatermark, "paused journal pin must advance strictly past concurrent watermark");
  unlinkSync(lockFile);
  rotateShadow({
    dir: h.root,
    incomingBytes: 2000,
    protectPath: join(dir, "cut-9305-55555555.txt"),
    sessionKey: "r8-atomicity",
    cap: 100,
    protectCurrentRawAfterSeq: concurrentWatermark,
  });
  assert.equal(existsSync(late.path), true, "late raw pinned after concurrent watermark must survive owned-lock rotation");
});

test("Round 9 invariants: pin failure keeps published raw pair, EEXIST preserves winner owner, compaction read stays consistent, interrupted staging pair sweeps, and malformed rawSeen is rejected", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r9-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. Pin journal EIO after body+meta publication must NEVER delete the published valid raw/meta pair.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "9".repeat(48) }) + "\n", { mode: 0o600 });
  const origRename = fs.renameSync;
  let injectedPinEio = false;
  let mock = t.mock.method(fs, "renameSync", (src, dst) => {
    if (!injectedPinEio && /\.spine-raw-pin-\d+/.test(String(dst))) {
      injectedPinEio = true;
      throw Object.assign(new Error("injected journal EIO"), { code: "EIO" });
    }
    return origRename(src, dst);
  });
  syncBuiltinESMExports();
  let failedCap;
  try {
    failedCap = captureOwnedToolResult({ dir, root: h.root, toolCallId: "r9-peer-raw", text: "PEER_VERIFIED_BODY\n".repeat(40) });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedPinEio, true);
  assert.equal(failedCap.ok, false);
  const verifiedPair = readRawToolResult({ dir, toolCallId: "r9-peer-raw", tighten: false });
  assert.equal(verifiedPair.ok, true, "pin error must never delete an already-published valid raw/meta pair");

  // 2. EEXIST loser on an initially ownerless session must reserve BEFORE writing owner,
  // never overwriting or removing the winner's session owner.
  const ownerlessDir = join(h.root, "r9-ownerless");
  mkdirSync(ownerlessDir, { recursive: true, mode: 0o700 });
  const contested = join(ownerlessDir, "cut-9401-11111111.txt");
  const origOpen2 = fs.openSync;
  let winnerDone = false;
  mock = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!winnerDone && typeof p === "string" && p.includes(".cut-9401-11111111.txt.pending-") && p.endsWith(".tmp")) {
      winnerDone = true;
      const w = saveShadowTransaction({
        shadow: h.root,
        file: contested,
        body: shadowFileBody("r9-ownerless", "WINNER_OWNER\n".repeat(40)),
        required: true,
        sessionKey: "r9-ownerless",
        cap: 1024 * 1024,
        rotationIO: { markPendingCut: true },
      });
      assert.equal(w.ok, true);
      writeFileSync(join(ownerlessDir, "owner"), "222222", { mode: 0o600 });
    }
    return origOpen2.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveShadowTransaction({
      shadow: h.root,
      file: contested,
      body: shadowFileBody("r9-ownerless", "LOSER_OWNER\n".repeat(40)),
      required: true,
      sessionKey: "r9-ownerless",
      cap: 1024 * 1024,
      rotationIO: { markPendingCut: true },
    }), /EEXIST/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(join(ownerlessDir, "owner"), "utf8").trim(), "222222", "EEXIST loser must never overwrite or remove winner's session owner");
  unlinkSync(lockFile);

  // 3. Interrupted dead-writer staging pair (nlink=2: marker + its own .tmp) is recovered on owned sweep,
  // while an external hardlink to a marker is still refused.
  const deadCut = join(dir, "cut-9402-22222222.txt");
  const deadPending = `${deadCut}.pending`;
  const deadStaging = join(dir, `.cut-9402-22222222.txt.pending-${"a".repeat(16)}.tmp`);
  writeFileSync(deadStaging, JSON.stringify({ v: 1, state: "inflight", pid: 999999999 }), { mode: 0o600 });
  linkSync(deadStaging, deadPending);
  const extCut = join(dir, "cut-9403-33333333.txt");
  const extPending = `${extCut}.pending`;
  const extHardlink = join(dir, "external-hardlink.txt");
  writeFileSync(extPending, JSON.stringify({ v: 1, state: "inflight", pid: 999999999 }), { mode: 0o600 });
  linkSync(extPending, extHardlink);

  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "r9-invariants", cap: 1024 * 1024 });
  assert.equal(existsSync(deadPending), false, "interrupted dead-writer staging pair marker must be recovered on owned sweep");
  assert.equal(existsSync(deadStaging), false, "interrupted dead-writer staging temp must be removed on owned sweep");
  assert.equal(existsSync(extPending), true, "externally hardlinked marker must remain untouched");
  assert.equal(existsSync(extHardlink), true);

  // 4. Linkless fallback must fail closed when removing its staging temp fails with EIO.
  const linklessCut = join(dir, "cut-9404-44444444.txt");
  const origLink = fs.linkSync;
  const origUnlink = fs.unlinkSync;
  const linkMock = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).endsWith("cut-9404-44444444.txt.pending")) {
      throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    }
    return origLink(src, dst);
  });
  const unlinkMock = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).includes(".cut-9404-44444444.txt.pending-") && String(p).endsWith(".tmp")) {
      throw Object.assign(new Error("staging unlink EIO"), { code: "EIO" });
    }
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveShadowTransaction({
      shadow: h.root,
      file: linklessCut,
      body: shadowFileBody("r9-invariants", "LINKLESS_EIO\n".repeat(40)),
      required: true,
      sessionKey: "r9-invariants",
      cap: 1024 * 1024,
      rotationIO: { markPendingCut: true },
    }), /EIO/);
  } finally {
    linkMock.mock.restore();
    unlinkMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(linklessCut), false);

  // 5. Malformed seeded ok:true rawSeen record missing bytes & path with conflicting hash must be refused everywhere.
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const malformed = { ok: true, toolCallId: "long", sha256: "0".repeat(64) };
  engine.rawSeen.set(engine.rawKey(f.session, "long"), malformed);
  const markerEv = {
    seq: 9999,
    type: "tool/result",
    data: { turn: 3, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: PRUNE_MARKER }] }) },
  };
  assert.equal(engine.cachedCaptureFor(f.session, markerEv)?.ok, false);
  assert.equal(engine.pinCachedRaw(f.session, malformed)?.ok, false);
  engine.rawSeen.set(engine.rawKey(f.session, "long"), malformed);
  assert.equal(engine.captureOne(f.session, markerEv)?.ok, false);
});

test("Round 10 invariants: shared rotation skips decisions log, meta closeSync EIO keeps raw, conflicting captures reject on hardlink and linkless, missing-path/retryable cache rejected", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r10-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. Shared rotation must skip current spine-decisions.jsonl even though it lives in the shadow root.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "a".repeat(48) }) + "\n", { mode: 0o600 });
  assert.equal(appendDecision(h.root, { kind: "test-decision", note: "X".repeat(800) }), true);
  const decisionsPath = join(h.root, "spine-decisions.jsonl");
  assert.equal(existsSync(decisionsPath), true);
  rotateShadow({ dir: h.root, incomingBytes: 500, sessionKey: "r10-invariants", cap: 400 });
  assert.equal(existsSync(decisionsPath), true, "shared rotation must never unlink spine-decisions.jsonl");

  // 2. closeSync EIO after metadata renameSync must not delete the published raw body.
  const origClose = fs.closeSync;
  let sawMetaRename = false;
  let injectedCloseEio = false;
  const origRename = fs.renameSync;
  const renMock = t.mock.method(fs, "renameSync", (src, dst) => {
    if (String(dst).endsWith(".meta.json")) sawMetaRename = true;
    return origRename(src, dst);
  });
  const closeMock = t.mock.method(fs, "closeSync", (fd) => {
    if (sawMetaRename && !injectedCloseEio) {
      injectedCloseEio = true;
      origClose(fd);
      throw Object.assign(new Error("injected closeSync EIO"), { code: "EIO" });
    }
    return origClose(fd);
  });
  syncBuiltinESMExports();
  let closeErrCap;
  try {
    closeErrCap = captureOwnedToolResult({ dir, root: h.root, toolCallId: "r10-close-meta", text: "CLOSE_META_BODY\n".repeat(40) });
  } finally {
    renMock.mock.restore();
    closeMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedCloseEio, true);
  assert.equal(closeErrCap.ok, false);
  assert.equal(readRawToolResult({ dir, toolCallId: "r10-close-meta", tighten: false }).ok, true, "raw body must survive metadata closeSync EIO");

  // 3. Conflicting overlapping captures for same toolCallId must fail with duplicate-tool-call-id on BOTH hardlink and linkless paths.
  const origLink = fs.linkSync;
  for (const linkless of [false, true]) {
    const id = linkless ? "r10-conflict-linkless" : "r10-conflict-hardlink";
    let winnerStarted = false;
    let winnerCap = null;
    const hookMock = t.mock.method(fs, "linkSync", (src, dst) => {
      if (!winnerStarted && String(dst).endsWith(".txt")) {
        winnerStarted = true;
        winnerCap = captureOwnedToolResult({ dir, root: h.root, toolCallId: id, text: "WINNER_BODY\n".repeat(40) });
        assert.equal(winnerCap.ok, true);
      }
      if (linkless && String(dst).includes(dir)) {
        throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
      }
      return origLink(src, dst);
    });
    syncBuiltinESMExports();
    let loserCap;
    try {
      loserCap = captureOwnedToolResult({ dir, root: h.root, toolCallId: id, text: "CONFLICTING_LOSER_BODY\n".repeat(40) });
    } finally {
      hookMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(loserCap.ok, false, `conflicting capture loser must fail (linkless=${linkless})`);
    assert.equal(loserCap.reason, "duplicate-tool-call-id");
    const stored = readRawToolResult({ dir, toolCallId: id, tighten: false });
    assert.equal(stored.ok, true);
    assert.equal(stored.sha256, winnerCap.sha256, `winner body must remain intact (linkless=${linkless})`);
  }
  unlinkSync(lockFile);

  // 4. Terminated managed worker recovery clears its stranded LIVE_PENDING registration so owned sweep recovers its 2-link staging pair.
  const deadWorkerOwner = "c".repeat(48);
  const strandedCut = join(dir, "cut-9501-11111111.txt");
  const strandedPending = `${strandedCut}.pending`;
  const strandedTmp = join(dir, `.cut-9501-11111111.txt.pending-${"b".repeat(16)}.tmp`);
  writeFileSync(strandedTmp, JSON.stringify({ v: 1, state: "inflight", pid: process.pid, owner: deadWorkerOwner }), { mode: 0o600 });
  linkSync(strandedTmp, strandedPending);
  const w = new Worker(`
    import { parentPort, workerData } from "node:worker_threads";
    import { attachShadowRawPinBus, registerLivePendingBackup } from ${JSON.stringify(new URL("../shadow.js", import.meta.url).href)};
    attachShadowRawPinBus(workerData.rawPinBus);
    registerLivePendingBackup(workerData.file);
    parentPort.postMessage("registered");
    setTimeout(() => {}, 60000);
  `, {
    eval: true,
    workerData: { spineWorker: 1, spineOwner: deadWorkerOwner, rawPinBus: shadowRawPinBusBuffer(), file: strandedCut },
  });
  await new Promise((resolve) => w.once("message", resolve));
  await w.terminate();
  // Before worker recovery, stranded registration protects the pair; after recovery, owned sweep removes it.
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "r10-invariants", cap: 1024 * 1024 });
  assert.equal(existsSync(strandedPending), true);
  recoverTimedOutShadowWorker(h.root, deadWorkerOwner);
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "r10-invariants", cap: 1024 * 1024 });
  assert.equal(existsSync(strandedPending), false, "recovered worker's stranded 2-link staging pair must be swept");
  assert.equal(existsSync(strandedTmp), false);

  // 5. Missing-path (matching hash/bytes) and retryable/unrecoverable missing-bytes seeded rawSeen records must be refused.
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const realRec = engine.rawSeen.get(engine.rawKey(f.session, "long"));
  const noPath = { ok: true, toolCallId: "long", bytes: realRec.bytes, sha256: realRec.sha256 };
  const markerEv = {
    seq: 9999,
    type: "tool/result",
    data: { turn: 3, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: PRUNE_MARKER }] }) },
  };
  assert.equal(engine.matchesTrustedRawIdentity(f.session, "long", noPath), false);
  engine.rawSeen.set(engine.rawKey(f.session, "long"), noPath);
  assert.equal(engine.cachedCaptureFor(f.session, markerEv)?.ok, false);
  assert.equal(engine.pinCachedRaw(f.session, noPath)?.ok, false);
  engine.rawSeen.set(engine.rawKey(f.session, "long"), { ok: true, toolCallId: "long", retryable: true, sha256: "0".repeat(64) });
  assert.equal(engine.cachedCaptureFor(f.session, markerEv)?.ok, false);
  engine.rawSeen.set(engine.rawKey(f.session, "long"), { ok: true, toolCallId: "long", unrecoverable: true, sha256: "0".repeat(64) });
  assert.equal(engine.cachedCaptureFor(f.session, markerEv)?.ok, false);
});

test("Round 11 invariants: overflow rollback preserved across repin, post-rename fstat EIO keeps pair, saturated worker overflow cleaned, EEXIST missing-meta retryable, linkless orphan/tmp cleanup, cache-miss trusted path check", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r11-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. Overflow rollback (2 -> 1) + fresh-module unrelated repin must raise floorSeq=2 and preserve late raw;
  //    meanwhile MAX_SAFE_INTEGER sketch collisions on a fresh overflow dir must still allow seq=1.
  const overflowDir = join(h.root, "r11-overflow");
  const collisionDir = join(h.root, "r11-collision");
  mkdirSync(overflowDir, { recursive: true, mode: 0o700 });
  mkdirSync(collisionDir, { recursive: true, mode: 0o700 });
  const sharedBus = new SharedArrayBuffer(shadowRawPinBusBuffer().byteLength);
  const view = new BigInt64Array(sharedBus);
  view[1] = 0x112233445566n;
  for (let i = 0; i < 4096; i += 1) {
    view[5 + i * 2] = BigInt(i + 1);
    view[5 + i * 2 + 1] = 1n;
  }
  const shadowUrl = new URL("../shadow.js", import.meta.url).href;
  const rawUrl = new URL("../raw.js", import.meta.url).href;
  const runWorker = (code, workerData) => new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true, workerData });
    let result;
    worker.on("message", (msg) => { result = msg; });
    worker.on("error", reject);
    worker.on("exit", (codeExit) => {
      if (codeExit !== 0) reject(new Error(`worker exited with ${codeExit}`));
      else resolve(result);
    });
  });
  const step1 = await runWorker(`
    import { parentPort, workerData } from "node:worker_threads";
    import { attachShadowRawPinBus } from ${JSON.stringify(shadowUrl)};
    import { captureOwnedToolResult } from ${JSON.stringify(rawUrl)};
    attachShadowRawPinBus(workerData.bus);
    const r1 = captureOwnedToolResult({ dir: workerData.dir, root: workerData.root, toolCallId: "r11-old", text: "OLD_BODY\\n".repeat(40) });
    const r2 = captureOwnedToolResult({ dir: workerData.dir, root: workerData.root, toolCallId: "r11-late", text: "LATE_BODY\\n".repeat(40) });
    parentPort.postMessage({ r1, r2 });
  `, { bus: sharedBus, dir: overflowDir, root: h.root });
  assert.equal(step1.r1.ok, true);
  assert.equal(step1.r2.ok, true);
  // External rollback of .spine-raw-pins.json from seq=2 back to seq=1 (missing r11-late).
  writeFileSync(
    join(overflowDir, ".spine-raw-pins.json"),
    JSON.stringify({ v: 1, seq: 1, pins: { [rawName("r11-old")]: 1 } }),
    { mode: 0o600 },
  );
  // Fresh module (empty localObservedRawPinSeq) pins an unrelated raw under the same shared bus.
  const step2 = await runWorker(`
    import { parentPort, workerData } from "node:worker_threads";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    import { attachShadowRawPinBus, saveShadowTransaction, shadowFileBody } from ${JSON.stringify(shadowUrl)};
    import { captureOwnedToolResult } from ${JSON.stringify(rawUrl)};
    attachShadowRawPinBus(workerData.bus);
    const r3 = captureOwnedToolResult({ dir: workerData.dir, root: workerData.root, toolCallId: "r11-other", text: "OTHER_BODY\\n".repeat(40) });
    const ledger = JSON.parse(readFileSync(join(workerData.dir, ".spine-raw-pins.json"), "utf8"));
    const tx = saveShadowTransaction({
      shadow: workerData.root,
      file: join(workerData.dir, "cut-9601-11111111.txt"),
      body: shadowFileBody("r11-overflow", "CUT_BODY\\n".repeat(40)),
      required: false,
      sessionKey: "r11-overflow",
      cap: 600,
      rotationIO: { protectCurrentRawAfterSeq: 1 },
    });
    parentPort.postMessage({ r3, ledger, tx });
  `, { bus: sharedBus, dir: overflowDir, root: h.root });
  assert.equal(step2.r3.ok, true);
  assert.equal(step2.ledger.seq, 2);
  assert.equal(step2.ledger.floorSeq, 2, "overflow rollback must raise floorSeq=2 on repin");
  assert.equal(existsSync(step1.r2.path), true, "late raw must survive capacity-constrained save after overflow rollback + repin");
  assert.equal(existsSync(`${step1.r2.path}.meta.json`), true);
  // Fill entire 2x2048 Count-Min Sketch with MAX_SAFE_INTEGER and ensure fresh overflow session still pins at seq=1.
  const sketchStart = 5 + 4096 * 2;
  for (let i = 0; i < 2 * 2048; i += 1) view[sketchStart + i] = BigInt(Number.MAX_SAFE_INTEGER);
  const step3 = await runWorker(`
    import { parentPort, workerData } from "node:worker_threads";
    import { attachShadowRawPinBus, readSessionRawPinSeq } from ${JSON.stringify(shadowUrl)};
    import { captureOwnedToolResult } from ${JSON.stringify(rawUrl)};
    attachShadowRawPinBus(workerData.bus);
    const res = captureOwnedToolResult({ dir: workerData.dir, root: workerData.root, toolCallId: "r11-fresh", text: "FRESH\\n".repeat(30) });
    parentPort.postMessage({ res, seq: readSessionRawPinSeq(workerData.dir) });
  `, { bus: sharedBus, dir: collisionDir, root: h.root });
  assert.equal(step3.res.ok, true);
  assert.equal(step3.seq, 1, "MAX_SAFE_INTEGER sketch collisions must never overflow fresh overflow session");

  // 2. Post-rename fstatSync EIO in writeShadowFileLocked(metaPath) must keep BOTH raw and meta intact.
  const origRename = fs.renameSync;
  const origFstat = fs.fstatSync;
  let sawMetaRename = false;
  let peerVerified = false;
  let injectedFstatEio = false;
  const renMock = t.mock.method(fs, "renameSync", (src, dst) => {
    const out = origRename(src, dst);
    if (String(dst).endsWith(`${rawName("r11-fstat-meta")}.meta.json`)) {
      const peerRead = readRawToolResult({ dir, toolCallId: "r11-fstat-meta", tighten: false });
      peerVerified = peerRead.ok === true;
      recordSessionRawPin(dir, rawName("r11-fstat-meta"), h.root);
      sawMetaRename = true;
    }
    return out;
  });
  const fstatMock = t.mock.method(fs, "fstatSync", (fd, ...args) => {
    if (sawMetaRename && !injectedFstatEio) {
      injectedFstatEio = true;
      throw Object.assign(new Error("injected post-rename fstatSync EIO"), { code: "EIO" });
    }
    return origFstat.call(fs, fd, ...args);
  });
  syncBuiltinESMExports();
  let fstatErr = null;
  try {
    captureOwnedToolResult({ dir, root: h.root, toolCallId: "r11-fstat-meta", text: "POST_RENAME_FSTAT_BODY\n".repeat(40) });
  } catch (error) {
    fstatErr = error;
  } finally {
    renMock.mock.restore();
    fstatMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(peerVerified, true);
  assert.equal(injectedFstatEio, true);
  assert.equal(fstatErr?.code, "ESHADOWACCESS");
  assert.equal(readRawToolResult({ dir, toolCallId: "r11-fstat-meta", tighten: false }).ok, true, "post-rename fstatSync EIO must leave both raw and meta intact");

  // 3. Saturated 512-slot LIVE_PENDING table: worker overflow registrations must be cleared by recoverTimedOutShadowWorker.
  const satPaths = [];
  for (let i = 0; i < 512; i += 1) {
    const p = join(dir, `cut-${7000 + i}-00000001.txt`);
    registerLivePendingBackup(p);
    satPaths.push(p);
  }
  const deadWorkerOwner = "d".repeat(48);
  const ovCut = join(dir, "cut-9602-22222222.txt");
  const ovPending = `${ovCut}.pending`;
  const ovTmp = join(dir, `.cut-9602-22222222.txt.pending-${"e".repeat(16)}.tmp`);
  writeFileSync(ovTmp, JSON.stringify({ v: 1, state: "inflight", pid: process.pid, owner: deadWorkerOwner }), { mode: 0o600 });
  linkSync(ovTmp, ovPending);
  try {
    const ovWorker = new Worker(`
      import { parentPort, workerData } from "node:worker_threads";
      import { attachShadowRawPinBus, registerLivePendingBackup } from ${JSON.stringify(shadowUrl)};
      attachShadowRawPinBus(workerData.rawPinBus);
      registerLivePendingBackup(workerData.file1);
      registerLivePendingBackup(workerData.file2);
      parentPort.postMessage("overflow-registered");
      setTimeout(() => {}, 60000);
    `, {
      eval: true,
      workerData: {
        spineWorker: 1,
        spineOwner: deadWorkerOwner,
        rawPinBus: shadowRawPinBusBuffer(),
        file1: ovCut,
        file2: join(dir, "cut-9603-33333333.txt"),
      },
    });
    await new Promise((resolve) => ovWorker.once("message", resolve));
    await ovWorker.terminate();
  } finally {
    for (const p of satPaths) unregisterLivePendingBackup(p);
  }
  // Before worker recovery, leaked overflow protects the dead worker's 2-link pair; after recovery it sweeps cleanly.
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "r11-invariants", cap: 1024 * 1024 });
  assert.equal(existsSync(ovPending), true);
  writeFileSync(join(h.root, ".spine-rotation.lock"), JSON.stringify({ v: 1, pid: process.pid, id: deadWorkerOwner }) + "\n", { mode: 0o600 });
  assert.equal(recoverTimedOutShadowWorker(h.root, deadWorkerOwner), true);
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "r11-invariants", cap: 1024 * 1024 });
  assert.equal(existsSync(ovPending), false, "recovered worker overflow must allow owned sweep of stranded 2-link pair");
  assert.equal(existsSync(ovTmp), false);

  // 3b. Cross-owner overflow unregister must NOT strip another owner's live slot on the same path.
  const sharedPath = join(dir, "cut-9604-44444444.txt");
  const sharedPending = `${sharedPath}.pending`;
  writeFileSync(sharedPending, JSON.stringify({ v: 1, state: "inflight", pid: process.pid }), { mode: 0o600 });
  registerLivePendingBackup(sharedPath);
  const satPaths2 = [];
  for (let i = 0; i < 511; i += 1) {
    const p = join(dir, `cut-${7600 + i}-00000001.txt`);
    registerLivePendingBackup(p);
    satPaths2.push(p);
  }
  try {
    await runWorker(`
      import { parentPort, workerData } from "node:worker_threads";
      import { attachShadowRawPinBus, registerLivePendingBackup, unregisterLivePendingBackup } from ${JSON.stringify(shadowUrl)};
      attachShadowRawPinBus(workerData.rawPinBus);
      registerLivePendingBackup(workerData.file);
      unregisterLivePendingBackup(workerData.file);
      parentPort.postMessage("done");
    `, { spineWorker: 1, spineOwner: "1".repeat(48), rawPinBus: shadowRawPinBusBuffer(), file: sharedPath });
  } finally {
    for (const p of satPaths2) unregisterLivePendingBackup(p);
  }
  // Main thread's registration of sharedPath must STILL be intact (so rotateShadow preserves sharedPending).
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "r11-invariants", cap: 1024 * 1024 });
  assert.equal(existsSync(sharedPending), true, "another owner unregistering an overflowed path must not clear main thread's live slot");
  unregisterLivePendingBackup(sharedPath);
  rotateShadow({ dir: h.root, incomingBytes: 0, sessionKey: "r11-invariants", cap: 1024 * 1024 });
  assert.equal(existsSync(sharedPending), false, "after main thread unregisters, orphan marker sweeps cleanly with zero leaked overflow");

  // 4. Same-body EEXIST contention before winner writes metaPath must return retryable missing-meta and recover on retry.
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  const longEv = f.session.surface.nodes
    .map((seq) => f.session.eventAt(seq))
    .find((ev) => ev?.type === "tool/result" && ev.data?.message?.toolCallId === "long");
  const longDir = join(h.root, f.session.id);
  const longRawPath = join(longDir, rawName("long"));
  const longText = longEv.data.message.content[0].text;
  const origLinkRace = fs.linkSync;
  let triggeredContention = false;
  const raceMock = t.mock.method(fs, "linkSync", (src, dst) => {
    if (!triggeredContention && String(dst).endsWith(rawName("long"))) {
      triggeredContention = true;
      // Simulate winner publishing raw body right before loser's linkSync (meta not yet renamed).
      writeFileSync(longRawPath, longText, { mode: 0o600 });
    }
    return origLinkRace(src, dst);
  });
  syncBuiltinESMExports();
  let loserCap;
  try {
    loserCap = engine.captureOne(f.session, longEv);
  } finally {
    raceMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(triggeredContention, true);
  assert.equal(loserCap.ok, false);
  assert.equal(loserCap.reason, "missing-meta");
  assert.equal(loserCap.retryable, true, "EEXIST missing-meta must be retryable so cache is not poisoned");
  // Winner now completes meta publication; next captureOne must succeed instead of returning cached failure.
  const winnerCap = captureOwnedToolResult({
    dir: longDir,
    root: h.root,
    toolCallId: "long",
    text: longText,
  });
  assert.equal(winnerCap.ok, true);
  const retryCap = engine.captureOne(f.session, longEv);
  assert.equal(retryCap.ok, true, "second captureOne after winner finishes meta must succeed");

  // 5. Linkless FS: (a) under shared guard, missing-meta preserves live owner and never unlinks across retries;
  //    (b) staging unlink EIO and staging closeSync EIO leave zero stranded .tmp files;
  //    (c) post-publish fstatSync EIO on raw (before metaPath) rolls back raw cleanly so retry succeeds.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "f".repeat(48) }) + "\n", { mode: 0o600 });
  const origLink = fs.linkSync;
  const linklessMock = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes(dir)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  syncBuiltinESMExports();
  try {
    const liveOrphanId = "r11-linkless-live-orphan";
    const liveOrphanPath = join(dir, rawName(liveOrphanId));
    writeFileSync(liveOrphanPath, "", { mode: 0o600 });
    writeFileSync(join(dir, "owner"), String(process.ppid), { mode: 0o600 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = captureOwnedToolResult({ dir, root: h.root, toolCallId: liveOrphanId, text: "LIVE_ORPHAN_BODY\n".repeat(30) });
      assert.equal(refused.ok, false);
      assert.equal(refused.reason, "missing-meta");
      assert.equal(refused.retryable, true);
      assert.equal(readFileSync(join(dir, "owner"), "utf8"), String(process.ppid), "shared missing-meta refusal must preserve live session owner across retries");
      assert.equal(existsSync(liveOrphanPath), true, "shared missing-meta refusal must never unlink in-flight raw");
    }

    const origUnlink = fs.unlinkSync;
    let injectedTmpEio = false;
    const tmpUnlinkMock = t.mock.method(fs, "unlinkSync", (p) => {
      if (!injectedTmpEio && String(p).includes(`.${rawName("r11-linkless-eio")}-`) && String(p).endsWith(".tmp")) {
        injectedTmpEio = true;
        throw Object.assign(new Error("one-shot staging unlink EIO"), { code: "EIO" });
      }
      return origUnlink(p);
    });
    syncBuiltinESMExports();
    let eioCap;
    try {
      eioCap = captureOwnedToolResult({ dir, root: h.root, toolCallId: "r11-linkless-eio", text: "LINKLESS_TMP_EIO\n".repeat(30) });
    } finally {
      tmpUnlinkMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(injectedTmpEio, true);
    assert.equal(eioCap.ok, false);
    assert.equal(eioCap.retryable, true);
    const strandedTmps = readdirSync(dir).filter((n) => n.includes(`.${rawName("r11-linkless-eio")}-`) && n.endsWith(".tmp"));
    assert.deepEqual(strandedTmps, [], "one-shot staging unlink EIO on linkless FS must not strand .tmp file");

    // (5b-2) staging closeSync EIO on linkless path must still remove .tmp via saved stagedIdentity.
    const origCloseStage = fs.closeSync;
    const origOpenStage = fs.openSync;
    const stagePrefix = `.${rawName("r11-stage-close")}-`;
    const stageFds = new Set();
    let injectedStageClose = false;
    const openStageMock = t.mock.method(fs, "openSync", (p, ...args) => {
      const fd = origOpenStage.call(fs, p, ...args);
      if (String(p).includes(stagePrefix) && String(p).endsWith(".tmp")) stageFds.add(fd);
      return fd;
    });
    const closeStageMock = t.mock.method(fs, "closeSync", (fd) => {
      if (!injectedStageClose && stageFds.has(fd)) {
        injectedStageClose = true;
        stageFds.delete(fd);
        origCloseStage(fd);
        throw Object.assign(new Error("staging closeSync EIO"), { code: "EIO" });
      }
      return origCloseStage(fd);
    });
    syncBuiltinESMExports();
    let stageCloseCap;
    try {
      stageCloseCap = captureOwnedToolResult({ dir, root: h.root, toolCallId: "r11-stage-close", text: "STAGE_CLOSE_BODY\n".repeat(30) });
    } finally {
      openStageMock.mock.restore();
      closeStageMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(injectedStageClose, true);
    assert.equal(stageCloseCap.ok, false);
    assert.equal(stageCloseCap.retryable, true);
    const strandedCloseTmps = readdirSync(dir).filter((n) => n.includes(stagePrefix) && n.endsWith(".tmp"));
    assert.deepEqual(strandedCloseTmps, [], "staging closeSync EIO on linkless FS must not strand .tmp file");

    // (5c) Post-publish fstatSync EIO on raw body (before metaPath exists) must roll back raw so retry succeeds.
    const rawFstatId = "r11-raw-fstat";
    const rawFstatPath = join(dir, rawName(rawFstatId));
    const origFsyncRaw = fs.fsyncSync;
    const origFstatRaw = fs.fstatSync;
    const origOpenRaw = fs.openSync;
    let rawWxFd = -1;
    let sawRawFsync = false;
    let injectedRawFstat = false;
    const openRawMock = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
      const fd = origOpenRaw.call(fs, p, flags, ...rest);
      if (String(p).endsWith(rawName(rawFstatId)) && flags === "wx") rawWxFd = fd;
      return fd;
    });
    const fsyncRawMock = t.mock.method(fs, "fsyncSync", (fd) => {
      const out = origFsyncRaw(fd);
      if (fd === rawWxFd) sawRawFsync = true;
      return out;
    });
    const fstatRawMock = t.mock.method(fs, "fstatSync", (fd, ...args) => {
      if (sawRawFsync && !injectedRawFstat && fd === rawWxFd) {
        injectedRawFstat = true;
        throw Object.assign(new Error("post-raw fstatSync EIO"), { code: "EIO" });
      }
      return origFstatRaw.call(fs, fd, ...args);
    });
    syncBuiltinESMExports();
    let rawFstatErr = null;
    try {
      captureOwnedToolResult({ dir, root: h.root, toolCallId: rawFstatId, text: "RAW_FSTAT_BODY\n".repeat(30) });
    } catch (error) {
      rawFstatErr = error;
    } finally {
      openRawMock.mock.restore();
      fsyncRawMock.mock.restore();
      fstatRawMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(injectedRawFstat, true);
    assert.equal(rawFstatErr?.code, "ESHADOWACCESS");
    // On a genuinely linkless directory, peers never adopt pre-metadata raws,
    // so post-publish fstatSync EIO before metaPath rolls back raw cleanly and retry succeeds.
    assert.equal(existsSync(rawFstatPath), false, "linkless post-publish fstatSync EIO before metaPath must roll back raw cleanly");
    const rawRetry = captureOwnedToolResult({ dir, root: h.root, toolCallId: rawFstatId, text: "RAW_FSTAT_BODY\n".repeat(30) });
    assert.equal(rawRetry.ok, true, "retry after rolled-back linkless post-raw fstatSync EIO must succeed");
    assert.equal(readRawToolResult({ dir, toolCallId: rawFstatId, tighten: false }).ok, true);
  } finally {
    linklessMock.mock.restore();
    syncBuiltinESMExports();
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 6. Shadow-root change + cache miss must enforce trusted path in captureOne, recoverVisibleRaw, and recoverVisibleRawBatch.
  const altRoot = `${h.root}-alt`;
  const altDir = join(altRoot, f.session.id);
  mkdirSync(altDir, { recursive: true, mode: 0o700 });
  const savedShadow = process.env.SPINE_SHADOW_DIR;
  try {
    // Seed identical raw/meta at altRoot for the already-trusted toolCallId "long".
    const altWrite = captureOwnedToolResult({
      dir: altDir,
      root: altRoot,
      toolCallId: "long",
      text: longEv.data.message.content[0].text,
    });
    assert.equal(altWrite.ok, true);
    process.env.SPINE_SHADOW_DIR = altRoot;

    const mapKey = engine.rawKey(f.session, "long");
    engine.rawSeen.delete(mapKey);
    const capAlt = engine.captureOne(f.session, longEv);
    assert.equal(capAlt.ok, false, "captureOne on cache miss must reject mismatched trusted path");
    assert.equal(capAlt.reason, "hash-mismatch");

    engine.rawSeen.delete(mapKey);
    engine.recoverVisibleRaw(f.session);
    const recAlt = engine.rawSeen.get(mapKey);
    assert.equal(recAlt?.ok, false, "recoverVisibleRaw must reject mismatched trusted path");
    assert.equal(recAlt?.reason, "hash-mismatch");

    engine.rawSeen.delete(mapKey);
    engine.recoverVisibleRawBatch(f.session, {}, 0, 10);
    const batchAlt = engine.rawSeen.get(mapKey);
    assert.equal(batchAlt?.ok, false, "recoverVisibleRawBatch must reject mismatched trusted path");
    assert.equal(batchAlt?.reason, "hash-mismatch");
  } finally {
    if (savedShadow === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow;
    fs.rmSync(altRoot, { recursive: true, force: true });
  }
});

test("Round 13 invariants: unreadable meta never unlinks or rebinds, ENOENT/2-link/pruned shared races stay retryable, cut post-publish fstat EIO rolls back cleanly", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r13-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. Owned capture with EIO on readFileSync(metaPath) and false existsSync(metaPath) must NEVER unlink or rebind.
  const id1 = "r13-meta-eio";
  const initial = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: "ORIGINAL_BODY\n".repeat(30) });
  assert.equal(initial.ok, true);
  const meta1 = `${initial.path}.meta.json`;
  const origExists = fs.existsSync;
  const origOpen = fs.openSync;
  const exMock = t.mock.method(fs, "existsSync", (p) => (String(p).endsWith(meta1.slice(-30)) ? false : origExists(p)));
  const openMock = t.mock.method(fs, "openSync", (p, ...args) => {
    if (String(p).endsWith(meta1.slice(-30))) throw Object.assign(new Error("meta EIO"), { code: "EIO" });
    return origOpen.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  let eioRebind;
  try {
    eioRebind = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: "DIFFERENT_BODY\n".repeat(30) });
  } finally {
    exMock.mock.restore();
    openMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(eioRebind.ok, false);
  assert.equal(eioRebind.reason, "unreadable-meta");
  assert.equal(eioRebind.retryable, true);
  const after1 = readRawToolResult({ dir, toolCallId: id1, tighten: false });
  assert.equal(after1.ok, true, "transient metadata EIO must never delete or rebind existing verified pair");
  assert.equal(after1.sha256, initial.sha256);

  // 2. Shared guard races: (a) 2-link in-flight raw before metaPath; (b) PRUNE_MARKER while metaPath absent;
  //    (c) ENOENT on meta read right before meta lands — ALL must return retryable missing-meta and succeed on retry.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "e".repeat(48) }) + "\n", { mode: 0o600 });
  try {
    const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine } = h.engine({}, "local");
    const longEv = f.session.surface.nodes
      .map((seq) => f.session.eventAt(seq))
      .find((ev) => ev?.type === "tool/result" && ev.data?.message?.toolCallId === "long");
    const sDir = join(h.root, f.session.id);
    mkdirSync(sDir, { recursive: true, mode: 0o700 });
    const longText = longEv.data.message.content[0].text;
    const rawPath = join(sDir, rawName("long"));
    const tmpLink = join(sDir, `.${rawName("long")}-1111111111111111.tmp`);

    // (2a) 2-link raw before tmp unlink and meta write.
    writeFileSync(rawPath, longText, { mode: 0o600 });
    linkSync(rawPath, tmpLink);
    const twoLinkFirst = engine.captureOne(f.session, longEv);
    assert.equal(twoLinkFirst.ok, false);
    assert.equal(twoLinkFirst.reason, "missing-meta");
    assert.equal(twoLinkFirst.retryable, true, "shared reader on 2-link in-flight raw must not cache permanent unwritable");
    unlinkSync(tmpLink);

    // (2b) PRUNE_MARKER capture while metaPath is still absent.
    const markerEv = {
      seq: 9998,
      type: "tool/result",
      data: { turn: 3, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: PRUNE_MARKER }] }) },
    };
    const prunedFirst = engine.captureOne(f.session, markerEv);
    assert.equal(prunedFirst.ok, false);
    assert.equal(prunedFirst.reason, "missing-meta");
    assert.equal(prunedFirst.retryable, true, "shared marker-only capture before metaPath must stay retryable");

    // Finish publishing metaPath; both normal and marker captures must now succeed.
    writeFileSync(
      `${rawPath}.meta.json`,
      JSON.stringify({ toolCallId: "long", bytes: Buffer.byteLength(longText), sha256: initial.sha256 ? undefined : "", ...(() => {
        const capCheck = captureOwnedToolResult({ dir: join(h.root, "r13-hash-helper"), root: h.root, toolCallId: "long", text: longText });
        return { bytes: capCheck.bytes, sha256: capCheck.sha256 };
      })() }),
      { mode: 0o600 },
    );
    const afterPruned = engine.captureOne(f.session, markerEv);
    assert.equal(afterPruned.ok, true, "retry after winner finishes metaPath must succeed");

    // (2c) ENOENT on meta read immediately followed by meta landing must NOT misclassify as bad-meta.
    const id2 = "r13-enoent-race";
    const ev2 = {
      seq: 9999,
      type: "tool/result",
      data: { turn: 3, message: createToolResultMessage({ callId: id2, content: [{ type: "text", text: "RACE_SAME_BODY\n".repeat(20) }] }) },
    };
    const raw2 = join(sDir, rawName(id2));
    const meta2 = `${raw2}.meta.json`;
    const body2 = "RACE_SAME_BODY\n".repeat(20);
    const helper2 = captureOwnedToolResult({ dir: join(h.root, "r13-hash-helper"), root: h.root, toolCallId: id2, text: body2 });
    let contended = false;
    let landed = false;
    const origLink2 = fs.linkSync;
    const origOpen2 = fs.openSync;
    const publishMeta = () => writeFileSync(meta2,
      JSON.stringify({ toolCallId: id2, bytes: helper2.bytes, sha256: helper2.sha256 }), { flag: "wx", mode: 0o600 });
    const linkRace = t.mock.method(fs, "linkSync", (src, dst) => {
      if (!contended && String(dst).endsWith(rawName(id2))) {
        writeFileSync(raw2, body2, { flag: "wx", mode: 0o600 });
        // Both names must survive the publication and Windows ACL probes
        // for this race to exercise the descriptor open itself.
        publishMeta();
        contended = true;
      }
      return origLink2(src, dst);
    });
    const openRace = t.mock.method(fs, "openSync", (p, ...args) => {
      if (!contended || landed || !String(p).endsWith(`${rawName(id2)}.meta.json`))
        return origOpen2(p, ...args);
      unlinkSync(meta2);
      try { return origOpen2(p, ...args); }
      catch (error) {
        assert.equal(error.code, "ENOENT");
        landed = true;
        publishMeta();
        throw error;
      }
    });
    syncBuiltinESMExports();
    unlinkSync(lockFile);
    let enoentFirst;
    try {
      enoentFirst = engine.captureOne(f.session, ev2);
    } finally {
      linkRace.mock.restore();
      openRace.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(contended, true);
    assert.equal(landed, true);
    assert.equal(enoentFirst.ok, false);
    assert.equal(enoentFirst.reason, "missing-meta", "ENOENT must never be misclassified as bad-meta even if meta lands right after");
    assert.equal(enoentFirst.retryable, true);
    assert.equal(engine.captureOne(f.session, ev2).ok, true, "retry after ENOENT race must succeed");
  } finally {
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 3. Post-publish fstatSync EIO on saveShadowTransaction(cut) must roll back BOTH cut file and .pending marker.
  const cutPath = join(dir, "cut-9701-11111111.txt");
  const origLink3 = fs.linkSync;
  const origFstat3 = fs.fstatSync;
  let sawCutLink = false;
  let injectedCutFstat = false;
  const linkMock3 = t.mock.method(fs, "linkSync", (src, dst) => {
    const out = origLink3(src, dst);
    if (String(dst).endsWith("cut-9701-11111111.txt")) sawCutLink = true;
    return out;
  });
  const fstatMock3 = t.mock.method(fs, "fstatSync", (fd, ...args) => {
    if (sawCutLink && !injectedCutFstat) {
      injectedCutFstat = true;
      throw Object.assign(new Error("cut post-publish fstatSync EIO"), { code: "EIO" });
    }
    return origFstat3.call(fs, fd, ...args);
  });
  syncBuiltinESMExports();
  let cutErr = null;
  try {
    saveShadowTransaction({
      shadow: h.root,
      file: cutPath,
      body: shadowFileBody("r13-invariants", "CUT_FSTAT_BODY\n".repeat(30)),
      required: true,
      sessionKey: "r13-invariants",
      cap: 1024 * 1024,
      rotationIO: { markPendingCut: true },
    });
  } catch (error) {
    cutErr = error;
  } finally {
    linkMock3.mock.restore();
    fstatMock3.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedCutFstat, true);
  assert.equal(cutErr?.code, "ESHADOWACCESS");
  assert.equal(existsSync(cutPath), false, "post-publish fstatSync EIO on cut must roll back cut file");
  assert.equal(existsSync(`${cutPath}.pending`), false, "post-publish fstatSync EIO on cut must clean up .pending marker");
  const cutRetry = saveShadowTransaction({
    shadow: h.root,
    file: cutPath,
    body: shadowFileBody("r13-invariants", "CUT_FSTAT_BODY\n".repeat(30)),
    required: true,
    sessionKey: "r13-invariants",
    cap: 1024 * 1024,
    rotationIO: { markPendingCut: true },
  });
  assert.equal(cutRetry.ok, true, "retry of cut after rolled-back post-publish fstatSync EIO must succeed");
});

test("Round 14 invariants: shared meta-fail preserves replacement raw, double-saturated bus fails closed without untagged leak, EEXIST loser preserves live owner, transient EIO and restored trusted root stay recoverable", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r14-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shadowUrl = new URL("../shadow.js", import.meta.url).href;

  // 1. Metadata write failure before rename under shared guard must NEVER unlink a replacement raw inode.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "a".repeat(48) }) + "\n", { mode: 0o600 });
  const id1 = "r14-shared-meta-fail";
  const raw1 = join(dir, rawName(id1));
  const origOpen1 = fs.openSync;
  let replacedRaw = false;
  let replacementIno = 0n;
  const openMock1 = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!replacedRaw && String(p).includes(`.${rawName(id1)}.meta.json-`) && String(p).endsWith(".tmp")) {
      replacedRaw = true;
      // Simulate a concurrent replacement at raw1 before metadata publication fails.
      unlinkSync(raw1);
      writeFileSync(raw1, "PEER_REPLACEMENT_BODY\n", { mode: 0o600 });
      replacementIno = statSync(raw1, { bigint: true }).ino;
      throw Object.assign(new Error("meta staging EIO"), { code: "EIO" });
    }
    return origOpen1.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  let metaFailCap;
  try {
    metaFailCap = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: "ORIG_WRITER_BODY\n".repeat(20) });
  } finally {
    openMock1.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(replacedRaw, true);
  assert.equal(metaFailCap.ok, false);
  assert.equal(existsSync(raw1), true, "outer metadata failure under shared guard must never unlink replacement raw");
  assert.equal(statSync(raw1, { bigint: true }).ino, replacementIno);
  assert.equal(readFileSync(raw1, "utf8"), "PEER_REPLACEMENT_BODY\n");

  // 2. EEXIST loser under shared guard must NOT overwrite a live winner's session owner PID.
  const ownerDir = join(h.root, "r14-owner-race");
  mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(ownerDir, "owner"), String(process.ppid), { mode: 0o600 });
  const id2 = "r14-eexist-owner";
  const raw2 = join(ownerDir, rawName(id2));
  const origLink2 = fs.linkSync;
  let winnerPublishedRaw = false;
  const linkMock2 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (!winnerPublishedRaw && String(dst).endsWith(rawName(id2))) {
      winnerPublishedRaw = true;
      writeFileSync(raw2, "WINNER_RAW_BODY\n", { mode: 0o600 });
    }
    return origLink2(src, dst);
  });
  syncBuiltinESMExports();
  let loserOwnerCap;
  try {
    loserOwnerCap = captureOwnedToolResult({ dir: ownerDir, root: h.root, toolCallId: id2, text: "WINNER_RAW_BODY\n" });
  } finally {
    linkMock2.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(winnerPublishedRaw, true);
  assert.equal(loserOwnerCap.ok, false);
  assert.equal(loserOwnerCap.reason, "missing-meta");
  assert.equal(loserOwnerCap.retryable, true);
  assert.equal(readFileSync(join(ownerDir, "owner"), "utf8"), String(process.ppid), "shared EEXIST loser must preserve live winner PID in owner");
  unlinkSync(lockFile);

  // 3. Double-saturated bus (all 512 LIVE_PENDING + all 512 LIVE_PENDING_OVERFLOW slots full):
  //    additional owner fails closed (register=false, unregister=false) with zero untagged bus[4] leaks.
  const fullBus = new SharedArrayBuffer(shadowRawPinBusBuffer().byteLength);
  const fullView = new BigInt64Array(fullBus);
  fullView[1] = 0x998877665544n;
  const livePendingOffset = 5 + 4096 * 2 + 2 * 2048 + 1024 * 3;
  for (let i = 0; i < 512; i += 1) {
    fullView[livePendingOffset + i * 3] = BigInt(i + 1);
    fullView[livePendingOffset + i * 3 + 1] = 1n;
    fullView[livePendingOffset + i * 3 + 2] = BigInt(10000 + i);
  }
  const overflowOffset = livePendingOffset + 512 * 3;
  for (let i = 0; i < 512; i += 1) {
    fullView[overflowOffset + i * 2] = BigInt(20000 + i);
    fullView[overflowOffset + i * 2 + 1] = 1n;
  }
  const satCheck = await new Promise((resolve, reject) => {
    const w = new Worker(`
      import { parentPort, workerData } from "node:worker_threads";
      import { attachShadowRawPinBus, registerLivePendingBackup, unregisterLivePendingBackup } from ${JSON.stringify(shadowUrl)};
      attachShadowRawPinBus(workerData.bus);
      const reg = registerLivePendingBackup("/tmp/r14-double-sat-cut.txt");
      const unreg = unregisterLivePendingBackup("/tmp/r14-double-sat-cut.txt");
      parentPort.postMessage({ reg, unreg });
    `, { eval: true, workerData: { spineWorker: 1, spineOwner: "9".repeat(48), bus: fullBus } });
    let msg;
    w.on("message", (m) => { msg = m; });
    w.on("error", reject);
    w.on("exit", (code) => (code === 0 ? resolve(msg) : reject(new Error(`exit ${code}`))));
  });
  assert.equal(satCheck.reg, false, "double-saturated live-pending table must fail closed instead of leaking into untagged bus[4]");
  assert.equal(satCheck.unreg, false, "unregistered owner must never decrement another owner's slot");
  assert.equal(fullView[4], 0n, "bus[4] must remain unused (0n)");
  assert.equal(fullView[overflowOffset + 1], 1n, "existing owner overflow count must stay intact");

  // 4. One-shot fstatSync EIO in captureOne AND unreadable-meta EIO in commitSelectedSpan stay retryable.
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  const longEv = f.session.surface.nodes
    .map((seq) => f.session.eventAt(seq))
    .find((ev) => ev?.type === "tool/result" && ev.data?.message?.toolCallId === "long");
  const origLink4 = fs.linkSync;
  const origFstat4 = fs.fstatSync;
  let sawRawLink4 = false;
  let injectedRawFstat4 = false;
  const linkMock4 = t.mock.method(fs, "linkSync", (src, dst) => {
    const out = origLink4(src, dst);
    if (String(dst).endsWith(rawName("long"))) sawRawLink4 = true;
    return out;
  });
  const fstatMock4 = t.mock.method(fs, "fstatSync", (fd, ...args) => {
    if (sawRawLink4 && !injectedRawFstat4) {
      injectedRawFstat4 = true;
      throw Object.assign(new Error("one-shot post-raw fstat EIO"), { code: "EIO" });
    }
    return origFstat4.call(fs, fd, ...args);
  });
  syncBuiltinESMExports();
  let firstCap4;
  try {
    firstCap4 = engine.captureOne(f.session, longEv);
  } finally {
    linkMock4.mock.restore();
    fstatMock4.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedRawFstat4, true);
  assert.equal(firstCap4.ok, false);
  assert.equal(firstCap4.retryable, true, "one-shot fstatSync EIO wrapped in ESHADOWACCESS must stay retryable in captureOne");
  const secondCap4 = engine.captureOne(f.session, longEv);
  assert.equal(secondCap4.ok, true, "captureOne retry after one-shot fstatSync EIO must succeed");

  // 4b. commitSelectedSpan receiving unreadable-meta EIO must preserve retryable: true.
  engine.rawSeen.set(engine.rawKey(f.session, "long"), { ...secondCap4, recovered: true, aclVerified: false });
  const longResultSeq = f.session.surface.nodes.find((seq) => f.session.eventAt(seq)?.data?.message?.toolCallId === "long");
  const longCallSeq = f.session.surface.nodes.find((seq) => {
    const ev = f.session.eventAt(seq);
    return ev?.type === "assistant/message" && (ev.data?.message?.content || []).some((b) => b?.id === "long");
  });
  const origOpen4b = fs.openSync;
  let injectedCutReadEio = false;
  const openMock4b = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!injectedCutReadEio && String(p).endsWith(`${rawName("long")}.meta.json`)) {
      injectedCutReadEio = true;
      throw Object.assign(new Error("transient meta read EIO during cut verification"), { code: "EIO" });
    }
    return origOpen4b.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  let cutVerifyErr = null;
  try {
    await engine.commitSelectedSpan(
      f.agent(),
      {
        start: longCallSeq,
        end: longResultSeq,
        tokens: 3000,
        card: { ok: true, text: "card", shadowFile: freshShadowFile("cut", f.session.id), rawPaths: [], needsBackup: false },
      },
      new AbortController().signal,
      {},
    );
  } catch (error) {
    cutVerifyErr = error;
  } finally {
    openMock4b.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedCutReadEio, true);
  assert.equal(cutVerifyErr?.retryable, true, "commitSelectedSpan must preserve retryable: true on unreadable-meta EIO");
  assert.equal(engine.rawSeen.get(engine.rawKey(f.session, "long"))?.retryable, true);
  assert.equal(engine.captureOne(f.session, longEv).ok, true, "captureOne must recover after transient commitSelectedSpan EIO");

  // 5. Restoring trusted shadow root A after rejecting root B must restore captureOne, recoverVisibleRaw, and recoverVisibleRawBatch without clearing rawSeen.
  const altRoot = `${h.root}-r14-alt`;
  const altDir = join(altRoot, f.session.id);
  mkdirSync(altDir, { recursive: true, mode: 0o700 });
  const savedShadow = process.env.SPINE_SHADOW_DIR;
  try {
    assert.equal(captureOwnedToolResult({ dir: altDir, root: altRoot, toolCallId: "long", text: longEv.data.message.content[0].text }).ok, true);
    const mapKey = engine.rawKey(f.session, "long");

    process.env.SPINE_SHADOW_DIR = altRoot;
    engine.rawSeen.delete(mapKey);
    const badCap = engine.captureOne(f.session, longEv);
    assert.equal(badCap.ok, false);
    assert.equal(badCap.reason, "hash-mismatch");
    assert.equal(badCap.retryable, true);
    process.env.SPINE_SHADOW_DIR = h.root;
    const restoredCap = engine.captureOne(f.session, longEv);
    assert.equal(restoredCap.ok, true, "restoring trusted root A must restore captureOne without clearing rawSeen");

    process.env.SPINE_SHADOW_DIR = altRoot;
    engine.rawSeen.delete(mapKey);
    engine.recoverVisibleRaw(f.session);
    assert.equal(engine.rawSeen.get(mapKey)?.ok, false);
    assert.equal(engine.rawSeen.get(mapKey)?.retryable, true);
    process.env.SPINE_SHADOW_DIR = h.root;
    engine.recoverVisibleRaw(f.session);
    assert.equal(engine.rawSeen.get(mapKey)?.ok, true, "restoring trusted root A must allow recoverVisibleRaw to succeed");

    process.env.SPINE_SHADOW_DIR = altRoot;
    engine.rawSeen.delete(mapKey);
    engine.recoverVisibleRawBatch(f.session, {}, 0, 10);
    assert.equal(engine.rawSeen.get(mapKey)?.ok, false);
    assert.equal(engine.rawSeen.get(mapKey)?.retryable, true);
    process.env.SPINE_SHADOW_DIR = h.root;
    engine.recoverVisibleRawBatch(f.session, {}, 0, 10);
    assert.equal(engine.rawSeen.get(mapKey)?.ok, true, "restoring trusted root A must allow recoverVisibleRawBatch to succeed");
  } finally {
    if (savedShadow === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow;
    fs.rmSync(altRoot, { recursive: true, force: true });
  }
});

test("Round 15 invariants: saturated cut/official callers fail closed, shared no-owner EEXIST preserves winner PID, shared pre-rename meta EIO recovers on retry, cut retry queues and verifiedRaw EIO retryable, owner-first bus slots never leak, warm-cache root switch restores visible recovery", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r15-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shadowUrl = new URL("../shadow.js", import.meta.url).href;

  // 1. Saturated live-pending bus: commitSelectedSpan returns false without calling summarize/saving,
  //    and official summary skips shadow backup creation without stranding a .pending marker.
  const fullBus = new SharedArrayBuffer(shadowRawPinBusBuffer().byteLength);
  const fullView = new BigInt64Array(fullBus);
  fullView[1] = 0x554433221100n;
  const livePendingOffset = 5 + 4096 * 2 + 2 * 2048 + 1024 * 3;
  for (let i = 0; i < 512; i += 1) {
    fullView[livePendingOffset + i * 3] = BigInt(i + 1);
    fullView[livePendingOffset + i * 3 + 1] = 1n;
    fullView[livePendingOffset + i * 3 + 2] = BigInt(30000 + i);
  }
  const overflowOffset = livePendingOffset + 512 * 3;
  for (let i = 0; i < 512; i += 1) {
    fullView[overflowOffset + i * 2] = BigInt(40000 + i);
    fullView[overflowOffset + i * 2 + 1] = 1n;
  }
  const indexUrl = new URL("../index.js", import.meta.url).href;
  const callerSat = await new Promise((resolve, reject) => {
    const w = new Worker(`
      import { parentPort, workerData } from "node:worker_threads";
      import { existsSync, mkdirSync, readdirSync } from "node:fs";
      import { join } from "node:path";
      import { attachShadowRawPinBus } from ${JSON.stringify(shadowUrl)};
      import SpineCompactionEngine, { freshShadowFile } from ${JSON.stringify(indexUrl)};
      attachShadowRawPinBus(workerData.bus);
      process.env.SPINE_SHADOW_DIR = workerData.root;
      const engine = Object.create(SpineCompactionEngine.prototype);
      engine.standDown = () => false;
      engine.ctx = { logger: { warn() {} }, tokenMeter: { estimateMessage: () => 50 }, sessions: { async flush() {} } };
      engine.liveConfig = {};
      engine.rawSeen = new Map();
      engine.engineFor = () => ({ engine: "local", reason: "local" });
      engine.stateFor = () => ({ key: "r15-sat", pendingOfficialBackupPaths: new Set() });
      let summarizeCalled = false;
      engine.summarize = async () => { summarizeCalled = true; return { summary: [{ type: "text", text: "ok" }] }; };
      const session = {
        id: "r15-sat",
        seq: 3,
        surface: { nodes: [0, 1, 2] },
        eventAt(seq) {
          if (seq === 0) return { seq: 0, type: "system/message", data: { message: { role: "system", content: "sys" } } };
          if (seq === 1) return { seq: 1, type: "user/message", data: { message: { role: "user", content: "hi" } } };
          return { seq: 2, type: "assistant/message", data: { message: {
            role: "assistant", source: { kind: "model", provider: "fixture", model: "fixture" },
            content: [{ type: "text", text: "done" }],
          } } };
        },
        snapshotEvents() { return [this.eventAt(0), this.eventAt(1), this.eventAt(2)]; },
      };
      const agent = { session };
      const cutFile = freshShadowFile("cut", "r15-sat");
      const committed = await engine.commitSelectedSpan(agent, {
        start: 2,
        end: 2,
        tokens: 3000,
        card: { ok: true, text: "card", shadowFile: cutFile, rawPaths: [], needsBackup: true },
      }, new AbortController().signal, {});
      // Also test official summary path under saturation: must skip shadow backup creation.
      let officialCalled = false;
      engine.summarizeOfficial = async () => { officialCalled = true; return { summary: [{ type: "text", text: "official" }] }; };
      engine.stateFor = () => ({ key: "r15-sat", pendingOfficialBackupPaths: new Set() });
      engine.shadowProtection = () => ({ protectPaths: [], rotationIO: {} });
      engine.summarize = SpineCompactionEngine.prototype.summarize;
      const officialOut = await engine.summarize({ messages: [{ role: "user", content: "hi" }] }, agent, new AbortController().signal);
      const sDir = join(workerData.root, "r15-sat");
      const files = existsSync(sDir) ? readdirSync(sDir) : [];
      parentPort.postMessage({ committed, summarizeCalled, officialCalled, officialOk: Boolean(officialOut?.summary?.length), files });
    `, { eval: true, workerData: { spineWorker: 1, spineOwner: "8".repeat(48), bus: fullBus, root: h.root } });
    let msg;
    w.on("message", (m) => { msg = m; });
    w.on("error", reject);
    w.on("exit", (code) => (code === 0 ? resolve(msg) : reject(new Error(`exit ${code}`))));
  });
  assert.equal(callerSat.committed, false, "commitSelectedSpan must return false when registerLivePendingBackup fails");
  assert.equal(callerSat.summarizeCalled, false, "commitSelectedSpan must not invoke summarize/save under bus saturation");
  assert.equal(callerSat.officialCalled, true);
  assert.equal(callerSat.officialOk, true);
  assert.deepEqual(callerSat.files, [], "saturated cut/official callers must leave zero backup or .pending files");

  // 2. Owner-first slot reservation: interrupted mid-reservation slots (ownerTag set, count=0) in BOTH
  //    primary and overflow tables are fully reclaimed by recoverTimedOutShadowWorker (no ownerless -1n state).
  const leakBus = new SharedArrayBuffer(shadowRawPinBusBuffer().byteLength);
  const leakView = new BigInt64Array(leakBus);
  leakView[1] = 0x66778899aabbcn;
  const leakRes = await new Promise((resolve, reject) => {
    const w = new Worker(`
      import { parentPort, workerData } from "node:worker_threads";
      import { createHash } from "node:crypto";
      import { attachShadowRawPinBus, recoverTimedOutShadowWorker } from ${JSON.stringify(shadowUrl)};
      attachShadowRawPinBus(workerData.bus);
      const view = new BigInt64Array(workerData.bus);
      const owner = "7".repeat(48);
      const ownerTag = createHash("sha256").update(owner).digest().readBigInt64BE(0) || 1n;
      const pOff = 5 + 4096 * 2 + 2 * 2048 + 1024 * 3;
      const oOff = pOff + 512 * 3;
      // Simulate worker terminated right after CAS(ownerTag: 0 -> ownerTag) before count=1 in both tables.
      view[pOff + 2] = ownerTag;
      view[pOff + 1] = 0n;
      view[oOff] = ownerTag;
      view[oOff + 1] = 0n;
      recoverTimedOutShadowWorker(workerData.root, owner);
      parentPort.postMessage({
        primaryOwner: view[pOff + 2].toString(),
        primaryCount: view[pOff + 1].toString(),
        overflowOwner: view[oOff].toString(),
        overflowCount: view[oOff + 1].toString(),
      });
    `, { eval: true, workerData: { bus: leakBus, root: h.root } });
    let msg;
    w.on("message", (m) => { msg = m; });
    w.on("error", reject);
    w.on("exit", (code) => (code === 0 ? resolve(msg) : reject(new Error(`exit ${code}`))));
  });
  assert.equal(leakRes.primaryOwner, "0", "mid-reservation primary slot must be reclaimed by worker recovery");
  assert.equal(leakRes.overflowOwner, "0", "mid-reservation overflow slot must be reclaimed by worker recovery");

  // 3. Shared-guard EEXIST loser when BOTH start with no owner & no raw must NEVER overwrite winner's owner PID;
  //    AND pre-rename metadata EIO under shared guard recovers cleanly on retry without unlinking replacement raw.
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "b".repeat(48) }) + "\n", { mode: 0o600 });
  try {
    const noOwnerDir = join(h.root, "r15-no-owner");
    mkdirSync(noOwnerDir, { recursive: true, mode: 0o700 });
    const idRace = "r15-no-owner-race";
    const rawRace = join(noOwnerDir, rawName(idRace));
    const origLinkR = fs.linkSync;
    let winnerInterleaved = false;
    const linkRaceMock = t.mock.method(fs, "linkSync", (src, dst) => {
      if (!winnerInterleaved && String(dst).endsWith(rawName(idRace))) {
        winnerInterleaved = true;
        writeFileSync(join(noOwnerDir, "owner"), String(process.ppid), { mode: 0o600 });
        writeFileSync(rawRace, "WINNER_BODY\n", { mode: 0o600 });
      }
      return origLinkR(src, dst);
    });
    syncBuiltinESMExports();
    let loserRes;
    try {
      loserRes = captureOwnedToolResult({ dir: noOwnerDir, root: h.root, toolCallId: idRace, text: "LOSER_BODY\n" });
    } finally {
      linkRaceMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(winnerInterleaved, true);
    assert.equal(loserRes.ok, false);
    assert.equal(loserRes.reason, "missing-meta");
    assert.equal(readFileSync(join(noOwnerDir, "owner"), "utf8"), String(process.ppid), "shared loser entering with no owner must not replace winner PID");

    // Pre-rename metadata EIO under shared guard must recover cleanly on retry with the same body.
    const idMetaEio = "r15-shared-meta-recover";
    const metaBody = "SHARED_META_RECOVER_BODY\n".repeat(20);
    const origOpenM = fs.openSync;
    let injectedMetaOpenEio = false;
    const openMetaMock = t.mock.method(fs, "openSync", (p, ...args) => {
      if (!injectedMetaOpenEio && String(p).includes(`.${rawName(idMetaEio)}.meta.json-`) && String(p).endsWith(".tmp")) {
        injectedMetaOpenEio = true;
        throw Object.assign(new Error("one-shot meta staging EIO"), { code: "EIO" });
      }
      return origOpenM.call(fs, p, ...args);
    });
    syncBuiltinESMExports();
    let fail1;
    try {
      fail1 = captureOwnedToolResult({ dir, root: h.root, toolCallId: idMetaEio, text: metaBody });
    } finally {
      openMetaMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(injectedMetaOpenEio, true);
    assert.equal(fail1.ok, false);
    assert.equal(fail1.retryable, true);
    const recover2 = captureOwnedToolResult({ dir, root: h.root, toolCallId: idMetaEio, text: metaBody });
    assert.equal(recover2.ok, true, "retry after shared-guard pre-rename meta EIO must finish metaPath and succeed");
    assert.equal(readRawToolResult({ dir, toolCallId: idMetaEio, tighten: false }).ok, true);
  } finally {
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 4. commitSelectedSpan transient verifiedRaw EIO sets retryable: true AND queues retryableCaptureSeqs,
  //    and finishTurn({ skipCapture: true }) automatically retries the queued event!
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine } = h.engine({}, "local");
  h.capture(engine, f);
  const longResultSeq = f.session.surface.nodes.find((seq) => f.session.eventAt(seq)?.data?.message?.toolCallId === "long");
  const longCallSeq = f.session.surface.nodes.find((seq) => {
    const ev = f.session.eventAt(seq);
    return ev?.type === "assistant/message" && (ev.data?.message?.content || []).some((b) => b?.id === "long");
  });
  const origReadBody = fs.readFileSync;
  let injectedBodyEio = false;
  const readBodyMock = t.mock.method(fs, "readFileSync", (p, ...args) => {
    if (!injectedBodyEio && (String(p).endsWith(rawName("long")) || String(new Error().stack || "").includes("verifiedRaw"))) {
      injectedBodyEio = true;
      throw Object.assign(new Error("transient verifiedRaw body EIO"), { code: "EIO" });
    }
    return origReadBody.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  let bodyErr = null;
  try {
    await engine.commitSelectedSpan(
      f.agent(),
      {
        start: longCallSeq,
        end: longResultSeq,
        tokens: 3000,
        card: { ok: true, text: "card", shadowFile: freshShadowFile("cut", f.session.id), rawPaths: [], needsBackup: false },
      },
      new AbortController().signal,
      {},
    );
  } catch (error) {
    bodyErr = error;
  } finally {
    readBodyMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedBodyEio, true);
  assert.equal(bodyErr?.retryable, true, "verifiedRaw body EIO during commitSelectedSpan must throw retryable=true");
  assert.equal(engine.retryableCaptureSeqs.get(f.session.id)?.has(longResultSeq), true, "commitSelectedSpan must queue retryable seq");
  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { maintenanceRetry: true, skipCapture: true });
  assert.equal(engine.rawSeen.get(engine.rawKey(f.session, "long"))?.ok, true, "finishTurn(skipCapture:true) must retry queued retryable seq");
  assert.equal(engine.retryableCaptureSeqs.get(f.session.id)?.has(longResultSeq), false);

  // 5. Warm-cache captureOne under switched root B must cache retryable hash-mismatch (not unwritable),
  //    so restoring root A immediately restores recoverVisibleRaw and recoverVisibleRawBatch too!
  const altRoot = `${h.root}-r15-alt`;
  const altDir = join(altRoot, f.session.id);
  mkdirSync(altDir, { recursive: true, mode: 0o700 });
  const longEv = f.session.eventAt(longResultSeq);
  const mapKey = engine.rawKey(f.session, "long");
  const savedShadow = process.env.SPINE_SHADOW_DIR;
  try {
    assert.equal(engine.rawSeen.get(mapKey)?.ok, true);
    process.env.SPINE_SHADOW_DIR = altRoot;
    const warmBad = engine.captureOne(f.session, longEv);
    assert.equal(warmBad.ok, false);
    assert.equal(warmBad.reason, "hash-mismatch", "warm-cache captureOne under switched root B must return hash-mismatch, not unwritable");
    assert.equal(warmBad.retryable, true);

    process.env.SPINE_SHADOW_DIR = h.root;
    engine.recoverVisibleRaw(f.session);
    assert.equal(engine.rawSeen.get(mapKey)?.ok, true, "recoverVisibleRaw must recover after warm-cache B rejection and return to A");

    process.env.SPINE_SHADOW_DIR = altRoot;
    assert.equal(engine.captureOne(f.session, longEv).reason, "hash-mismatch");
    process.env.SPINE_SHADOW_DIR = h.root;
    engine.recoverVisibleRawBatch(f.session, {}, 0, 10);
    assert.equal(engine.rawSeen.get(mapKey)?.ok, true, "recoverVisibleRawBatch must recover after warm-cache B rejection and return to A");
  } finally {
    if (savedShadow === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow;
    fs.rmSync(altRoot, { recursive: true, force: true });
  }
});

test("Round 16 invariants: shared meta repair re-verifies raw & publishes atomically, shared owner survives EIO and concurrent different-ID captures, deferred maintenance retry runs second finishTurn, final cut reread EIO stays retryable, visible recovery under B does not poison return to A", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r16-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "c".repeat(48) }) + "\n", { mode: 0o600 });

  try {
    // 1. Metadata repair under shared guard uses atomic renameSync (not linkSync/wx) and re-verifies raw after rename:
    //    if raw disappears before post-rename verify, repair MUST NOT return ok:true or pin a missing raw.
    const idMissing = "r16-disappeared-raw";
    const bodyMissing = "DISAPPEARED_RAW_BODY\n".repeat(20);
    const rawMissing = join(dir, rawName(idMissing));
    writeFileSync(rawMissing, bodyMissing, { mode: 0o600 });
    const origRename1 = fs.renameSync;
    let unlinkedDuringMetaRename = false;
    const renMock1 = t.mock.method(fs, "renameSync", (src, dst) => {
      const out = origRename1(src, dst);
      if (!unlinkedDuringMetaRename && String(dst).endsWith(`${rawName(idMissing)}.meta.json`)) {
        unlinkedDuringMetaRename = true;
        unlinkSync(rawMissing);
      }
      return out;
    });
    syncBuiltinESMExports();
    let repairGone;
    try {
      repairGone = captureOwnedToolResult({ dir, root: h.root, toolCallId: idMissing, text: bodyMissing });
    } finally {
      renMock1.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(unlinkedDuringMetaRename, true, "shared meta repair must publish metaPath via atomic renameSync");
    assert.equal(repairGone.ok, false, "metadata repair must never return ok:true when raw disappeared");
    assert.equal(repairGone.reason, "missing-file");
    assert.equal(repairGone.retryable, true);

    // 2a. Shared capture whose first owner write hits one-shot EIO: retry returns existed:true AND still creates owner.
    const eioOwnerDir = join(h.root, "r16-owner-eio");
    mkdirSync(eioOwnerDir, { recursive: true, mode: 0o700 });
    const origOpenOwner = fs.openSync;
    let injectedOwnerEio = false;
    const openOwnerMock = t.mock.method(fs, "openSync", (p, ...args) => {
      if (!injectedOwnerEio && String(p).includes(".owner-") && String(p).endsWith(".tmp")) {
        injectedOwnerEio = true;
        throw Object.assign(new Error("one-shot owner EIO"), { code: "EIO" });
      }
      return origOpenOwner.call(fs, p, ...args);
    });
    syncBuiltinESMExports();
    let ownerFailErr = null;
    try {
      captureOwnedToolResult({ dir: eioOwnerDir, root: h.root, toolCallId: "r16-own-1", text: "OWNER_RETRY_BODY\n".repeat(20) });
    } catch (error) {
      ownerFailErr = error;
    } finally {
      openOwnerMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(injectedOwnerEio, true);
    assert.equal(ownerFailErr?.code, "EIO");
    assert.equal(existsSync(join(eioOwnerDir, "owner")), false);
    const ownerRetry = captureOwnedToolResult({ dir: eioOwnerDir, root: h.root, toolCallId: "r16-own-1", text: "OWNER_RETRY_BODY\n".repeat(20) });
    assert.equal(ownerRetry.ok, true);
    assert.equal(ownerRetry.existed, true);
    assert.equal(existsSync(join(eioOwnerDir, "owner")), true, "retry after one-shot owner EIO must still publish missing owner");

    // 2b. Two different-ID shared captures in an ownerless dir: peer installing owner right before exclusive linkSync must NOT be overwritten.
    const diffDir = join(h.root, "r16-diff-ids");
    mkdirSync(diffDir, { recursive: true, mode: 0o700 });
    const origLinkOwner = fs.linkSync;
    let peerInstalledOwner = false;
    const linkOwnerMock = t.mock.method(fs, "linkSync", (src, dst) => {
      if (!peerInstalledOwner && basename(String(dst)) === "owner") {
        peerInstalledOwner = true;
        writeFileSync(join(diffDir, "owner"), String(process.ppid), { mode: 0o600 });
      }
      return origLinkOwner(src, dst);
    });
    syncBuiltinESMExports();
    let diffCap;
    try {
      diffCap = captureOwnedToolResult({ dir: diffDir, root: h.root, toolCallId: "r16-diff-a", text: "DIFF_A_BODY\n".repeat(20) });
    } finally {
      linkOwnerMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(peerInstalledOwner, true);
    assert.equal(diffCap.ok, true);
    assert.equal(readFileSync(join(diffDir, "owner"), "utf8"), String(process.ppid), "concurrent different-ID capture must not overwrite peer's newly installed owner");
  } finally {
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 3. Deferred scheduleMaintenanceRetry during an active maintenance job must run the second finishTurn after job settles.
  const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  turnEnd(f, 1);
  const { engine } = h.engine({}, "local");
  const agent = f.agent();
  let resolveFirstJob;
  let finishCalls = 0;
  const origFinish = engine.finishTurn.bind(engine);
  engine.finishTurn = async (...args) => {
    finishCalls += 1;
    if (finishCalls === 1) {
      // Request retry while this maintenance job is still running.
      engine.scheduleMaintenanceRetry(agent);
      await new Promise((resolve) => { resolveFirstJob = resolve; });
      return false;
    }
    return false;
  };
  engine.scheduleMaintenanceRetry(agent);
  // Wait for first finishTurn to start AND for the nested scheduleImmediate to hit retryWaitingJob.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(finishCalls, 1);
  resolveFirstJob();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(finishCalls, 2, "deferred scheduleMaintenanceRetry must run second finishTurn after active job finishes");
  engine.finishTurn = origFinish;

  // 4. Final historical-cut reread EIO in commitSelectedSpan must throw retryable=true and queue retryableCaptureSeqs.
  const h4 = runtime(t);
  const f4 = h4.use(fixture({ totalTokens: 155000, long: { name: "shell", tokens: 129721 } }));
  turnEnd(f4, 1);
  const retainedUser = f4.user("Keep current task.");
  const { engine: eng4 } = h4.engine({}, "local");
  h4.capture(eng4, f4);
  const longSeq4 = f4.longRound[1];
  const origOpen4 = fs.openSync;
  let injectedFinalRereadEio = false;
  let summarizeDone = false;
  t.mock.method(eng4, "summarize", async () => {
    summarizeDone = true;
    return { summary: [{ type: "text", text: "short summary" }], provider: "local", model: "spine-extract" };
  });
  const openMock4 = t.mock.method(fs, "openSync", (p, ...args) => {
    if (summarizeDone && !injectedFinalRereadEio && String(p).endsWith(`${rawName("long")}.meta.json`)) {
      injectedFinalRereadEio = true;
      throw Object.assign(new Error("one-shot final reread EIO"), { code: "EIO" });
    }
    return origOpen4.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  let rereadErr = null;
  try {
    await eng4.commitSelectedSpan(
      f4.agent(),
      {
        start: f4.longRound[0],
        end: f4.longRound[1],
        tokens: 129721,
        retainAfter: retainedUser,
        card: { ok: true, text: "card" },
      },
      new AbortController().signal,
      { drain: true },
    );
  } catch (error) {
    rereadErr = error;
  } finally {
    openMock4.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedFinalRereadEio, true);
  assert.equal(rereadErr?.retryable, true, "final historical-cut reread EIO must throw retryable=true");
  assert.equal(eng4.retryableCaptureSeqs.get(f4.session.id)?.has(longSeq4), true, "final reread EIO must queue retryableCaptureSeqs");

  // 5. Running recoverVisibleRaw / recoverVisibleRawBatch WHILE untrusted root B is configured (both empty B and
  //    different-bytes B) must keep retryable hash-mismatch so restoring root A immediately restores ok:true.
  const h5 = runtime(t);
  const f5 = h5.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng5 } = h5.engine({}, "local");
  h5.capture(eng5, f5);
  const mapKey5 = eng5.rawKey(f5.session, "long");
  const longEv5 = f5.session.eventAt(f5.longRound[1]);
  const emptyB = `${h5.root}-r16-empty-b`;
  const diffB = `${h5.root}-r16-diff-b`;
  mkdirSync(join(emptyB, f5.session.id), { recursive: true, mode: 0o700 });
  mkdirSync(join(diffB, f5.session.id), { recursive: true, mode: 0o700 });
  assert.equal(captureOwnedToolResult({ dir: join(diffB, f5.session.id), root: diffB, toolCallId: "long", text: "TOTALLY_DIFFERENT_BYTES_IN_B\n" }).ok, true);
  const savedShadow5 = process.env.SPINE_SHADOW_DIR;
  try {
    for (const rootB of [emptyB, diffB]) {
      process.env.SPINE_SHADOW_DIR = rootB;
      assert.equal(eng5.captureOne(f5.session, longEv5).reason, "hash-mismatch");
      eng5.recoverVisibleRaw(f5.session);
      assert.equal(eng5.rawSeen.get(mapKey5)?.reason, "hash-mismatch");
      assert.equal(eng5.rawSeen.get(mapKey5)?.retryable, true, "recoverVisibleRaw under B must keep retryable hash-mismatch");
      eng5.recoverVisibleRawBatch(f5.session, {}, 0, 10);
      assert.equal(eng5.rawSeen.get(mapKey5)?.reason, "hash-mismatch");
      assert.equal(eng5.rawSeen.get(mapKey5)?.retryable, true, "recoverVisibleRawBatch under B must keep retryable hash-mismatch");

      process.env.SPINE_SHADOW_DIR = h5.root;
      eng5.recoverVisibleRaw(f5.session);
      assert.equal(eng5.rawSeen.get(mapKey5)?.ok, true, "restoring root A after recoverVisibleRaw under B must restore ok:true");
      assert.equal(eng5.captureOne(f5.session, longEv5).ok, true);
    }
  } finally {
    if (savedShadow5 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow5;
    fs.rmSync(emptyB, { recursive: true, force: true });
    fs.rmSync(diffB, { recursive: true, force: true });
  }
});

// The writer still has the published file open. NTFS permits moving that
// shared-delete handle aside, but not renaming over it. Both renames finish
// inside the synchronous hook, before the writer can inspect the new inode.
function displaceOpenMetadata(rename, peer, target) {
  if (process.platform === "win32") rename(target, peer + ".displaced");
  rename(peer, target);
}

test("Round 17 invariants: linkless fsync EIO keeps peer-pinned raw, concurrent meta renames succeed, stale owner takeover serialized via claim, empty raw recovers on both FS modes, lstat EIO & canRestoreHistorical stay retryable, warm-ok visible recovery catches root B", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r17-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "a".repeat(48) }) + "\n", { mode: 0o600 });

  try {
    // 1. Linkless fsyncSync EIO on raw after write(fd, body) MUST NOT unlink raw that a peer verified & pinned during fsync.
    const id1 = "r17-linkless-fsync";
    const body1 = "LINKLESS_FSYNC_BODY\n".repeat(20);
    const raw1 = join(dir, rawName(id1));
    const origLink1 = fs.linkSync;
    const origOpen1 = fs.openSync;
    const origFsync1 = fs.fsyncSync;
    let rawWxFd1 = -1;
    let peerAdopted1 = false;
    let injectedFsync1 = false;
    const linkM1 = t.mock.method(fs, "linkSync", (src, dst) => {
      if (String(dst).includes(dir)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
      return origLink1(src, dst);
    });
    const openM1 = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
      const fd = origOpen1.call(fs, p, flags, ...rest);
      if (String(p).endsWith(rawName(id1)) && flags === "wx") rawWxFd1 = fd;
      return fd;
    });
    const fsyncM1 = t.mock.method(fs, "fsyncSync", (fd) => {
      if (!injectedFsync1 && fd === rawWxFd1) {
        injectedFsync1 = true;
        // Peer verifies and writes metaPath + pin during writer's fsyncSync!
        const helper = captureOwnedToolResult({ dir: join(h.root, "r17-h1"), root: h.root, toolCallId: id1, text: body1 });
        writeFileSync(`${raw1}.meta.json`, JSON.stringify({ toolCallId: id1, bytes: helper.bytes, sha256: helper.sha256 }), { mode: 0o600 });
        recordSessionRawPin(dir, rawName(id1), h.root);
        peerAdopted1 = readRawToolResult({ dir, toolCallId: id1, tighten: false }).ok === true;
        throw Object.assign(new Error("injected linkless fsync EIO"), { code: "EIO" });
      }
      return origFsync1(fd);
    });
    syncBuiltinESMExports();
    let fsyncCap1;
    try {
      fsyncCap1 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: body1 });
    } finally {
      linkM1.mock.restore();
      openM1.mock.restore();
      fsyncM1.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(peerAdopted1, true);
    assert.equal(injectedFsync1, true);
    assert.equal(fsyncCap1.ok, false);
    assert.equal(readRawToolResult({ dir, toolCallId: id1, tighten: false }).ok, true, "linkless fsyncSync EIO must never unlink peer-pinned raw");

    // 2. Concurrent same-body metaPath rename displacing descriptor inode under shared guard must verify & succeed instead of poisoning captureOne.
    const f2 = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine: eng2 } = h.engine({}, "local");
    const longEv2 = f2.session.eventAt(f2.longRound[1]);
    const longText2 = longEv2.data.message.content[0].text;
    const origRename2 = fs.renameSync;
    let displacedMeta2 = false;
    const renM2 = t.mock.method(fs, "renameSync", (src, dst) => {
      const out = origRename2(src, dst);
      if (!displacedMeta2 && String(dst).endsWith(`${rawName("long")}.meta.json`)) {
        displacedMeta2 = true;
        // Peer publishes an identical valid metaPath in place of ours before our post-rename fstat check.
        const peerTmp = `${dst}.peer-tmp`;
        writeFileSync(peerTmp, readFileSync(dst), { mode: 0o600 });
        displaceOpenMetadata(origRename2, peerTmp, dst);
      }
      return out;
    });
    syncBuiltinESMExports();
    let displacedCap2;
    try {
      displacedCap2 = eng2.captureOne(f2.session, longEv2);
    } finally {
      renM2.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(displacedMeta2, true);
    assert.equal(displacedCap2.ok, true, "concurrent identical metaPath rename under shared guard must succeed cleanly");
    assert.equal(readRawToolResult({ dir: join(h.root, f2.session.id), toolCallId: "long", tighten: false }).ok, true);

    // 3. Stale owner takeover under shared guard serialized via per-inode .owner-claim: losing takeover preserves newly live PID.
    const staleDir = join(h.root, "r17-stale-owner");
    mkdirSync(staleDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(staleDir, "owner"), "999999999", { mode: 0o600 });
    const deadSt = statSync(join(staleDir, "owner"), { bigint: true });
    const claimName = `.owner-claim-${deadSt.dev}-${deadSt.ino}`;
    const origLink3 = fs.linkSync;
    let peerClaimed3 = false;
    const linkM3 = t.mock.method(fs, "linkSync", (src, dst) => {
      if (!peerClaimed3 && String(dst).endsWith(claimName)) {
        peerClaimed3 = true;
        // Peer wins the per-inode claim and installs its live PID in owner before our linkSync runs.
        writeFileSync(join(staleDir, claimName), `${process.ppid}:${"a".repeat(48)}\n`, { mode: 0o600 });
        writeFileSync(join(staleDir, "owner"), String(process.ppid), { mode: 0o600 });
      }
      return origLink3(src, dst);
    });
    syncBuiltinESMExports();
    let staleCap3;
    try {
      staleCap3 = captureOwnedToolResult({ dir: staleDir, root: h.root, toolCallId: "r17-stale-id", text: "STALE_OWNER_BODY\n".repeat(10) });
    } finally {
      linkM3.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(peerClaimed3, true);
    assert.equal(staleCap3.ok, true);
    assert.equal(readFileSync(join(staleDir, "owner"), "utf8"), String(process.ppid), "losing dead-owner takeover must preserve newly installed live PID");

    // 4. Empty tool result ("") recovers after one-shot pre-rename meta EIO on BOTH hardlink (fresh root) and linkless roots.
    const hardRoot = `${h.root}-r17-hard`;
    const hardDir = join(hardRoot, "s");
    mkdirSync(hardDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(hardRoot, ".spine-rotation.lock"), JSON.stringify({ v: 1, pid: 999999999, id: "b".repeat(48) }) + "\n", { mode: 0o600 });
    try {
      const origOpen4 = fs.openSync;
      let hitMeta4 = false;
      const openM4 = t.mock.method(fs, "openSync", (p, ...args) => {
        if (!hitMeta4 && String(p).includes(`.${rawName("r17-empty-hard")}.meta.json-`) && String(p).endsWith(".tmp")) {
          hitMeta4 = true;
          throw Object.assign(new Error("empty meta EIO"), { code: "EIO" });
        }
        return origOpen4.call(fs, p, ...args);
      });
      syncBuiltinESMExports();
      let emptyFail4;
      try {
        emptyFail4 = captureOwnedToolResult({ dir: hardDir, root: hardRoot, toolCallId: "r17-empty-hard", text: "" });
      } finally {
        openM4.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(hitMeta4, true);
      assert.equal(emptyFail4.ok, false);
      const emptyOk4 = captureOwnedToolResult({ dir: hardDir, root: hardRoot, toolCallId: "r17-empty-hard", text: "" });
      assert.equal(emptyOk4.ok, true, "empty tool result must recover on hardlink shared guard");
      assert.equal(readRawToolResult({ dir: hardDir, toolCallId: "r17-empty-hard", tighten: false }).ok, true);
    } finally {
      fs.rmSync(hardRoot, { recursive: true, force: true });
    }
    // Also test empty tool result on linkless root (rolls back 0-byte raw on pre-rename meta EIO and succeeds on retry).
    const origLink4b = fs.linkSync;
    const origOpen4b = fs.openSync;
    let hitMeta4b = false;
    const linkM4b = t.mock.method(fs, "linkSync", (src, dst) => {
      if (String(dst).includes(dir)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
      return origLink4b(src, dst);
    });
    const openM4b = t.mock.method(fs, "openSync", (p, ...args) => {
      if (!hitMeta4b && String(p).includes(`.${rawName("r17-empty-linkless")}.meta.json-`) && String(p).endsWith(".tmp")) {
        hitMeta4b = true;
        throw Object.assign(new Error("empty linkless meta EIO"), { code: "EIO" });
      }
      return origOpen4b.call(fs, p, ...args);
    });
    syncBuiltinESMExports();
    let emptyFail4b;
    try {
      emptyFail4b = captureOwnedToolResult({ dir, root: h.root, toolCallId: "r17-empty-linkless", text: "" });
    } finally {
      openM4b.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(hitMeta4b, true);
    assert.equal(emptyFail4b.ok, false);
    let emptyOk4b;
    try {
      emptyOk4b = captureOwnedToolResult({ dir, root: h.root, toolCallId: "r17-empty-linkless", text: "" });
    } finally {
      linkM4b.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(emptyOk4b.ok, true, "empty tool result must recover on linkless shared guard");
  } finally {
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 5. Exercise openSync EIO after the Windows pre-open lstat succeeds.
  writeFileSync(join(dir, rawName("r17-lstat-eio")), "open probe", { mode: 0o600 });
  const origOpen5 = fs.openSync;
  let injectedOpen5 = false;
  const openM5 = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!injectedOpen5 && String(p).endsWith(rawName("r17-lstat-eio"))) {
      injectedOpen5 = true;
      throw Object.assign(new Error("open EIO"), { code: "EIO" });
    }
    return origOpen5.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  let lstatRes5;
  try {
    lstatRes5 = readRawToolResult({ dir, toolCallId: "r17-lstat-eio", tighten: false });
  } finally {
    openM5.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedOpen5, true);
  assert.equal(lstatRes5.ok, false);
  assert.equal(lstatRes5.reason, "unreadable-file");
  assert.equal(lstatRes5.retryable, true, "openSync EIO in readRawToolResult must stay retryable");

  // 6. Warm-ok record in rawSeen: calling recoverVisibleRaw / recoverVisibleRawBatch directly after switching to absent root B
  //    must reject the stale A record with retryable hash-mismatch, and restore ok:true when A returns.
  const h6 = runtime(t);
  const f6 = h6.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6 } = h6.engine({}, "local");
  h6.capture(eng6, f6);
  const mapKey6 = eng6.rawKey(f6.session, "long");
  const absentB = `${h6.root}-r17-absent-b`;
  const savedShadow6 = process.env.SPINE_SHADOW_DIR;
  try {
    assert.equal(eng6.rawSeen.get(mapKey6)?.ok, true);
    process.env.SPINE_SHADOW_DIR = absentB;
    eng6.recoverVisibleRaw(f6.session);
    assert.equal(eng6.rawSeen.get(mapKey6)?.ok, false, "recoverVisibleRaw must check trusted path even for warm ok cache");
    assert.equal(eng6.rawSeen.get(mapKey6)?.reason, "hash-mismatch");
    assert.equal(eng6.rawSeen.get(mapKey6)?.retryable, true);

    process.env.SPINE_SHADOW_DIR = h6.root;
    eng6.recoverVisibleRaw(f6.session);
    assert.equal(eng6.rawSeen.get(mapKey6)?.ok, true);

    process.env.SPINE_SHADOW_DIR = absentB;
    eng6.recoverVisibleRawBatch(f6.session, {}, 0, 10);
    assert.equal(eng6.rawSeen.get(mapKey6)?.ok, false, "recoverVisibleRawBatch must check trusted path even for warm ok cache");
    assert.equal(eng6.rawSeen.get(mapKey6)?.reason, "hash-mismatch");
    assert.equal(eng6.rawSeen.get(mapKey6)?.retryable, true);

    process.env.SPINE_SHADOW_DIR = h6.root;
    eng6.recoverVisibleRawBatch(f6.session, {}, 0, 10);
    assert.equal(eng6.rawSeen.get(mapKey6)?.ok, true);
  } finally {
    if (savedShadow6 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow6;
  }
});

test("Round 18 invariants: linkless partial-write keeps peer-pinned prefix, Windows displaced meta avoids fuse & reread EIO stays retryable, dead owner claimant chains cleanly, fresh linkless probe blocks empty adoption, historical retry prevents stranding behind later span, visible recovery preserves permanent refusals and invalidates before ensureShadowDir", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r18-invariants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "a".repeat(48) }) + "\n", { mode: 0o600 });

  try {
    // 1. Linkless partial-write throwing EIO after prefix written MUST NOT unlink peer-pinned prefix.
    const id1 = "r18-partial-write";
    const prefix1 = "PREFIX_EXACT_BYTES";
    const full1 = `${prefix1}_MORE_TRAILING_DATA`;
    const raw1 = join(dir, rawName(id1));
    const origLink1 = fs.linkSync;
    const origOpen1 = fs.openSync;
    const origWrite1 = fs.writeFileSync;
    let wxFd1 = -1;
    let peerPinnedPrefix = false;
    let threwPartial = false;
    const linkM1 = t.mock.method(fs, "linkSync", (src, dst) => {
      if (String(dst).includes(dir)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
      return origLink1(src, dst);
    });
    const openM1 = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
      const fd = origOpen1.call(fs, p, flags, ...rest);
      if (String(p).endsWith(rawName(id1)) && flags === "wx") wxFd1 = fd;
      return fd;
    });
    const writeM1 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
      if (!threwPartial && target === wxFd1) {
        threwPartial = true;
        // Write only the prefix, let peer adopt & pin the prefix, then fail the write with EIO.
        origWrite1.call(fs, target, prefix1);
        const peer = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: prefix1 });
        // Note: same-process live-pending blocks peer adoption in-process, so simulate separate-process peer pin directly:
        const helper = captureOwnedToolResult({ dir: join(h.root, "r18-h1"), root: h.root, toolCallId: id1, text: prefix1 });
        writeFileSync(`${raw1}.meta.json`, JSON.stringify({ toolCallId: id1, bytes: helper.bytes, sha256: helper.sha256 }), { mode: 0o600 });
        recordSessionRawPin(dir, rawName(id1), h.root);
        peerPinnedPrefix = readRawToolResult({ dir, toolCallId: id1, tighten: false }).ok === true;
        throw Object.assign(new Error("partial write EIO"), { code: "EIO" });
      }
      return origWrite1.call(fs, target, data, ...rest);
    });
    syncBuiltinESMExports();
    let partialRes;
    try {
      partialRes = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: full1 });
    } finally {
      linkM1.mock.restore();
      openM1.mock.restore();
      writeM1.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(threwPartial, true);
    assert.equal(peerPinnedPrefix, true);
    assert.equal(partialRes.ok, false);
    assert.equal(readRawToolResult({ dir, toolCallId: id1, tighten: false }).ok, true, "linkless partial write EIO must never unlink peer-pinned prefix");

    // 2. Concurrent metadata rename where protected reread returns retryable EIO MUST return retryable (not throw non-retryable ESHADOWACCESS).
    const id2 = "r18-displaced-reread-eio";
    const body2 = "DISPLACED_REREAD_EIO\n".repeat(20);
    const origRename2 = fs.renameSync;
    const origRead2 = fs.readFileSync;
    const origOpen2 = fs.openSync;
    let displaced2 = false;
    let injectedRereadEio2 = false;
    const renM2 = t.mock.method(fs, "renameSync", (src, dst) => {
      const out = origRename2(src, dst);
      if (!displaced2 && String(dst).endsWith(`${rawName(id2)}.meta.json`)) {
        displaced2 = true;
        const peerTmp = `${dst}.peer2`;
        writeFileSync(peerTmp, origRead2.call(fs, dst), { mode: 0o600 });
        displaceOpenMetadata(origRename2, peerTmp, dst);
      }
      return out;
    });
    const openM2 = t.mock.method(fs, "openSync", (p, ...args) => {
      if (displaced2 && !injectedRereadEio2 && String(p).endsWith(`${rawName(id2)}.meta.json`) &&
          new Error().stack.includes("readExistingSafe")) {
        injectedRereadEio2 = true;
        throw Object.assign(new Error("reread EIO"), { code: "EIO" });
      }
      return origOpen2.call(fs, p, ...args);
    });
    syncBuiltinESMExports();
    let cap2;
    try {
      cap2 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id2, text: body2 });
    } finally {
      renM2.mock.restore();
      openM2.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(displaced2, true);
    assert.equal(injectedRereadEio2, true);
    assert.equal(cap2.ok, false);
    assert.equal(cap2.retryable, true, "retryable EIO during displaced-meta reread must stay retryable instead of throwing non-retryable ESHADOWACCESS");

    // 3. Dead claimant on .owner-claim-<dev>-<ino> must NOT strand dead owner; live capturer chains to next inode claim and installs its PID.
    const deadClaimDir = join(h.root, "r18-dead-claim");
    mkdirSync(deadClaimDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(deadClaimDir, "owner"), "999999998", { mode: 0o600 });
    const deadOwnerSt = statSync(join(deadClaimDir, "owner"), { bigint: true });
    writeFileSync(join(deadClaimDir, `.owner-claim-${deadOwnerSt.dev}-${deadOwnerSt.ino}`), `999999997:${"b".repeat(48)}\n`, { mode: 0o600 });
    const cap3 = captureOwnedToolResult({ dir: deadClaimDir, root: h.root, toolCallId: "r18-claim-chain", text: "CLAIM_CHAIN_BODY\n".repeat(10) });
    assert.equal(cap3.ok, true);
    assert.equal(readFileSync(join(deadClaimDir, "owner"), "utf8"), String(process.pid), "dead claimant must chain so live capturer installs its own PID in owner");

    // 4. Fresh process on a linkless session directory (even when root supports hardlinks!) must probe destination dir
    //    and REFUSE to adopt a 0-byte raw for an empty ("") result while writer is paused after open("wx").
    const freshRoot = `${h.root}-r18-fresh-probe`;
    const freshDir = join(freshRoot, "s");
    mkdirSync(freshDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(freshRoot, ".spine-rotation.lock"), JSON.stringify({ v: 1, pid: 999999999, id: "b".repeat(48) }) + "\n", { mode: 0o600 });
    try {
      const zeroRaw = join(freshDir, rawName("r18-linkless-zero"));
      writeFileSync(zeroRaw, "", { mode: 0o600 });
      const origLink4 = fs.linkSync;
      const linkM4 = t.mock.method(fs, "linkSync", (src, dst) => {
        if (String(dst).includes(freshDir)) throw Object.assign(new Error("linkless session mount"), { code: "ENOTSUP" });
        return origLink4(src, dst);
      });
      syncBuiltinESMExports();
      let emptyAdopt;
      try {
        emptyAdopt = captureOwnedToolResult({ dir: freshDir, root: freshRoot, toolCallId: "r18-linkless-zero", text: "" });
      } finally {
        linkM4.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(emptyAdopt.ok, false, "fresh process must probe destination dir and refuse empty adoption on linkless session dir");
      assert.equal(emptyAdopt.reason, "missing-meta");
      assert.equal(emptyAdopt.retryable, true);
      assert.equal(existsSync(`${zeroRaw}.meta.json`), false);
    } finally {
      fs.rmSync(freshRoot, { recursive: true, force: true });
    }
  } finally {
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 5. Historical cut: transient EIO on earlier round in canRestoreHistorical must NOT commit a later span that strands it;
  //    it must queue retry and schedule maintenance retry instead!
  const h5 = runtime(t);
  const f5 = h5.use(fixture({ totalTokens: 155000, long: { name: "shell", tokens: 80000 } }));
  route(f5, { contextWindow: 400000 });
  // Add a second large historical round after the first, then a new turn with recent rounds.
  f5.round("second-old", { tokens: 50000, turn: 1, text: "SECOND_OLD_LOG\n".repeat(400) });
  addRecentTurn(f5);
  const { engine: eng5 } = h5.engine({}, "local");
  h5.capture(eng5, f5);
  let scheduledRetries5 = 0;
  eng5.scheduleMaintenanceRetry = () => { scheduledRetries5 += 1; };
  const origOpen5 = fs.openSync;
  let injectedHistEio5 = false;
  const openM5 = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!injectedHistEio5 && String(p).endsWith(rawName("long")) &&
        new Error().stack.includes("canRestoreHistorical")) {
      injectedHistEio5 = true;
      throw Object.assign(new Error("transient historical probe EIO"), { code: "EIO" });
    }
    return origOpen5.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  try {
    await eng5.finishTurn(f5.agent(), f5.session.snapshotEvents(), { skipCapture: true });
  } finally {
    openM5.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedHistEio5, true);
  assert.equal(f5.summaries().length, 0, "transient EIO on earlier historical round must not commit a later checkpoint that strands it");
  assert.equal(scheduledRetries5, 1, "transient EIO in canRestoreHistorical must schedule maintenance retry even if later spans exist");

  // 6a. Permanent duplicate-tool-call-id refusal MUST NOT be erased by switching to root B -> recoverVisibleRaw -> back to root A.
  // 6b. Failing ensureShadowDir on root B MUST still invalidate warm root A entries beforehand.
  const h6 = runtime(t);
  const f6 = h6.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6 } = h6.engine({}, "local");
  h6.capture(eng6, f6);
  const mapKey6 = eng6.rawKey(f6.session, "long");
  const conflictEv6 = {
    seq: 9999,
    type: "tool/result",
    data: { turn: 2, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: "CONFLICTING_BODY" }] }) },
  };
  const dupRefusal = eng6.captureOne(f6.session, conflictEv6);
  assert.equal(dupRefusal.ok, false);
  assert.equal(dupRefusal.reason, "duplicate-tool-call-id");
  const rootB6 = `${h6.root}-r18-b`;
  mkdirSync(join(rootB6, f6.session.id), { recursive: true, mode: 0o700 });
  const savedShadow6 = process.env.SPINE_SHADOW_DIR;
  try {
    process.env.SPINE_SHADOW_DIR = rootB6;
    eng6.recoverVisibleRaw(f6.session);
    assert.equal(eng6.rawSeen.get(mapKey6)?.reason, "duplicate-tool-call-id", "recoverVisibleRaw under B must never erase permanent duplicate-tool-call-id");
    eng6.recoverVisibleRawBatch(f6.session, {}, 0, 10);
    assert.equal(eng6.rawSeen.get(mapKey6)?.reason, "duplicate-tool-call-id", "recoverVisibleRawBatch under B must never erase permanent duplicate-tool-call-id");
    process.env.SPINE_SHADOW_DIR = h6.root;
    const shortKey6 = eng6.rawKey(f6.session, "short-0");
    await withRecoveryClock(t, join(h6.root, f6.session.id), "short-0", 2, opens => {
      eng6.recoverVisibleRaw(f6.session);
      assert.equal(eng6.rawSeen.get(mapKey6)?.ok, false, "returning to A must NOT resurrect a permanently refused duplicate-tool-call-id");
      assert.equal(eng6.rawSeen.get(mapKey6)?.reason, "duplicate-tool-call-id");
      if (process.platform !== "linux") {
        assert.equal(opens.length, 2, "cold recovery must stop after two disrupted reads");
        const interrupted = eng6.rawSeen.get(shortKey6);
        assert.equal(interrupted?.ok, false);
        assert.equal(interrupted.retryable, true);
        eng6.recoverVisibleRaw(f6.session);
        assert.equal(opens.length, 3, "the next independent recovery succeeds on its first read");
        assert.equal(eng6.rawSeen.get(mapKey6)?.reason, "duplicate-tool-call-id");
      } else assert.equal(opens.length, 1);
      assert.equal(eng6.rawSeen.get(shortKey6)?.ok, true);
    });

    // 6b: warm ok record for short-0 must be invalidated BEFORE failing ensureShadowDir on root B.
    process.env.SPINE_SHADOW_DIR = rootB6;
    const failingAccess = { runner() { throw new Error("ACL denied on B"); } };
    assert.throws(() => eng6.recoverVisibleRaw(f6.session, failingAccess));
    assert.equal(eng6.rawSeen.get(shortKey6)?.ok, false, "recoverVisibleRaw must invalidate warm A record before ensureShadowDir throws on B");
    assert.equal(eng6.rawSeen.get(shortKey6)?.reason, "hash-mismatch");

    // Restore short-0 under A, then test recoverVisibleRawBatch with failing ensureShadowDir on B.
    process.env.SPINE_SHADOW_DIR = h6.root;
    await withRecoveryClock(t, join(h6.root, f6.session.id), "short-0", 0, () => eng6.recoverVisibleRaw(f6.session));
    assert.equal(eng6.rawSeen.get(shortKey6)?.ok, true);
    process.env.SPINE_SHADOW_DIR = rootB6;
    const batchRes = eng6.recoverVisibleRawBatch(f6.session, failingAccess, 0, 10);
    assert.equal(batchRes.done, true);
    assert.equal(eng6.rawSeen.get(shortKey6)?.ok, false, "recoverVisibleRawBatch must invalidate warm A record before ensureShadowDir fails on B");
    assert.equal(eng6.rawSeen.get(shortKey6)?.reason, "hash-mismatch");
  } finally {
    if (savedShadow6 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow6;
    fs.rmSync(rootB6, { recursive: true, force: true });
  }
});

test("Round 19 invariants: linkless forbids prefix adoption & rolls back short writes, Windows tightenShadow EIO avoids fuse, linkless claim rolls back & PID reuse respects deeper claims, mixed-capability preserves hardlink empty raw, exhausted historical retries block later cuts, permanent refusals survive eviction & mid-batch root switch invalidates", async (t) => {
  const h = runtime(t);
  const linklessDir = join(h.root, "r19-linkless");
  const hardlinkDir = join(h.root, "r19-hardlink");
  mkdirSync(linklessDir, { recursive: true, mode: 0o700 });
  mkdirSync(hardlinkDir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "c".repeat(48) }) + "\n", { mode: 0o600 });

  try {
    // 1a. Linkless short-write prefix: peer MUST NOT adopt pre-metadata prefix; writer finishes full body cleanly.
    // 1b. Linkless short-write EIO with no peer metadata: rolls back short raw so full-body retry succeeds!
    const id1a = "r19-linkless-prefix-adopt";
    const prefix1a = "PREFIX_ONLY";
    const full1a = `${prefix1a}_FULL_CONTINUATION`;
    const raw1a = join(linklessDir, rawName(id1a));
    writeFileSync(raw1a, prefix1a, { mode: 0o600 });
    const origLink1 = fs.linkSync;
    const linkM1 = t.mock.method(fs, "linkSync", (src, dst) => {
      if (String(dst).includes(linklessDir)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
      return origLink1(src, dst);
    });
    syncBuiltinESMExports();
    try {
      const peerAttempt = captureOwnedToolResult({ dir: linklessDir, root: h.root, toolCallId: id1a, text: prefix1a });
      assert.equal(peerAttempt.ok, false, "peer on linkless dir must never adopt a pre-metadata prefix");
      assert.equal(peerAttempt.reason, "missing-meta");
      assert.equal(peerAttempt.retryable, true);
      assert.equal(existsSync(`${raw1a}.meta.json`), false);

      // 1b: writer hits short-write EIO on linkless dir with no peer meta -> rolls back short raw -> full-body retry succeeds.
      const id1b = "r19-linkless-short-eio";
      const full1b = "FULL_LINKLESS_BODY_AFTER_SHORT_WRITE\n".repeat(10);
      const raw1b = join(linklessDir, rawName(id1b));
      const origOpen1b = fs.openSync;
      const origWrite1b = fs.writeFileSync;
      let wxFd1b = -1;
      let threw1b = false;
      const openM1b = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
        const fd = origOpen1b.call(fs, p, flags, ...rest);
        if (String(p).endsWith(rawName(id1b)) && flags === "wx") wxFd1b = fd;
        return fd;
      });
      const writeM1b = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
        if (!threw1b && target === wxFd1b) {
          threw1b = true;
          origWrite1b.call(fs, target, "SHORT_PREFIX");
          throw Object.assign(new Error("short write EIO"), { code: "EIO" });
        }
        return origWrite1b.call(fs, target, data, ...rest);
      });
      syncBuiltinESMExports();
      let fail1b;
      try {
        fail1b = captureOwnedToolResult({ dir: linklessDir, root: h.root, toolCallId: id1b, text: full1b });
      } finally {
        openM1b.mock.restore();
        writeM1b.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(threw1b, true);
      assert.equal(fail1b.ok, false);
      assert.equal(fail1b.retryable, true);
      assert.equal(existsSync(raw1b), false, "linkless short-write EIO with no peer metadata must roll back short raw");
      const retry1b = captureOwnedToolResult({ dir: linklessDir, root: h.root, toolCallId: id1b, text: full1b });
      assert.equal(retry1b.ok, true, "retry after rolled-back linkless short-write EIO must succeed");
      assert.equal(readRawToolResult({ dir: linklessDir, toolCallId: id1b, tighten: false }).ok, true);

      // 3a. Linkless claim-write EIO before any bytes written rolls back 0-byte .owner-claim-* so next capture takes over dead owner.
      const claimLinklessDir = join(linklessDir, "sub-unused");
      // Use linklessDir itself (direct child of h.root) with a dead owner.
      writeFileSync(join(linklessDir, "owner"), "999999998", { mode: 0o600 });
      const deadOwnerInfo = statSync(join(linklessDir, "owner"), { bigint: true });
      const claimBase = `.owner-claim-${deadOwnerInfo.dev}-${deadOwnerInfo.ino}`;
      const claimFile = join(linklessDir, claimBase);
      const origOpen3a = fs.openSync;
      const origWrite3a = fs.writeFileSync;
      let claimWxFd = -1;
      let threwClaim = false;
      const openM3a = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
        const fd = origOpen3a.call(fs, p, flags, ...rest);
        if (String(p).endsWith(claimBase) && flags === "wx") claimWxFd = fd;
        return fd;
      });
      const writeM3a = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
        if (!threwClaim && target === claimWxFd) {
          threwClaim = true;
          throw Object.assign(new Error("claim write EIO"), { code: "EIO" });
        }
        return origWrite3a.call(fs, target, data, ...rest);
      });
      syncBuiltinESMExports();
      let claimErr = null;
      try {
        claimSharedSessionOwner(linklessDir, {}, h.root);
      } catch (err) {
        claimErr = err;
      } finally {
        openM3a.mock.restore();
        writeM3a.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(threwClaim, true);
      assert.equal(claimErr?.code, "EIO");
      assert.equal(existsSync(claimFile), false, "failed linkless claim write must roll back 0-byte .owner-claim-*");
      claimSharedSessionOwner(linklessDir, {}, h.root);
      assert.equal(readFileSync(join(linklessDir, "owner"), "utf8"), String(process.pid), "retry after rolled-back linkless claim must install our PID");
      void claimLinklessDir;
    } finally {
      linkM1.mock.restore();
      syncBuiltinESMExports();
    }

    // 4. Mixed-capability root: after linkless fallback in linklessDir, a hardlink-published empty ("") raw in hardlinkDir
    //    (same root, shared guard) MUST NOT be rolled back on pre-rename meta EIO (peer may adopt & pin it).
    const id4 = "r19-mixed-empty-hardlink";
    const raw4 = join(hardlinkDir, rawName(id4));
    const origOpen4 = fs.openSync;
    let hitMeta4 = false;
    const openM4 = t.mock.method(fs, "openSync", (p, ...args) => {
      if (!hitMeta4 && String(p).includes(`.${rawName(id4)}.meta.json-`) && String(p).endsWith(".tmp")) {
        hitMeta4 = true;
        throw Object.assign(new Error("mixed-cap meta EIO"), { code: "EIO" });
      }
      return origOpen4.call(fs, p, ...args);
    });
    syncBuiltinESMExports();
    let fail4;
    try {
      fail4 = captureOwnedToolResult({ dir: hardlinkDir, root: h.root, toolCallId: id4, text: "" });
    } finally {
      openM4.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(hitMeta4, true);
    assert.equal(fail4.ok, false);
    assert.equal(existsSync(raw4), true, "hardlink empty raw in hardlink-capable session must NOT be rolled back after another session used linkless");
    const retry4 = captureOwnedToolResult({ dir: hardlinkDir, root: h.root, toolCallId: id4, text: "" });
    assert.equal(retry4.ok, true, "peer/retry adoption of hardlink empty raw must succeed");

    // 3b. PID reuse of dead ancestor claimant: deeper live successor claim must be respected (no concurrent owner overwrite);
    //     without deeper claim, PID-reusing process chains to deeper claim and takes over safely.
    const pidReuseDir = join(h.root, "r19-pid-reuse");
    mkdirSync(pidReuseDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(pidReuseDir, "owner"), "999999998", { mode: 0o600 });
    const reuseOwnerSt = statSync(join(pidReuseDir, "owner"), { bigint: true });
    const ancestorClaim = join(pidReuseDir, `.owner-claim-${reuseOwnerSt.dev}-${reuseOwnerSt.ino}`);
    writeFileSync(ancestorClaim, `${process.pid}:${"0".repeat(48)}\n`, { mode: 0o600 });
    const ancestorSt = statSync(ancestorClaim, { bigint: true });
    const successorClaim = join(pidReuseDir, `.owner-claim-${ancestorSt.dev}-${ancestorSt.ino}`);
    writeFileSync(successorClaim, `${process.ppid}:${"1".repeat(48)}\n`, { mode: 0o600 });
    claimSharedSessionOwner(pidReuseDir, {}, h.root);
    assert.equal(readFileSync(join(pidReuseDir, "owner"), "utf8"), "999999998", "PID-reusing process must respect live successor's deeper claim and not overwrite owner");
    // Remove live successor claim (simulating no successor yet): PID-reusing process chains cleanly and takes over.
    unlinkSync(successorClaim);
    claimSharedSessionOwner(pidReuseDir, {}, h.root);
    assert.equal(readFileSync(join(pidReuseDir, "owner"), "utf8"), String(process.pid), "PID-reusing process with no live successor must chain and install its PID");

    // 2. Native Windows tightenShadow one-shot lstatSync EIO during displaced-meta protected reread MUST NOT trip fuse!
    resetShadowAccessState();
    const SID = "S-1-5-21-100-200-300-1001";
    const ENV = { SystemRoot: "D:\\WinX" };
    const winAccess = {
      platform: "win32",
      env: ENV,
      execFile(file, args, options) {
        if (file === win32Tool("whoami.exe", ENV)) return `"DOMAIN\\user","${SID}"\r\n`;
        windowsAclCall(file, args, options, ENV, SID);
        return "DSH_SHADOW_ACL_OK";
      },
    };
    const f2 = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine: eng2 } = h.engine({}, "local");
    const longEv2 = f2.session.eventAt(f2.longRound[1]);
    const shortEv2 = f2.session.surface.nodes
      .map((seq) => f2.session.eventAt(seq))
      .find((ev) => ev?.type === "tool/result" && ev.data?.message?.toolCallId === "short-0");
    assert.ok(shortEv2);
    const origRename2 = fs.renameSync;
    const origRead2 = fs.readFileSync;
    const origLstat2 = fs.lstatSync;
    let displaced2 = false;
    let injectedLstatEio2 = false;
    const renM2 = t.mock.method(fs, "renameSync", (src, dst) => {
      const out = origRename2(src, dst);
      if (!displaced2 && String(dst).endsWith(`${rawName("long")}.meta.json`)) {
        displaced2 = true;
        const peerTmp = `${dst}.peer-win`;
        writeFileSync(peerTmp, origRead2.call(fs, dst), { mode: 0o600 });
        displaceOpenMetadata(origRename2, peerTmp, dst);
      }
      return out;
    });
    const lstatM2 = t.mock.method(fs, "lstatSync", (p, ...args) => {
      if (displaced2 && !injectedLstatEio2 && String(p).endsWith(`${rawName("long")}.meta.json`) &&
          new Error().stack.includes("tightenShadow")) {
        injectedLstatEio2 = true;
        throw Object.assign(new Error("Windows transient lstat EIO"), { code: "EIO" });
      }
      return origLstat2.call(fs, p, ...args);
    });
    syncBuiltinESMExports();
    let winCap2;
    try {
      winCap2 = eng2.captureOne(f2.session, longEv2, winAccess);
    } finally {
      renM2.mock.restore();
      lstatM2.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(displaced2, true);
    assert.equal(injectedLstatEio2, true);
    assert.equal(shadowAccessFused(), false, "one-shot lstatSync EIO in Windows tightenShadow must NOT trip the global ACL fuse");
    assert.equal(winCap2.ok, false);
    assert.equal(winCap2.retryable, true, "Windows tightenShadow transient EIO must remain retryable");
    assert.equal(eng2.captureOne(f2.session, shortEv2, winAccess).ok, true, "unrelated ID must not be blocked by fused state");
    assert.equal(eng2.captureOne(f2.session, longEv2, winAccess).ok, true, "retry of original ID must succeed after transient EIO clears");
    resetShadowAccessState();
  } finally {
    resetShadowAccessState();
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 5. Historical cuts: once rawCutRetryAttempts reaches CAPTURE_RETRY_LIMIT (8), an earlier retryable round
  //    MUST STILL block committing a later checkpoint instead of falling through and stranding it behind the floor!
  const h5 = runtime(t);
  const f5 = h5.use(fixture({ totalTokens: 155000, long: { name: "shell", tokens: 80000 } }));
  route(f5, { contextWindow: 400000 });
  f5.round("second-old", { tokens: 50000, turn: 1, text: "SECOND_OLD_EXHAUST\n".repeat(400) });
  addRecentTurn(f5);
  const { engine: eng5 } = h5.engine({}, "local");
  h5.capture(eng5, f5);
  const st5 = eng5.stateFor(f5.agent());
  st5.rawCutRetryAttempts = 8; // Exhaust CAPTURE_RETRY_LIMIT!
  let scheduled5 = 0;
  eng5.scheduleMaintenanceRetry = () => { scheduled5 += 1; };
  const origOpen5 = fs.openSync;
  let injected5 = false;
  const openM5 = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!injected5 && String(p).endsWith(rawName("long")) &&
        new Error().stack.includes("canRestoreHistorical")) {
      injected5 = true;
      throw Object.assign(new Error("exhausted-budget EIO"), { code: "EIO" });
    }
    return origOpen5.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  try {
    await eng5.finishTurn(f5.agent(), f5.session.snapshotEvents(), { skipCapture: true });
  } finally {
    openM5.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injected5, true);
  assert.equal(scheduled5, 0, "exhausted retry budget must not schedule additional retry timers");
  assert.equal(f5.summaries().length, 0, "exhausted retry budget must still block later checkpoints so earlier round is never stranded");
  // Once I/O recovers on a subsequent turn, the earlier round is still ahead of the floor and cuts cleanly.
  await eng5.finishTurn(f5.agent(), f5.session.snapshotEvents(), { skipCapture: false });
  assert.ok(f5.summaries().length >= 1, "after I/O recovers, earlier round must remain eligible and cut cleanly");

  // 6a. Permanent duplicate-tool-call-id refusal MUST survive 64-session LRU eviction (dropSessionState) across A -> B -> A!
  // 6b. recoverVisibleRawBatch with startIndex > 0 after mid-batch root switch MUST invalidate already-warmed entries AND verify new root dir!
  const h6 = runtime(t);
  const f6 = h6.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6 } = h6.engine({}, "local");
  h6.capture(eng6, f6);
  const longKey6 = eng6.rawKey(f6.session, "long");
  const conflictEv6 = {
    seq: 9999,
    type: "tool/result",
    data: { turn: 2, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: "CONFLICT_EVICT_BODY" }] }) },
  };
  assert.equal(eng6.captureOne(f6.session, conflictEv6).reason, "duplicate-tool-call-id");
  // Evict session tables (simulating 64-session LRU eviction).
  eng6.dropSessionState(f6.session.id);
  assert.equal(eng6.rawSeen.has(longKey6), false);
  const rootB6 = `${h6.root}-r19-b`;
  mkdirSync(join(rootB6, f6.session.id), { recursive: true, mode: 0o700 });
  const savedShadow6 = process.env.SPINE_SHADOW_DIR;
  try {
    process.env.SPINE_SHADOW_DIR = rootB6;
    eng6.recoverVisibleRaw(f6.session);
    assert.equal(eng6.rawSeen.get(longKey6)?.reason, "duplicate-tool-call-id");
    process.env.SPINE_SHADOW_DIR = h6.root;
    eng6.recoverVisibleRaw(f6.session);
    assert.equal(eng6.rawSeen.get(longKey6)?.ok, false, "eviction + return to A must NEVER resurrect permanent duplicate-tool-call-id");
    assert.equal(eng6.rawSeen.get(longKey6)?.reason, "duplicate-tool-call-id");
    assert.equal(eng6.rawVerifiedSet(f6.session).has("long"), false, "rawVerifiedSet must never approve permanently refused ID after eviction");

    // 6b: Mid-batch root change with startIndex > 0.
    const visibleIds = [...new Set(eng6.surfaceToolIds(f6.session))];
    assert.ok(visibleIds.length >= 2);
    const firstId = visibleIds.find((id) => id !== "long");
    const orderedIds = [firstId, ...visibleIds.filter((id) => id !== firstId)];
    const firstKey = eng6.rawKey(f6.session, firstId);
    eng6.dropSessionState(f6.session.id);
    process.env.SPINE_SHADOW_DIR = h6.root;
    const b0 = eng6.recoverVisibleRawBatch(f6.session, {}, 0, 1, orderedIds);
    assert.equal(b0.nextIndex, 1);
    assert.equal(eng6.rawSeen.get(firstKey)?.ok, true, "batch 0 under root A warms firstId");
    // Switch to root B BEFORE batch 1 (startIndex = 1) with a failing ensureShadowDir access hook.
    process.env.SPINE_SHADOW_DIR = rootB6;
    let checkedDirB = false;
    const failAccessB = {
      runner({ path }) {
        if (String(path).includes(rootB6)) checkedDirB = true;
        throw new Error("ACL denied on B mid-batch");
      },
    };
    const b1 = eng6.recoverVisibleRawBatch(f6.session, failAccessB, 1, 10, orderedIds);
    assert.equal(b1.done, true);
    assert.equal(checkedDirB, true, "mid-batch root switch with startIndex > 0 must verify new root directory");
    assert.equal(eng6.rawSeen.get(firstKey)?.ok, false, "mid-batch root switch with startIndex > 0 must invalidate already-warmed A entries");
    assert.equal(eng6.rawSeen.get(firstKey)?.reason, "hash-mismatch");
    assert.equal(eng6.rawSeen.get(firstKey)?.retryable, true);
    assert.equal(eng6.rawSeen.get(longKey6)?.reason, "duplicate-tool-call-id", "mid-batch root switch must still preserve permanent refusals");
  } finally {
    if (savedShadow6 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow6;
    fs.rmSync(rootB6, { recursive: true, force: true });
  }
});

test("Round 20 invariants: replay detects visible duplicates, ordinary cut rechecks permanent refusals after summarize, .wx marker blocks EPERM-vs-hardlink prefix adoption & enables dead linkless crash recovery, partial owner claim fails closed & shared saveShadowTransaction respects live owner, recoverVisibleRawBatch verifies dir created between batches, Windows second meta rename avoids fuse", async (t) => {
  // 1. Replay duplicate visible toolCallId with conflicting body: captureNew, captureNewBatch, recoverVisibleRaw, and commitSelectedSpan must all detect & refuse!
  const h1 = runtime(t);
  const f1 = h1.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 30000 } }));
  route(f1);
  // Append a second conflicting tool/result event with the SAME toolCallId "long" on the visible surface!
  f1.round("long", { turn: 1, tokens: 500, text: "CONFLICTING_REPLAY_SECOND_BODY\n".repeat(40) });
  const { engine: eng1 } = h1.engine({}, "local");
  eng1.captureNew(f1.session, f1.session.snapshotEvents());
  const dupKey1 = eng1.rawKey(f1.session, "long");
  assert.equal(eng1.rawSeen.get(dupKey1)?.ok, false, "captureNew must detect second conflicting visible duplicate");
  assert.equal(eng1.rawSeen.get(dupKey1)?.reason, "duplicate-tool-call-id");

  // Also test captureNewBatch on replay with two conflicting events for the same toolCallId in one batch!
  const h1Batch = runtime(t);
  const f1Batch = h1Batch.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 30000 } }));
  f1Batch.round("long", { turn: 1, tokens: 500, text: "BATCH_CONFLICTING_DUPLICATE\n".repeat(40) });
  const { engine: eng1Batch } = h1Batch.engine({}, "local");
  eng1Batch.captureCursor.set(f1Batch.session.id, 0);
  const batchDup = eng1Batch.captureNewBatch(f1Batch.session, f1Batch.session.snapshotEvents(), undefined, { resultLimit: 20, eventLimit: 100 });
  assert.equal(batchDup.blocked, true, "captureNewBatch must block on second conflicting duplicate");
  assert.equal(eng1Batch.rawSeen.get(eng1Batch.rawKey(f1Batch.session, "long"))?.reason, "duplicate-tool-call-id");

  // And even when restartCaptureCursor skips the 1st occurrence, recoverVisibleRawBatch must catch the visible duplicate!
  const h1Skip = runtime(t);
  const f1Skip = h1Skip.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 30000 } }));
  f1Skip.round("long", { turn: 1, tokens: 500, text: "SKIP_CURSOR_CONFLICT_DUPLICATE\n".repeat(40) });
  const { engine: eng1Skip } = h1Skip.engine({}, "local");
  eng1Skip.captureNewBatch(f1Skip.session, f1Skip.session.snapshotEvents(), undefined, { resultLimit: 20, eventLimit: 100 });
  eng1Skip.recoverVisibleRawBatch(f1Skip.session, {}, 0, 20);
  assert.equal(eng1Skip.rawSeen.get(eng1Skip.rawKey(f1Skip.session, "long"))?.reason, "duplicate-tool-call-id", "recoverVisibleRawBatch must detect duplicate even when restartCaptureCursor skipped 1st occurrence");

  // Also test captureNewBatch + warm-cache recoverVisibleRaw detection!
  const h1b = runtime(t);
  const f1b = h1b.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 30000 } }));
  const { engine: eng1b } = h1b.engine({}, "local");
  // Capture first body alone so rawSeen is warm ok, THEN append conflicting duplicate on surface and call recoverVisibleRaw.
  h1b.capture(eng1b, f1b);
  assert.equal(eng1b.rawSeen.get(eng1b.rawKey(f1b.session, "long"))?.ok, true);
  f1b.round("long", { turn: 1, tokens: 500, text: "WARM_CACHE_CONFLICT_BODY\n".repeat(40) });
  eng1b.recoverVisibleRaw(f1b.session);
  assert.equal(eng1b.rawSeen.get(eng1b.rawKey(f1b.session, "long"))?.reason, "duplicate-tool-call-id", "recoverVisibleRaw must check visible surface mismatch even when rawSeen is warm ok");

  // 2. Ordinary cut (retaining=false): conflicting tool/result recorded during await this.summarize() MUST cancel checkpoint append!
  const h2 = runtime(t);
  const f2 = h2.use(fixture({ totalTokens: 55000, long: { name: "shell", tokens: 30000 } }));
  route(f2);
  turnEnd(f2, 1);
  const { engine: eng2 } = h2.engine({}, "local");
  h2.capture(eng2, f2);
  const origSummarize2 = eng2.summarize.bind(eng2);
  let conflictInjected2 = false;
  eng2.summarize = async (req, agent, signal) => {
    const res = await origSummarize2(req, agent, signal);
    if (!conflictInjected2) {
      conflictInjected2 = true;
      // Record a conflicting duplicate for "long" outside the selected span while summarize was pending!
      const conflictEv = {
        seq: 99999,
        type: "tool/result",
        data: { turn: 2, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: "INFLIGHT_CONFLICT_DURING_SUMMARIZE" }] }) },
      };
      assert.equal(eng2.captureOne(f2.session, conflictEv).reason, "duplicate-tool-call-id");
    }
    return res;
  };
  await eng2.finishTurn(f2.agent(), f2.session.snapshotEvents(), { skipCapture: true });
  assert.equal(conflictInjected2, true);
  assert.equal(f2.summaries().length, 0, "ordinary cut must NOT commit a checkpoint after a permanent refusal is recorded during summarize");

  // Shared-guard filesystem tests (3, 4, 5, 7)
  const h = runtime(t);
  const dir = join(h.root, "r20-shared");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "d".repeat(48) }) + "\n", { mode: 0o600 });

  try {
    // 3. Writer gets EPERM on linkSync while peer has hardlink permission (dirSupportsHardlinks === true):
    //    writer's .wx marker MUST block peer from adopting & pinning writer's partial prefix!
    const id3 = "r20-eperm-vs-hardlink";
    const prefix3 = "EPERM_PARTIAL_PREFIX";
    const full3 = `${prefix3}_EXTENDED_FULL_BODY`;
    const raw3 = join(dir, rawName(id3));
    const origLink3 = fs.linkSync;
    const origOpen3 = fs.openSync;
    const origWrite3 = fs.writeFileSync;
    let wxFd3 = -1;
    let peerResult3 = null;
    let peerDirHardlinkSupported = false;
    let peerCanAdoptDuringWrite = true;
    let sawWxMarkerDuringWrite = false;
    const linkM3 = t.mock.method(fs, "linkSync", (src, dst) => {
      // Simulate writer denied EPERM on raw file while probe (.spine-hl-probe-*) succeeds for peer!
      if (String(dst).endsWith(rawName(id3))) throw Object.assign(new Error("writer EPERM"), { code: "EPERM" });
      return origLink3(src, dst);
    });
    const openM3 = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
      const fd = origOpen3.call(fs, p, flags, ...rest);
      if (String(p).endsWith(rawName(id3)) && flags === "wx") wxFd3 = fd;
      return fd;
    });
    const writeM3 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
      if (target === wxFd3 && !peerResult3) {
        origWrite3.call(fs, target, prefix3);
        sawWxMarkerDuringWrite = readdirSync(dir).some((name) => name.startsWith(`${rawName(id3)}.wx-`));
        // Independently verify separate-process peer predicate (bypassing in-process LIVE_PENDING):
        peerDirHardlinkSupported = dirSupportsHardlinks(dir);
        peerCanAdoptDuringWrite = canAdoptPreMetaRaw(dir, raw3);
        peerResult3 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id3, text: prefix3 });
        // Writer now finishes writing the remaining bytes of full3!
        origWrite3.call(fs, target, "_EXTENDED_FULL_BODY");
        return;
      }
      return origWrite3.call(fs, target, data, ...rest);
    });
    syncBuiltinESMExports();
    let writerRes3;
    try {
      writerRes3 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id3, text: full3 });
    } finally {
      linkM3.mock.restore();
      openM3.mock.restore();
      writeM3.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(sawWxMarkerDuringWrite, true, "linkless fallback must publish .wx marker before writing raw body");
    assert.equal(peerDirHardlinkSupported, true, "peer must have hardlink support in dir");
    assert.equal(peerCanAdoptDuringWrite, false, ".wx marker must block separate-process hardlink peer from adopting partial prefix");
    assert.equal(peerResult3?.ok, false, "peer with hardlink permission must NOT adopt EPERM writer's partial prefix");
    assert.equal(peerResult3?.reason, "missing-meta");
    assert.equal(peerResult3?.retryable, true);
    assert.equal(writerRes3.ok, true, "writer must complete full body cleanly");
    assert.equal(readdirSync(dir).some((name) => name.startsWith(`${rawName(id3)}.wx-`)), false, ".wx-* marker must be cleaned up after metaPath lands");
    assert.equal(readRawToolResult({ dir, toolCallId: id3, tighten: false }).ok, true);

    // 5b. Dead linkless writer crash recovery: complete nonempty raw + dead .wx marker -> shared linkless retry adopts & publishes metaPath!
    const id5 = "r20-dead-linkless-crash";
    const body5 = "CRASHED_LINKLESS_COMPLETE_BODY\n".repeat(12);
    const raw5 = join(dir, rawName(id5));
    writeFileSync(raw5, body5, { mode: 0o600 });
    writeFileSync(`${raw5}.wx`, `999999997:${"e".repeat(48)}\n`, { mode: 0o600 });
    const origLink5 = fs.linkSync;
    const linkM5 = t.mock.method(fs, "linkSync", (src, dst) => {
      if (String(dst).includes(dir)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
      return origLink5(src, dst);
    });
    syncBuiltinESMExports();
    let crashRecover5;
    try {
      crashRecover5 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id5, text: body5 });
    } finally {
      linkM5.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(crashRecover5.ok, true, "shared linkless capture must adopt complete raw from a proven-dead .wx writer");
    assert.equal(existsSync(`${raw5}.wx`), false, "dead .wx marker must be cleaned up after adoption publishes metaPath");
    assert.equal(readRawToolResult({ dir, toolCallId: id5, tighten: false }).ok, true);

    // 4a. Partial numeric owner claim prefix (missing :<48-hex>\n) MUST fail closed and NOT admit a second takeover winner!
    const partialClaimDir = join(h.root, "r20-partial-claim");
    mkdirSync(partialClaimDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(partialClaimDir, "owner"), "999999998", { mode: 0o600 });
    const pOwnerSt = statSync(join(partialClaimDir, "owner"), { bigint: true });
    writeFileSync(join(partialClaimDir, `.owner-claim-${pOwnerSt.dev}-${pOwnerSt.ino}`), "999999997", { mode: 0o600 });
    claimSharedSessionOwner(partialClaimDir, {}, h.root);
    assert.equal(readFileSync(join(partialClaimDir, "owner"), "utf8"), "999999998", "unterminated numeric claim prefix must fail closed without chaining");

    // 4b. saveShadowTransaction under shared guard MUST consult claimSharedSessionOwner and preserve live other owner!
    const sharedSaveDir = join(h.root, "r20-shared-save-owner");
    mkdirSync(sharedSaveDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(sharedSaveDir, "owner"), String(process.ppid), { mode: 0o600 });
    const saveRes4b = saveShadowTransaction({
      shadow: h.root,
      file: join(sharedSaveDir, "cut-9801-12345678.txt"),
      body: shadowFileBody("r20-shared-save-owner", "SHARED_SAVE_OWNER_BODY\n".repeat(20)),
      required: true,
      sessionKey: "r20-shared-save-owner",
      cap: 1024 * 1024,
      rotationIO: { markPendingCut: true },
    });
    assert.equal(saveRes4b.ok, true);
    assert.equal(readFileSync(join(sharedSaveDir, "owner"), "utf8"), String(process.ppid), "saveShadowTransaction under shared guard must preserve live other session owner");

    // 7. Second benign metadata rename during Windows defaultShadowAccessRunner MUST NOT trip global ACL fuse!
    resetShadowAccessState();
    const SID = "S-1-5-21-100-200-300-1001";
    const ENV = { SystemRoot: "D:\\WinX" };
    const f7 = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine: eng7 } = h.engine({}, "local");
    const longEv7 = f7.session.eventAt(f7.longRound[1]);
    const origRename7 = fs.renameSync;
    const origRead7 = fs.readFileSync;
    let firstDisplace7 = false;
    let secondDisplace7 = false;
    const winAccess7 = {
      platform: "win32",
      env: ENV,
      execFile(file, args, options) {
        if (file === win32Tool("whoami.exe", ENV)) return `"DOMAIN\\user","${SID}"\r\n`;
        const parsed = windowsAclCall(file, args, options, ENV, SID);
        // On readProtectedExisting()'s metadata ACL verification, simulate a SECOND concurrent identical peer rename!
        if (firstDisplace7 && !secondDisplace7 && parsed.kind === "file" && parsed.path.endsWith(`${rawName("long")}.meta.json`)) {
          secondDisplace7 = true;
          const peer2 = `${parsed.path}.peer-win2`;
          writeFileSync(peer2, origRead7.call(fs, parsed.path), { mode: 0o600 });
          origRename7(peer2, parsed.path);
        }
        return "DSH_SHADOW_ACL_OK";
      },
    };
    const renM7 = t.mock.method(fs, "renameSync", (src, dst) => {
      const out = origRename7(src, dst);
      if (!firstDisplace7 && String(dst).endsWith(`${rawName("long")}.meta.json`)) {
        firstDisplace7 = true;
        const peer1 = `${dst}.peer-win1`;
        writeFileSync(peer1, origRead7.call(fs, dst), { mode: 0o600 });
        displaceOpenMetadata(origRename7, peer1, dst);
      }
      return out;
    });
    syncBuiltinESMExports();
    let cap7;
    try {
      resetShadowAccessState(); // forget native SID cached during fixture initialization
      cap7 = eng7.captureOne(f7.session, longEv7, winAccess7);
    } finally {
      renM7.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(firstDisplace7, true);
    assert.equal(secondDisplace7, true);
    assert.equal(shadowAccessFused(), false, "second benign metadata rename during Windows ACL verification must NOT trip the global fuse");
    assert.equal(cap7.ok, false);
    assert.equal(cap7.retryable, true, "second metadata displacement must stay retryable");
    assert.equal(eng7.captureOne(f7.session, longEv7, winAccess7).ok, true, "retry after second Windows metadata displacement must succeed");
    resetShadowAccessState();
  } finally {
    resetShadowAccessState();
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 6. recoverVisibleRawBatch: if session dir does NOT exist on startIndex=0 and is created before startIndex>0,
  //    the nonzero batch MUST still invoke ensureShadowDir instead of reading unverified files!
  const h6 = runtime(t);
  const f6 = h6.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6 } = h6.engine({}, "local");
  const ids6 = [...new Set(eng6.surfaceToolIds(f6.session))];
  assert.ok(ids6.length >= 2);
  const sDir6 = join(h6.root, f6.session.id);
  assert.equal(existsSync(sDir6), false);
  const batch0 = eng6.recoverVisibleRawBatch(f6.session, {}, 0, 1, ids6);
  assert.equal(batch0.nextIndex, 1);
  // Now create sDir6 + valid raw/meta for ids6[1] BEFORE batch 1!
  mkdirSync(sDir6, { recursive: true, mode: 0o700 });
  const ev6b = f6.session.surface.nodes.map((s) => f6.session.eventAt(s)).find((e) => e?.data?.message?.toolCallId === ids6[1]);
  assert.ok(captureOwnedToolResult({ dir: sDir6, root: h6.root, toolCallId: ids6[1], text: ev6b.data.message.content[0].text }).ok);
  let verifiedDir6 = false;
  const denyAccess6 = {
    runner({ path }) {
      if (String(path).includes(f6.session.id)) verifiedDir6 = true;
      throw new Error("ACL denied on newly created dir");
    },
  };
  const batch1 = eng6.recoverVisibleRawBatch(f6.session, denyAccess6, 1, 10, ids6);
  assert.equal(batch1.done, true);
  assert.equal(verifiedDir6, true, "batch with startIndex > 0 must verify session dir created after earlier absent-dir batch");
  assert.equal(eng6.rawSeen.has(eng6.rawKey(f6.session, ids6[1])), false, "failing ensureShadowDir on newly created dir must refuse reading unverified raw");
});

test("Round 21 invariants: inode-bound peer adoption rejects retry's partial raw & preserves live .wx-*, ordinary cut cancels on post-summarize missing-file, marker-bearing duplicate with contradicting head/tail rejected, mixed-capability absent owner serializes on init claim, dead partial raw & dead partial claim & 032a26e claim recover, replaced/appeared recovery dir verified & warm batch honors limit", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r21-shared");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "e".repeat(48) }) + "\n", { mode: 0o600 });

  try {
    // 1. Inode-bound P1 -> P2 -> P3 peer adoption: if raw is rolled back and a retry creates a new raw inode + live .wx-*
    //    between P1 read and P3 check, peer MUST refuse adoption, write NO metaPath, and NOT unlink the live retry's .wx-*!
    const id1 = "r21-inode-bound-adopt";
    const body1 = "ORIGINAL_PREFIX_MATCH";
    const raw1 = join(dir, rawName(id1));
    writeFileSync(raw1, body1, { mode: 0o600 });
    const liveRetryMarker = `${raw1}.wx-${process.ppid}-${"a".repeat(48)}-12345678`;
    const origLink1 = fs.linkSync;
    let swappedDuringProbe = false;
    const linkM1 = t.mock.method(fs, "linkSync", (src, dst) => {
      const out = origLink1(src, dst);
      if (!swappedDuringProbe && String(dst).includes(".spine-hl-probe-")) {
        swappedDuringProbe = true;
        // Simulate rollback of original raw + retry creating a new inode and live .wx-* marker!
        unlinkSync(raw1);
        writeFileSync(liveRetryMarker, "", { mode: 0o600 });
        writeFileSync(raw1, body1, { mode: 0o600 });
      }
      return out;
    });
    syncBuiltinESMExports();
    let peerAdopt1;
    try {
      peerAdopt1 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: body1 });
    } finally {
      linkM1.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(swappedDuringProbe, true);
    assert.equal(peerAdopt1.ok, false, "peer must refuse adoption when raw inode changed between P1 read and P3 check");
    assert.equal(peerAdopt1.reason, "missing-meta");
    assert.equal(peerAdopt1.retryable, true);
    assert.equal(existsSync(`${raw1}.meta.json`), false, "aborted adoption must not publish metaPath");
    assert.equal(existsSync(liveRetryMarker), true, "aborted adoption must never remove retry's live .wx-* marker");
    unlinkSync(liveRetryMarker);

    // 4. Mixed-capability absent owner: both hardlink and linkless writers serialize via .owner-claim-init!
    const absentDir = join(h.root, "r21-absent-owner");
    mkdirSync(absentDir, { recursive: true, mode: 0o700 });
    // Live linkless peer holds .owner-claim-init BEFORE owner exists yet: hardlink writer MUST NOT race to install owner!
    writeFileSync(join(absentDir, ".owner-claim-init"), `${process.ppid}:${"b".repeat(48)}\n`, { mode: 0o600 });
    claimSharedSessionOwner(absentDir, {}, h.root);
    assert.equal(existsSync(join(absentDir, "owner")), false, "hardlink writer must respect live peer's .owner-claim-init and not race on absent owner");

    // 5b. Dead linkless partial raw crash recovery: strict prefix + inode-bound dead .wxi-* recovers cleanly,
    //     while a contradicting dead partial raw is refused as duplicate-tool-call-id without overwriting!
    const id5b = "r21-dead-partial-raw";
    const full5b = "COMPLETE_RECOVERED_AFTER_PARTIAL_CRASH\n".repeat(15);
    const raw5b = join(dir, rawName(id5b));
    writeFileSync(raw5b, "COMPLETE_RECOVERED_AFTER", { mode: 0o600 });
    const deadWx5b = makeWxiMarker(raw5b, full5b, 999999997, "c".repeat(48), "abcdef01");
    writeFileSync(deadWx5b, "", { mode: 0o600 });
    const origLink5b = fs.linkSync;
    const linkM5b = t.mock.method(fs, "linkSync", (src, dst) => {
      if (String(dst).includes(dir)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
      return origLink5b(src, dst);
    });
    syncBuiltinESMExports();
    let recover5b;
    try {
      recover5b = captureOwnedToolResult({ dir, root: h.root, toolCallId: id5b, text: full5b });
    } finally {
      linkM5b.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(recover5b.ok, true, "dead linkless partial raw must recover cleanly via full-body replacement");
    assert.equal(existsSync(deadWx5b), false, "dead .wx-* marker must be cleaned up after partial raw recovery");
    assert.equal(readFileSync(raw5b, "utf8"), full5b);
    assert.equal(readRawToolResult({ dir, toolCallId: id5b, tighten: false }).ok, true);

    // 6a. Upgrade compatibility: 032a26e dead claim "<pid>:<48-hex>" without trailing newline must chain cleanly!
    const upgDir = join(h.root, "r21-upgrade-claim");
    mkdirSync(upgDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(upgDir, "owner"), "999999998", { mode: 0o600 });
    const upgSt = statSync(join(upgDir, "owner"), { bigint: true });
    writeFileSync(join(upgDir, `.owner-claim-${upgSt.dev}-${upgSt.ino}`), `999999997:${"d".repeat(48)}`, { mode: 0o600 });
    claimSharedSessionOwner(upgDir, {}, h.root);
    assert.equal(readFileSync(join(upgDir, "owner"), "utf8"), String(process.pid), "032a26e newline-free dead claim must chain and not strand owner");

    // 6b. Dead linkless mid-claim crash: empty 0-byte .owner-claim-* + dead .wx-* marker chains past 0-byte claim!
    const deadClaimCrashDir = join(h.root, "r21-dead-claim-crash");
    mkdirSync(deadClaimCrashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(deadClaimCrashDir, "owner"), "999999998", { mode: 0o600 });
    const crashOwnerSt = statSync(join(deadClaimCrashDir, "owner"), { bigint: true });
    const crashClaimPath = join(deadClaimCrashDir, `.owner-claim-${crashOwnerSt.dev}-${crashOwnerSt.ino}`);
    writeFileSync(crashClaimPath, "", { mode: 0o600 });
    writeFileSync(`${crashClaimPath}.wx-999999997-${"e".repeat(48)}-11223344`, "", { mode: 0o600 });
    claimSharedSessionOwner(deadClaimCrashDir, {}, h.root);
    assert.equal(readFileSync(join(deadClaimCrashDir, "owner"), "utf8"), String(process.pid), "0-byte claim from proven-dead linkless claimant must chain cleanly");
  } finally {
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 2. Ordinary cut: if raw disappears (pinCachedRaw stores retryable missing-file via session/event) during await this.summarize(),
  //    commitSelectedSpan MUST NOT append a checkpoint citing a missing backup!
  const h2 = runtime(t);
  const f2 = h2.use(fixture({ totalTokens: 55000, long: { name: "shell", tokens: 30000 } }));
  route(f2);
  turnEnd(f2, 1);
  const { engine: eng2, ctx: ctx2 } = h2.engine({}, "local");
  h2.capture(eng2, f2);
  const longPath2 = eng2.rawSeen.get(eng2.rawKey(f2.session, "long")).path;
  const origSum2 = eng2.summarize.bind(eng2);
  let removedDuringSum2 = false;
  eng2.summarize = async (req, agent, signal) => {
    const res = await origSum2(req, agent, signal);
    if (!removedDuringSum2) {
      removedDuringSum2 = true;
      unlinkSync(longPath2);
      // Emit same-body session/event so pinCachedRaw stores retryable missing-file while summarize is pending.
      ctx2.emit("session/event", f2.session, f2.session.eventAt(f2.longRound[1]));
      assert.equal(eng2.rawSeen.get(eng2.rawKey(f2.session, "long"))?.reason, "missing-file");
      assert.equal(eng2.rawSeen.get(eng2.rawKey(f2.session, "long"))?.retryable, true);
    }
    return res;
  };
  await eng2.finishTurn(f2.agent(), f2.session.snapshotEvents(), { skipCapture: true });
  assert.equal(removedDuringSum2, true);
  assert.equal(f2.summaries().length, 0, "ordinary cut must NOT commit a checkpoint after raw disappears during summarize");

  // 3. Marker-bearing duplicate with contradicting head/tail MUST be rejected as duplicate-tool-call-id!
  const h3 = runtime(t);
  const f3 = h3.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 30000 } }));
  route(f3);
  turnEnd(f3, 1);
  f3.round("long", { turn: 1, tokens: 500, text: `CONTRADICTING_HEAD\n\n${PRUNE_MARKER}\n\nCONTRADICTING_TAIL` });
  const { engine: eng3 } = h3.engine({}, "local");
  eng3.captureCursor.set(f3.session.id, 0);
  eng3.captureNew(f3.session, f3.session.snapshotEvents());
  assert.equal(eng3.rawSeen.get(eng3.rawKey(f3.session, "long"))?.ok, false, "marker-bearing duplicate with contradicting head/tail must be rejected");
  assert.equal(eng3.rawSeen.get(eng3.rawKey(f3.session, "long"))?.reason, "duplicate-tool-call-id");
  await eng3.finishTurn(f3.agent(), f3.session.snapshotEvents(), { skipCapture: true });
  assert.equal(f3.summaries().length, 0, "marker-bearing contradicting duplicate must never be checkpointed");

  // 7 & 8. Replaced session dir between nonzero-index batches re-runs ensureShadowDir, AND warm recovery honors batch limit!
  const h7 = runtime(t);
  const f7 = h7.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng7 } = h7.engine({}, "local");
  h7.capture(eng7, f7);
  const ids7 = [...new Set(eng7.surfaceToolIds(f7.session))];
  assert.ok(ids7.length >= 3);
  // (8) Warm recovery with limit=1 must yield after 1 warm entry instead of scanning all surface entries!
  const warmBatch = eng7.recoverVisibleRawBatch(f7.session, {}, 0, 1, ids7);
  assert.equal(warmBatch.nextIndex, 1, "warm recovery must honor batch limit=1");
  assert.equal(warmBatch.done, false);

  // (7b) Replace session dir at the exact same path between Batch 0 and Batch 1: Batch 1 MUST re-verify via ensureShadowDir!
  const sDir7 = join(h7.root, f7.session.id);
  const oldDir7 = `${sDir7}-replaced-old`;
  fs.renameSync(sDir7, oldDir7);
  mkdirSync(sDir7, { recursive: true, mode: 0o700 });
  let recheckedReplacedDir = false;
  const denyReplaced7 = {
    runner({ path }) {
      if (String(path).includes(f7.session.id)) recheckedReplacedDir = true;
      throw new Error("ACL denied on replaced dir");
    },
  };
  eng7.rawSeen.delete(eng7.rawKey(f7.session, ids7[1]));
  const afterReplace = eng7.recoverVisibleRawBatch(f7.session, denyReplaced7, 1, 10, ids7);
  assert.equal(afterReplace.done, true);
  assert.equal(recheckedReplacedDir, true, "replacing session dir at the same path between batches must force ensureShadowDir re-verification");
  assert.equal(eng7.rawSeen.has(eng7.rawKey(f7.session, ids7[1])), false, "failing ensureShadowDir on replaced dir must refuse reading unverified raw");
  fs.rmSync(oldDir7, { recursive: true, force: true });
});

test("Round 22 invariants: dead partial raw refuses contradicting body & serializes on fixed claim key, S1-S4 blocks stale same-inode read & symlinks, cold/forged-replace/empty-body marker duplicates rejected, root switch during summarize cancels cut, mid-read recovery dir swap refused & synthetic missing stays retryable, terminated worker partial claim chains cleanly", async (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r22-shared");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(h.root, ".spine-rotation.lock");
  writeFileSync(lockFile, JSON.stringify({ v: 1, pid: 999999999, id: "f".repeat(48) }) + "\n", { mode: 0o600 });

  try {
    // 1. Dead partial raw with contradicting bytes MUST NOT be overwritten; returns non-retryable duplicate-tool-call-id.
    const id1 = "r22-dead-partial-contradict";
    const raw1 = join(dir, rawName(id1));
    const deadWx1 = `${raw1}.wx-999999997-${"a".repeat(48)}-11112222`;
    writeFileSync(raw1, "DIFFERENT_ORIGINAL_PREFIX", { mode: 0o600 });
    writeFileSync(deadWx1, "", { mode: 0o600 });
    const contradict1 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id1, text: "UNRELATED_CONFLICTING_BODY\n".repeat(5) });
    assert.equal(contradict1.ok, false);
    assert.equal(contradict1.reason, "duplicate-tool-call-id");
    assert.equal(contradict1.retryable, false);
    assert.equal(readFileSync(raw1, "utf8"), "DIFFERENT_ORIGINAL_PREFIX", "contradicting dead partial raw must never be overwritten");
    assert.equal(existsSync(`${raw1}.meta.json`), false);

    // 2. S1 -> S2 -> S3 -> S4: live writer extends same inode and exits during S2 marker inspection;
    //    because S3 reads AFTER S2 proves the writer dead, a replay matching only the old short prefix
    //    MUST see the extended final bytes and refuse as duplicate-tool-call-id (never adopting stale prefix)!
    const id2 = "r22-s1-s4-stale-inode";
    const raw2 = join(dir, rawName(id2));
    const liveWx2 = `${raw2}.wx-${process.ppid}-${"d".repeat(48)}-99887766`;
    const deadWx2 = `${raw2}.wx-999999997-${"d".repeat(48)}-99887766`;
    writeFileSync(raw2, "OLD_PREFIX", { mode: 0o600 });
    writeFileSync(liveWx2, "", { mode: 0o600 });
    const origReaddir2 = fs.readdirSync;
    let simulatedExtend2 = false;
    const readdirM2 = t.mock.method(fs, "readdirSync", (p, ...rest) => {
      if (!simulatedExtend2 && String(p).endsWith("r22-shared")) {
        simulatedExtend2 = true;
        // Writer appends more bytes to the SAME inode and dies before S2 returns!
        fs.appendFileSync(raw2, "_EXTENDED_FULL_BODY");
        unlinkSync(liveWx2);
        writeFileSync(deadWx2, "", { mode: 0o600 });
      }
      return origReaddir2(p, ...rest);
    });
    syncBuiltinESMExports();
    let staleRes2;
    try {
      staleRes2 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id2, text: "OLD_PREFIX" });
    } finally {
      readdirM2.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(simulatedExtend2, true);
    assert.equal(staleRes2.ok, false, "S3 reading after S2 must see extended final inode bytes and refuse short stale prefix");
    assert.equal(staleRes2.reason, "duplicate-tool-call-id");
    assert.equal(staleRes2.retryable, false);
    assert.equal(existsSync(`${raw2}.meta.json`), false, "stale short replay must never publish bad metadata over extended inode");

    // 3. Fixed per-file recovery claim key (.owner-claim-raw-<basename>): live peer holding claim blocks concurrent dead-marker adopter!
    const id3 = "r22-dead-claim-serialize";
    const body3 = "EXACT_DEAD_BODY_SERIALIZED\n".repeat(8);
    const raw3 = join(dir, rawName(id3));
    writeFileSync(raw3, body3, { mode: 0o600 });
    writeFileSync(`${raw3}.wx-999999997-${"b".repeat(48)}-33334444`, "", { mode: 0o600 });
    writeFileSync(join(dir, `.owner-claim-raw-${rawName(id3)}`), `${process.ppid}:${"c".repeat(48)}\n`, { mode: 0o600 });
    const blockedAdopt3 = captureOwnedToolResult({ dir, root: h.root, toolCallId: id3, text: body3 });
    assert.equal(blockedAdopt3.ok, false, "live peer holding fixed recovery claim must block concurrent exact-byte adopter");
    assert.equal(blockedAdopt3.reason, "missing-meta");
    assert.equal(blockedAdopt3.retryable, true);
    assert.equal(existsSync(`${raw3}.meta.json`), false);

    // 7. Terminated managed save worker (sharing process.pid) leaving 0-byte .owner-claim-* + .wx-<pid>-<deadWorkerOwner>-*
    //    must fail closed while registered active and chain cleanly after recoverTimedOutShadowWorker unregisters it!
    const deadWorkerToken = "9".repeat(48);
    assert.equal(registerActiveShadowWorkerOwner(deadWorkerToken), true);
    const workerClaimDir = join(h.root, "r22-worker-claim");
    mkdirSync(workerClaimDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(workerClaimDir, "owner"), "999999998", { mode: 0o600 });
    const wOwnerSt = statSync(join(workerClaimDir, "owner"), { bigint: true });
    const wClaim = join(workerClaimDir, `.owner-claim-${wOwnerSt.dev}-${wOwnerSt.ino}`);
    writeFileSync(wClaim, "", { mode: 0o600 });
    writeFileSync(`${wClaim}.wx-${process.pid}-${deadWorkerToken}-55667788`, "", { mode: 0o600 });
    // Before recoverTimedOutShadowWorker: treated as live worker -> fails closed.
    claimSharedSessionOwner(workerClaimDir, {}, h.root);
    assert.equal(readFileSync(join(workerClaimDir, "owner"), "utf8"), "999999998", "active worker partial claim must fail closed");
    // After recoverTimedOutShadowWorker: unregistered worker token -> chains cleanly and installs host PID!
    recoverTimedOutShadowWorker(h.root, deadWorkerToken);
    claimSharedSessionOwner(workerClaimDir, {}, h.root);
    assert.equal(readFileSync(join(workerClaimDir, "owner"), "utf8"), String(process.pid), "terminated worker partial claim must chain cleanly after retirement");

    // 8. Symlink at pre-metadata raw path must be rejected before opening (never reading symlink target).
    const outsideTarget = join(h.root, "outside-secret.txt");
    writeFileSync(outsideTarget, "SECRET_OUTSIDE_CONTENT", { mode: 0o600 });
    const id8 = "r22-symlink-raw";
    const symRaw = join(dir, rawName(id8));
    fs.symlinkSync(outsideTarget, symRaw);
    const symRes = captureOwnedToolResult({ dir, root: h.root, toolCallId: id8, text: "SECRET_OUTSIDE_CONTENT" });
    assert.equal(symRes.ok, false, "symlink at pre-metadata raw path must never be adopted");
    assert.equal(existsSync(`${symRaw}.meta.json`), false);
    unlinkSync(symRaw);
    unlinkSync(outsideTarget);
  } finally {
    if (existsSync(lockFile)) unlinkSync(lockFile);
  }

  // 4a. Cold captureOne with contradicting marker-bearing event MUST reject as duplicate-tool-call-id!
  // 4b. Forged surfaceOp:"replace" replacing an unrelated event (not matching original) MUST reject!
  // 4c. Verified empty "" original MUST still reject contradicting marker-bearing duplicate in visibleSurfaceMismatch/rawVerifiedSet!
  const h4 = runtime(t);
  const f4 = h4.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng4 } = h4.engine({}, "local");
  h4.capture(eng4, f4);
  // Cold cache (evict rawSeen) + contradicting marker-bearing event:
  eng4.dropSessionState(f4.session.id);
  const coldMarkerEv = {
    seq: 9998,
    type: "tool/result",
    data: { turn: 2, message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: `COLD_WRONG_HEAD\n\n${PRUNE_MARKER}\n\nCOLD_WRONG_TAIL` }] }) },
  };
  const coldRes = eng4.captureOne(f4.session, coldMarkerEv);
  assert.equal(coldRes.ok, false, "cold captureOne must reject contradicting marker-bearing duplicate");
  assert.equal(coldRes.reason, "duplicate-tool-call-id");

  // 4b: Forged replace event replacing a SECOND "long" occurrence (with conflicting body),
  //     even AFTER the first "long" has been replaced off the surface so only 1 occurrence is visible,
  //     MUST be rejected because provenance walks to the conflicting second occurrence!
  const h4b = runtime(t);
  const f4b = h4b.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 30000 } }));
  route(f4b);
  turnEnd(f4b, 1);
  const { engine: eng4b } = h4b.engine({}, "local");
  h4b.capture(eng4b, f4b);
  // Evict original "long" from active surface via a legitimate checkpoint/replacement of its span,
  // then append a second "long" occurrence and replace THAT second occurrence with forged pruned text:
  const origLongSeq = f4b.longRound[1];
  const origLongData = f4b.session.eventAt(origLongSeq).data;
  const secondLongSeq = f4b.add("tool/result", {
    ...origLongData,
    message: { ...origLongData.message, content: [{ type: "text", text: "CONFLICTING_SECOND_OCCURRENCE_BODY" }] },
  }, 500);
  // Replace original long off surface with a neutral user summary, leaving ONLY the forged replaced second occurrence visible:
  f4b.add("user/message", createUserMessage({ content: [{ type: "text", text: "earlier span replaced" }], source: { kind: "user" } }), 20, {
    surfaceOp: { op: "replace", startSeq: origLongSeq, endSeq: origLongSeq },
  });
  f4b.add("tool/result", {
    ...origLongData,
    message: { ...origLongData.message, content: [{ type: "text", text: `FORGED_HEAD\n\n${PRUNE_MARKER}\n\nFORGED_TAIL` }] },
  }, 500, { surfaceOp: { op: "replace", startSeq: secondLongSeq, endSeq: secondLongSeq } });
  eng4b.recoverVisibleRaw(f4b.session);
  assert.equal(eng4b.rawSeen.get(eng4b.rawKey(f4b.session, "long"))?.reason, "duplicate-tool-call-id", "forged replace of a second logical occurrence must not inherit first raw");

  // 4c: Verified empty "" original MUST reject contradicting marker-bearing visible text (both head/tail and bare marker)!
  const h4c = runtime(t);
  const f4c = h4c.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000, text: "" } }));
  const { engine: eng4c } = h4c.engine({}, "local");
  h4c.capture(eng4c, f4c);
  assert.equal(eng4c.rawSeen.get(eng4c.rawKey(f4c.session, "long"))?.bytes, 0);
  f4c.round("long", { turn: 1, tokens: 100, text: PRUNE_MARKER });
  eng4c.recoverVisibleRaw(f4c.session);
  assert.equal(eng4c.rawSeen.get(eng4c.rawKey(f4c.session, "long"))?.reason, "duplicate-tool-call-id", "empty '' original must reject bare PRUNE_MARKER duplicate");
  assert.equal(eng4c.rawVerifiedSet(f4c.session).has("long"), false);

  // 5. Shadow root switch A -> B during await this.summarize() MUST cancel ordinary cut so checkpoint cannot cite A's basenames under B!
  const h5 = runtime(t);
  const f5 = h5.use(fixture({ totalTokens: 55000, long: { name: "shell", tokens: 30000 } }));
  route(f5);
  turnEnd(f5, 1);
  const { engine: eng5 } = h5.engine({}, "local");
  h5.capture(eng5, f5);
  const rootB5 = `${h5.root}-r22-b`;
  mkdirSync(join(rootB5, f5.session.id), { recursive: true, mode: 0o700 });
  const savedShadow5 = process.env.SPINE_SHADOW_DIR;
  const origSum5 = eng5.summarize.bind(eng5);
  let switched5 = false;
  eng5.summarize = async (req, agent, signal) => {
    const res = await origSum5(req, agent, signal);
    if (!switched5) {
      switched5 = true;
      process.env.SPINE_SHADOW_DIR = rootB5;
    }
    return res;
  };
  try {
    await eng5.finishTurn(f5.agent(), f5.session.snapshotEvents(), { skipCapture: true });
    assert.equal(switched5, true);
    assert.equal(f5.summaries().length, 0, "switching shadow root A -> B during summarize must cancel cut");
  } finally {
    if (savedShadow5 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow5;
    fs.rmSync(rootB5, { recursive: true, force: true });
  }

  // 6. Synthetic missing-dir in recoverVisibleRaw stays retryable even if raw+meta appear concurrently,
  //    AND directory replaced mid-read during readRawToolResult is refused instead of trusted!
  const h6 = runtime(t);
  const f6 = h6.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6 } = h6.engine({}, "local");
  const sDir6 = join(h6.root, f6.session.id);
  const origExists6 = fs.existsSync;
  let spawnedAfterMiss6 = false;
  let dirMissCalls6 = 0;
  const existsM6 = t.mock.method(fs, "existsSync", (p) => {
    const out = origExists6(p);
    // Call 1 is the initial directory check; call 2 is the per-ID syntheticMissing check for "long".
    if (String(p) === sDir6 && !out) {
      dirMissCalls6 += 1;
      if (!spawnedAfterMiss6 && dirMissCalls6 === 2) {
        spawnedAfterMiss6 = true;
        mkdirSync(sDir6, { recursive: true, mode: 0o700 });
        const longEv6 = f6.session.eventAt(f6.longRound[1]);
        captureOwnedToolResult({ dir: sDir6, root: h6.root, toolCallId: "long", text: longEv6.data.message.content[0].text });
        return false;
      }
    }
    return out;
  });
  syncBuiltinESMExports();
  try {
    eng6.recoverVisibleRaw(f6.session);
  } finally {
    existsM6.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(spawnedAfterMiss6, true);
  assert.equal(eng6.rawSeen.get(eng6.rawKey(f6.session, "long"))?.retryable, true, "synthetic missing-dir must stay retryable even if raw+meta appear concurrently");

  // 6b. Directory replaced mid-read during readRawToolResult MUST be refused (never establishing trusted identity)!
  const h6b = runtime(t);
  const f6b = h6b.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6b } = h6b.engine({}, "local");
  const sDir6b = join(h6b.root, f6b.session.id);
  const altDir6b = `${sDir6b}-swapped-unverified`;
  mkdirSync(sDir6b, { recursive: true, mode: 0o700 });
  mkdirSync(altDir6b, { recursive: true, mode: 0o700 });
  const longText6b = f6b.session.eventAt(f6b.longRound[1]).data.message.content[0].text;
  captureOwnedToolResult({ dir: sDir6b, root: h6b.root, toolCallId: "long", text: longText6b });
  captureOwnedToolResult({ dir: altDir6b, root: h6b.root, toolCallId: "long", text: longText6b });
  const restoreSwap6b = swapDuringRead(t, () => {
    fs.renameSync(sDir6b, `${sDir6b}-old-a`);
    fs.renameSync(altDir6b, sDir6b);
  });
  try {
    eng6b.recoverVisibleRaw(f6b.session);
  } finally {
    restoreSwap6b();
    fs.rmSync(`${sDir6b}-old-a`, { recursive: true, force: true });
    fs.rmSync(altDir6b, { recursive: true, force: true });
  }
  const rec6b = eng6b.rawSeen.get(eng6b.rawKey(f6b.session, "long"));
  assert.equal(rec6b?.ok, false, `directory swapped mid-read must be refused; rec6b=${JSON.stringify(rec6b)}`);
  assert.equal(rec6b?.retryable, true, `directory swapped mid-read must stay retryable; rec6b=${JSON.stringify(rec6b)}`);
  assert.equal(Boolean(eng6b.trustedRawIdentities?.has(eng6b.rawKey(f6b.session, "long"))), false, "swapped directory must never populate trustedRawIdentities");
  assert.equal(eng6b.permanentRawRefusalFor(f6b.session, "long"), null, "swapped directory must not poison permanentRawRefusals");
});

test("Round 23 invariants: owned root refuses contradicting dead/orphan raw, known-wrong predecessor & empty-original replace rejected, verifiedRaw EIO fails closed in rawVerifiedSet, reopened session misses WeakMap surface cache & refused batch honors limit, failed recoverer releases claim, A->B->A dir swap & existing-dir concurrent miss stay safe, worker registry handles >1024 retirements & saturation, root-switch cleanup locks root A", async (t) => {
  // 1. Owned root guard (no foreign lock) MUST enforce strict-prefix check and NEVER discard contradicting pre-meta raw!
  const h1 = runtime(t);
  const dir1 = join(h1.root, "r23-owned");
  mkdirSync(dir1, { recursive: true, mode: 0o700 });
  const id1 = "r23-owned-contradict";
  const raw1 = join(dir1, rawName(id1));
  writeFileSync(raw1, "OWNED_DIFFERENT_ORIGINAL_BYTES", { mode: 0o600 });
  writeFileSync(`${raw1}.wx-999999997-${"1".repeat(48)}-aaaa1111`, "", { mode: 0o600 });
  const ownedRes1 = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1, text: "UNRELATED_OWNED_REPLAY_BODY" });
  assert.equal(ownedRes1.ok, false);
  assert.equal(ownedRes1.reason, "duplicate-tool-call-id");
  assert.equal(ownedRes1.retryable, false);
  assert.equal(readFileSync(raw1, "utf8"), "OWNED_DIFFERENT_ORIGINAL_BYTES", "owned root guard must never delete contradicting raw bytes");
  assert.equal(existsSync(`${raw1}.meta.json`), false);

  // 2a. Known-wrong predecessor replaced with bare PRUNE_MARKER (no edges!) MUST be rejected without edge fallback!
  const h2a = runtime(t);
  const f2a = h2a.use(fixture({ totalTokens: 60000, long: { name: "shell", tokens: 30000 } }));
  route(f2a);
  turnEnd(f2a, 1);
  const { engine: eng2a } = h2a.engine({}, "local");
  h2a.capture(eng2a, f2a);
  const origSeq2a = f2a.longRound[1];
  const origData2a = f2a.session.eventAt(origSeq2a).data;
  const secondSeq2a = f2a.add("tool/result", {
    ...origData2a,
    message: { ...origData2a.message, content: [{ type: "text", text: "DIFFERENT_SECOND_PREDECESSOR_SAME_EDGES" }] },
  }, 500);
  f2a.add("user/message", createUserMessage({ content: [{ type: "text", text: "evict first" }], source: { kind: "user" } }), 20, {
    surfaceOp: { op: "replace", startSeq: origSeq2a, endSeq: origSeq2a },
  });
  f2a.add("tool/result", {
    ...origData2a,
    message: { ...origData2a.message, content: [{ type: "text", text: PRUNE_MARKER }] },
  }, 500, { surfaceOp: { op: "replace", startSeq: secondSeq2a, endSeq: secondSeq2a } });
  eng2a.recoverVisibleRaw(f2a.session);
  assert.equal(eng2a.rawSeen.get(eng2a.rawKey(f2a.session, "long"))?.reason, "duplicate-tool-call-id", "bare PRUNE_MARKER replacing known-wrong predecessor must be rejected");
  assert.equal(eng2a.rawVerifiedSet(f2a.session).has("long"), false);

  // 2b. Direct surfaceOp:"replace" targeting verified empty "" original MUST be rejected (cannot prune empty original)!
  const h2b = runtime(t);
  const f2b = h2b.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000, text: "" } }));
  const { engine: eng2b } = h2b.engine({}, "local");
  h2b.capture(eng2b, f2b);
  const emptySeq2b = f2b.longRound[1];
  const emptyData2b = f2b.session.eventAt(emptySeq2b).data;
  f2b.add("tool/result", {
    ...emptyData2b,
    message: { ...emptyData2b.message, content: [{ type: "text", text: PRUNE_MARKER }] },
  }, 100, { surfaceOp: { op: "replace", startSeq: emptySeq2b, endSeq: emptySeq2b } });
  eng2b.recoverVisibleRaw(f2b.session);
  assert.equal(eng2b.rawSeen.get(eng2b.rawKey(f2b.session, "long"))?.reason, "duplicate-tool-call-id", "replace targeting verified empty '' original must be rejected");
  assert.equal(eng2b.rawVerifiedSet(f2b.session).has("long"), false);

  // 3b. Transient EIO during verifiedRaw inside rawVerifiedSet MUST fail closed (NOT authorize prune) without permanent refusal!
  const h3 = runtime(t);
  const f3 = h3.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng3 } = h3.engine({}, "local");
  h3.capture(eng3, f3);
  const origSeq3 = f3.longRound[1];
  const origData3 = f3.session.eventAt(origSeq3).data;
  // Append non-replace marker-bearing event so inspectVisibleSurface invokes verifiedRaw:
  f3.add("tool/result", {
    ...origData3,
    message: { ...origData3.message, content: [{ type: "text", text: PRUNE_MARKER }] },
  }, 100);
  const origOpen3 = fs.openSync;
  const origRead3 = fs.readFileSync;
  let injectedEio3 = false;
  const openM3 = t.mock.method(fs, "openSync", (p, ...rest) => {
    if (!injectedEio3 && String(p).endsWith(rawName("long")) && String(new Error().stack || "").includes("readExistingSafe")) {
      injectedEio3 = true;
      throw Object.assign(new Error("transient EIO"), { code: "EIO" });
    }
    return origOpen3(p, ...rest);
  });
  syncBuiltinESMExports();
  let verified3;
  try {
    verified3 = eng3.rawVerifiedSet(f3.session);
  } finally {
    openM3.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injectedEio3, true);
  assert.equal(verified3.has("long"), false, "failed raw read must fail closed and never authorize prune");
  assert.equal(eng3.permanentRawRefusalFor(f3.session, "long"), null, "transient EIO must not record permanent duplicate refusal");
  // Also prove inspectVisibleSurface without preReadText fails closed ("unverified") on verifiedRaw EIO:
  const readM3b = t.mock.method(fs, "readFileSync", (p, ...rest) => {
    if (String(new Error().stack || "").includes("verifiedRaw")) {
      throw Object.assign(new Error("transient EIO"), { code: "EIO" });
    }
    return origRead3(p, ...rest);
  });
  syncBuiltinESMExports();
  let surfaceState3b;
  try {
    const cached3 = eng3.rawSeen.get(eng3.rawKey(f3.session, "long"));
    surfaceState3b = eng3.inspectVisibleSurface("long", cached3, eng3.surfaceTextsById(f3.session), f3.session);
  } finally {
    readM3b.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(surfaceState3b, "unverified", "inspectVisibleSurface must return unverified on verifiedRaw EIO");

  // 4a. Reopened session with SAME id, seq, surface.nodes.length, and last node MUST NOT hit old WeakMap surface cache!
  const h4 = runtime(t);
  const f4a = h4.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000, text: "SESSION_A_BODY_ORIGINAL_TEXT" } }));
  const { engine: eng4 } = h4.engine({}, "local");
  h4.capture(eng4, f4a);
  assert.equal(eng4.rawVerifiedSet(f4a.session).has("long"), true);
  // Construct a distinct session object with IDENTICAL id, seq, nodes.length, and last node, but DIFFERENT body text:
  const reopenedSession = {
    id: f4a.session.id,
    seq: f4a.session.seq,
    surface: { nodes: [...f4a.session.surface.nodes] },
    eventAt(seq) {
      const ev = f4a.session.eventAt(seq);
      if (seq === f4a.longRound[1]) {
        return {
          ...ev,
          data: {
            ...ev.data,
            message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: "SESSION_B_MODIFIED_BODY_TEXT" }] }),
          },
        };
      }
      return ev;
    },
  };
  assert.equal(eng4.rawVerifiedSet(reopenedSession).has("long"), false, "reopened session instance must miss old WeakMap surface cache and detect mismatch");

  // 4b. recoverVisibleRawBatch(limit=1) counts permanent-refusal entries against budget!
  const h4b = runtime(t);
  const f4b = h4b.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng4b } = h4b.engine({}, "local");
  const ids4b = [...new Set(eng4b.surfaceToolIds(f4b.session))];
  assert.ok(ids4b.length >= 2);
  for (const id of ids4b) {
    const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
    eng4b.notePermanentRawRefusal(f4b.session, id, refused);
    eng4b.rawSeen.set(eng4b.rawKey(f4b.session, id), refused);
  }
  const batch4b = eng4b.recoverVisibleRawBatch(f4b.session, {}, 0, 1, ids4b);
  assert.equal(batch4b.nextIndex, 1, "limit=1 must advance at most 1 ID even across permanent refusals");
  assert.equal(batch4b.done, false);

  // 5. Failed recoverer releases .owner-claim-raw-<basename> in finally so another process is not blocked for process lifetime!
  const h5 = runtime(t);
  const dir5 = join(h5.root, "r23-claim-release");
  mkdirSync(dir5, { recursive: true, mode: 0o700 });
  const lock5 = join(h5.root, ".spine-rotation.lock");
  writeFileSync(lock5, JSON.stringify({ v: 1, pid: 999999999, id: "f".repeat(48) }) + "\n", { mode: 0o600 });
  try {
    const id5 = "r23-fail-release-claim";
    const body5 = "FULL_RECOVERABLE_BODY_5\n".repeat(6);
    const raw5 = join(dir5, rawName(id5));
    const claim5 = join(dir5, `.owner-claim-raw-${rawName(id5)}`);
    writeFileSync(raw5, "FULL_RECOVERABLE_BODY_5\n", { mode: 0o600 });
    writeFileSync(makeWxiMarker(raw5, body5, 999999997, "2".repeat(48), "bbbb2222"), "", { mode: 0o600 });
    const origRename5 = fs.renameSync;
    let failedMetaRename5 = false;
    const renameM5 = t.mock.method(fs, "renameSync", (src, dst) => {
      if (!failedMetaRename5 && String(dst).endsWith(`${rawName(id5)}.meta.json`)) {
        failedMetaRename5 = true;
        throw Object.assign(new Error("transient meta EIO"), { code: "EIO" });
      }
      return origRename5(src, dst);
    });
    syncBuiltinESMExports();
    let firstAttempt5;
    try {
      firstAttempt5 = captureOwnedToolResult({ dir: dir5, root: h5.root, toolCallId: id5, text: body5 });
    } finally {
      renameM5.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(failedMetaRename5, true);
    assert.equal(firstAttempt5.ok, false);
    assert.equal(existsSync(claim5), false, "failed recoverer must release filename recovery claim in finally");
    // Retry succeeds cleanly (would also succeed from a second process since claim is gone):
    const retry5 = captureOwnedToolResult({ dir: dir5, root: h5.root, toolCallId: id5, text: body5 });
    assert.equal(retry5.ok, true);
  } finally {
    if (existsSync(lock5)) unlinkSync(lock5);
  }

  // 6a. Temporary A -> B -> A directory swap during readRawToolResult is caught and refused!
  const h6a = runtime(t);
  const f6a = h6a.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6a } = h6a.engine({}, "local");
  const sDir6a = join(h6a.root, f6a.session.id);
  const altDir6a = `${sDir6a}-intervening-b`;
  mkdirSync(sDir6a, { recursive: true, mode: 0o700 });
  mkdirSync(altDir6a, { recursive: true, mode: 0o700 });
  const longText6a = f6a.session.eventAt(f6a.longRound[1]).data.message.content[0].text;
  captureOwnedToolResult({ dir: sDir6a, root: h6a.root, toolCallId: "long", text: longText6a });
  captureOwnedToolResult({ dir: altDir6a, root: h6a.root, toolCallId: "long", text: longText6a });
  const restoreSwap6a = swapDuringRead(t, () => {
    fs.renameSync(sDir6a, `${sDir6a}-aside-a`);
    fs.renameSync(altDir6a, sDir6a);
    fs.renameSync(sDir6a, altDir6a);
    fs.renameSync(`${sDir6a}-aside-a`, sDir6a);
  });
  try {
    eng6a.recoverVisibleRaw(f6a.session);
  } finally {
    restoreSwap6a();
    fs.rmSync(altDir6a, { recursive: true, force: true });
    fs.rmSync(`${sDir6a}-aside-a`, { recursive: true, force: true });
  }
  if (process.platform !== "linux") {
    const rec6a = eng6a.rawSeen.get(eng6a.rawKey(f6a.session, "long"));
    assert.equal(rec6a?.ok, false, "A->B->A temporary directory swap during read must be refused");
    assert.equal(rec6a?.retryable, true);
    assert.equal(Boolean(eng6a.trustedRawIdentities?.has(eng6a.rawKey(f6a.session, "long"))), false);
  }

  // 6b. Existing directory: raw miss followed by concurrent valid pair publication before recoveryRetryable stays retryable!
  const h6b = runtime(t);
  const f6b = h6b.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6b } = h6b.engine({}, "local");
  const sDir6b = join(h6b.root, f6b.session.id);
  mkdirSync(sDir6b, { recursive: true, mode: 0o700 });
  const longText6b = f6b.session.eventAt(f6b.longRound[1]).data.message.content[0].text;
  const lookup6b = process.platform === "win32" ? "lstatSync" : "openSync";
  const origLookup6b = fs[lookup6b];
  let publishedAfterMiss6b = false;
  const lookupM6b = t.mock.method(fs, lookup6b, (p, ...rest) => {
    try {
      return origLookup6b(p, ...rest);
    } catch (err) {
      if (!publishedAfterMiss6b && err?.code === "ENOENT" && String(p).endsWith(rawName("long"))) {
        publishedAfterMiss6b = true;
        // Concurrent writer lands BOTH raw and meta right after the first lookup saw ENOENT!
        captureOwnedToolResult({ dir: sDir6b, root: h6b.root, toolCallId: "long", text: longText6b });
      }
      throw err;
    }
  });
  syncBuiltinESMExports();
  try {
    eng6b.recoverVisibleRaw(f6b.session);
  } finally {
    lookupM6b.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(publishedAfterMiss6b, true);
  const rec6b = eng6b.rawSeen.get(eng6b.rawKey(f6b.session, "long"));
  assert.equal(rec6b?.ok, false);
  assert.equal(rec6b?.retryable, true, "concurrent valid pair publication during existing-dir raw miss must stay retryable");
  assert.equal(eng6b.permanentRawRefusalFor(f6b.session, "long"), null);

  // 6c. Existing directory: pair lands AFTER readRawToolResult returns missing-file (right before recoveryRetryable probes meta) -> stays retryable missing-file!
  const h6c = runtime(t);
  const f6c = h6c.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6c } = h6c.engine({}, "local");
  const sDir6c = join(h6c.root, f6c.session.id);
  mkdirSync(sDir6c, { recursive: true, mode: 0o700 });
  const longText6c = f6c.session.eventAt(f6c.longRound[1]).data.message.content[0].text;
  const origExists6c = fs.existsSync;
  let publishedBeforeRetryable6c = false;
  const existsM6c = t.mock.method(fs, "existsSync", (p) => {
    if (!publishedBeforeRetryable6c && String(p).endsWith(`${rawName("long")}.meta.json`)) {
      publishedBeforeRetryable6c = true;
      captureOwnedToolResult({ dir: sDir6c, root: h6c.root, toolCallId: "long", text: longText6c });
    }
    return origExists6c(p);
  });
  syncBuiltinESMExports();
  try {
    eng6c.recoverVisibleRaw(f6c.session);
  } finally {
    existsM6c.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(publishedBeforeRetryable6c, true);
  const rec6c = eng6c.rawSeen.get(eng6c.rawKey(f6c.session, "long"));
  assert.equal(rec6c?.reason, "missing-file");
  assert.equal(rec6c?.retryable, true, "concurrent valid pair publication before recoveryRetryable meta check must stay retryable");
  assert.equal(eng6c.permanentRawRefusalFor(f6c.session, "long"), null);

  // 7. Worker active registry: >1100 retirements never forget worker #1 (no ring wraparound) AND saturation returns false!
  const h7 = runtime(t);
  const dir7 = join(h7.root, "r23-workers");
  mkdirSync(dir7, { recursive: true, mode: 0o700 });
  const firstTok = "0".repeat(40) + "00000001";
  assert.equal(registerActiveShadowWorkerOwner(firstTok), true);
  recoverTimedOutShadowWorker(h7.root, firstTok);
  for (let i = 2; i <= 1100; i += 1) {
    const tok = i.toString(16).padStart(48, "0");
    assert.equal(registerActiveShadowWorkerOwner(tok), true);
    recoverTimedOutShadowWorker(h7.root, tok);
  }
  writeFileSync(join(dir7, "owner"), "999999998", { mode: 0o600 });
  const oSt7 = statSync(join(dir7, "owner"), { bigint: true });
  const c7 = join(dir7, `.owner-claim-${oSt7.dev}-${oSt7.ino}`);
  writeFileSync(c7, "", { mode: 0o600 });
  writeFileSync(`${c7}.wx-${process.pid}-${firstTok}-12345678`, "", { mode: 0o600 });
  claimSharedSessionOwner(dir7, {}, h7.root);
  assert.equal(readFileSync(join(dir7, "owner"), "utf8"), String(process.pid), "worker #1 must remain dead even after 1100 subsequent retirements");
  // Saturate all 256 active slots and confirm 257th returns false cleanly:
  const activeBatch = [];
  try {
    for (let i = 0; i < 256; i += 1) {
      const tok = `f${i.toString(16).padStart(47, "0")}`;
      if (registerActiveShadowWorkerOwner(tok)) activeBatch.push(tok);
    }
    assert.equal(registerActiveShadowWorkerOwner("e".repeat(48)), false, "saturated active worker registry must return false instead of silently starting untracked worker");
  } finally {
    for (const tok of activeBatch) unregisterActiveShadowWorkerOwner(tok);
  }

  // 8. Root-switch cancellation on uncontended root A locks original root A (NOT A/session)!
  const h8 = runtime(t);
  const f8 = h8.use(fixture({ totalTokens: 55000, long: { name: "shell", tokens: 30000 } }));
  route(f8);
  turnEnd(f8, 1);
  const { engine: eng8 } = h8.engine({}, "local");
  h8.capture(eng8, f8);
  const sDir8 = join(h8.root, f8.session.id);
  // Remove owner from session dir so uncontended root A has neither owner nor .spine-rotation.shared!
  if (existsSync(join(sDir8, "owner"))) unlinkSync(join(sDir8, "owner"));
  const rootB8 = `${h8.root}-r23-b`;
  mkdirSync(join(rootB8, f8.session.id), { recursive: true, mode: 0o700 });
  const savedShadow8 = process.env.SPINE_SHADOW_DIR;
  const origSum8 = eng8.summarize.bind(eng8);
  let lockedSessionDir8 = false;
  let lockedRootA8 = false;
  const origOpen8 = fs.openSync;
  const realRootA8 = fs.realpathSync.native(h8.root);
  const realSDir8 = fs.realpathSync.native(sDir8);
  const openM8 = t.mock.method(fs, "openSync", (p, ...rest) => {
    const s = String(p);
    if (s.endsWith(".spine-rotation.lock")) {
      if (s.startsWith(realSDir8) || s.startsWith(sDir8)) lockedSessionDir8 = true;
      else if (s.startsWith(realRootA8) || s.startsWith(h8.root)) lockedRootA8 = true;
    }
    return origOpen8(p, ...rest);
  });
  syncBuiltinESMExports();
  let switched8 = false;
  eng8.summarize = async (req, agent, signal) => {
    const res = await origSum8(req, agent, signal);
    if (!switched8) {
      switched8 = true;
      process.env.SPINE_SHADOW_DIR = rootB8;
    }
    return res;
  };
  try {
    await eng8.finishTurn(f8.agent(), f8.session.snapshotEvents(), { skipCapture: true });
    assert.equal(switched8, true);
    assert.equal(f8.summaries().length, 0);
    assert.equal(lockedRootA8, true, "root-switch cleanup must lock original root A");
    assert.equal(lockedSessionDir8, false, "root-switch cleanup must never lock session dir A/session");
  } finally {
    openM8.mock.restore();
    syncBuiltinESMExports();
    if (savedShadow8 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow8;
    fs.rmSync(rootB8, { recursive: true, force: true });
  }
});

for (const batch of [false, true]) {
  test(`issue 80: retry a transient recovery read without trusting stale bytes (batch=${batch})`, (t) => {
    const h = runtime(t);
    const f = h.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine } = h.engine({}, "local");
    const dir = join(h.root, f.session.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const text = f.session.eventAt(f.longRound[1]).data.message.content[0].text;
    const saved = captureOwnedToolResult({ dir, root: h.root, toolCallId: "long", text });
    assert.equal(saved.ok, true);
    const key = engine.rawKey(f.session, "long");
    const recover = () => batch
      ? engine.recoverVisibleRawBatch(f.session, {}, 0, 1, ["long"])
      : engine.recoverVisibleRaw(f.session);
    const transient = { ok: false, reason: "unwritable", toolCallId: "long", retryable: true, aclVerified: false };
    engine.rawSeen.set(key, transient);
    recover();
    assert.equal(engine.rawSeen.get(key).ok, false, "capture failures still require capture to retry");
    engine.rawSeen.set(key, { ...transient, recovered: true });
    const result = recover();
    if (batch) assert.equal(result.progressed, true);
    assert.equal(engine.rawSeen.get(key).ok, true);
    assert.equal(engine.rawSeen.get(key).sha256, saved.sha256);
    assert.equal(engine.rawSeen.get(key).aclVerified, false);
    engine.rawSeen.set(key, { ...transient, recovered: true });
    writeFileSync(saved.path, "changed");
    recover();
    assert.equal(engine.rawSeen.get(key).ok, false, "retry must recheck bytes and metadata");
  });
}

test("Round 24 invariants: owned guard refuses extending unmarked original (incl empty), depth-9 valid replacement succeeds, transient unverified recovers & rewinds cursor & throws post-summarize, claim rollback & unlink-fail retry clean up, ancestor A->B->A swap refused, 2-link hardlink stays retryable, second host module owner stays live, limit=1 batch does at most 1 rawSeen write", async (t) => {
  // 1. Owned guard MUST NOT extend a complete unmarked original (neither prefix nor empty "")!
  const h1 = runtime(t);
  const dir1 = join(h1.root, "r24-unmarked");
  mkdirSync(dir1, { recursive: true, mode: 0o700 });
  const id1a = "r24-unmarked-prefix";
  const raw1a = join(dir1, rawName(id1a));
  writeFileSync(raw1a, "COMPLETE_ORIGINAL", { mode: 0o600 });
  const res1a = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1a, text: "COMPLETE_ORIGINAL_EXTENDED_DIFFERENT" });
  assert.equal(res1a.ok, false);
  assert.equal(res1a.reason, "duplicate-tool-call-id");
  assert.equal(res1a.retryable, false);
  assert.equal(readFileSync(raw1a, "utf8"), "COMPLETE_ORIGINAL", "unmarked complete raw must never be extended");
  assert.equal(existsSync(`${raw1a}.meta.json`), false);

  const id1b = "r24-unmarked-empty";
  const raw1b = join(dir1, rawName(id1b));
  writeFileSync(raw1b, "", { mode: 0o600 });
  const res1b = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1b, text: "NONEMPTY_OVER_EMPTY" });
  assert.equal(res1b.ok, false);
  assert.equal(res1b.reason, "duplicate-tool-call-id");
  assert.equal(res1b.retryable, false);
  assert.equal(readFileSync(raw1b, "utf8"), "", "unmarked empty raw must never be replaced by nonempty replay");
  assert.equal(existsSync(`${raw1b}.meta.json`), false);

  // 2. Depth-9 valid single-seq replacement chain MUST succeed (never poisoned as permanent duplicate)!
  const h2 = runtime(t);
  const f2 = h2.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng2 } = h2.engine({}, "local");
  h2.capture(eng2, f2);
  let prevSeq2 = f2.longRound[1];
  const baseData2 = f2.session.eventAt(prevSeq2).data;
  for (let hop = 1; hop <= 9; hop += 1) {
    prevSeq2 = f2.add("tool/result", {
      ...baseData2,
      message: { ...baseData2.message, content: [{ type: "text", text: `hop${hop}\n${PRUNE_MARKER}\ntail${hop}` }] },
    }, 200, { surfaceOp: { op: "replace", startSeq: prevSeq2, endSeq: prevSeq2 } });
  }
  const repRes2 = eng2.cachedCaptureFor(f2.session, f2.session.eventAt(prevSeq2));
  assert.equal(repRes2?.ok, true, "valid 9-hop replacement chain must match original instead of poisoning ID");
  assert.equal(eng2.permanentRawRefusalFor(f2.session, "long"), null);
  assert.equal(eng2.rawVerifiedSet(f2.session).has("long"), true);

  // 3. Transient marker-read EIO (unverified): recovery rewinds retryable seq AND next recovery pass retries & succeeds!
  const h3 = runtime(t);
  const f3 = h3.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng3 } = h3.engine({}, "local");
  h3.capture(eng3, f3);
  const longSeq3 = f3.longRound[1];
  const longData3 = f3.session.eventAt(longSeq3).data;
  f3.add("tool/result", {
    ...longData3,
    message: { ...longData3.message, content: [{ type: "text", text: PRUNE_MARKER }] },
  }, 100);
  const origRead3 = fs.readFileSync;
  let injected3 = false;
  const readM3 = t.mock.method(fs, "readFileSync", (p, ...rest) => {
    if (!injected3 && String(new Error().stack || "").includes("verifiedRaw")) {
      injected3 = true;
      throw Object.assign(new Error("one-shot EIO"), { code: "EIO" });
    }
    return origRead3(p, ...rest);
  });
  syncBuiltinESMExports();
  try {
    eng3.recoverVisibleRaw(f3.session);
  } finally {
    readM3.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(injected3, true);
  const rec3Fail = eng3.rawSeen.get(eng3.rawKey(f3.session, "long"));
  assert.equal(rec3Fail?.ok, false);
  assert.equal(rec3Fail?.reason, "unreadable-file");
  assert.equal(rec3Fail?.retryable, true);
  assert.equal(eng3.retryableCaptureSeqs.get(f3.session.id)?.size > 0, true, "unverified branch must call noteCaptureResult to track retryable seq");
  // Next recovery pass MUST retry unreadable-file and restore ok: true!
  eng3.recoverVisibleRaw(f3.session);
  assert.equal(eng3.rawSeen.get(eng3.rawKey(f3.session, "long"))?.ok, true, "retryable unreadable-file must be retried on next recovery pass");

  // 4. Claim acquisition: (a) hardlink post-publish closeSync failure rolls back claim; (b) release-time unlink failure is retried on next same-owner call!
  const h4 = runtime(t);
  const dir4 = join(h4.root, "r24-claim-cleanup");
  mkdirSync(dir4, { recursive: true, mode: 0o700 });
  const lock4 = join(h4.root, ".spine-rotation.lock");
  writeFileSync(lock4, JSON.stringify({ v: 1, pid: 999999999, id: "f".repeat(48) }) + "\n", { mode: 0o600 });
  try {
    const id4a = "r24-claim-rollback";
    const body4a = "PARTIAL_FULL_BODY";
    const raw4a = join(dir4, rawName(id4a));
    const claim4a = join(dir4, `.owner-claim-raw-${rawName(id4a)}`);
    writeFileSync(raw4a, "PARTIAL_", { mode: 0o600 });
    writeFileSync(makeWxiMarker(raw4a, body4a, 999999997, "3".repeat(48), "11112222"), "", { mode: 0o600 });
    const origClose4 = fs.closeSync;
    let failedClose4 = false;
    const closeM4 = t.mock.method(fs, "closeSync", (fd) => {
      if (!failedClose4 && existsSync(claim4a) && String(new Error().stack || "").includes("acquireExclusiveClaimChain")) {
        failedClose4 = true;
        origClose4(fd);
        throw Object.assign(new Error("post-publish close EIO"), { code: "EIO" });
      }
      return origClose4(fd);
    });
    syncBuiltinESMExports();
    try {
      captureOwnedToolResult({ dir: dir4, root: h4.root, toolCallId: id4a, text: "PARTIAL_FULL_BODY" });
    } finally {
      closeM4.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(failedClose4, true);
    assert.equal(existsSync(claim4a), false, "post-publish failure during releasable claim acquisition must roll back live claim");

    // (4b) Release-time unlink failure tombstones claim ("released\n") -> next retry by same owner cleans it up!
    const id4b = "r24-claim-unlink-fail";
    const body4b = "PARTIAL_FULL_BODY_4B";
    const raw4b = join(dir4, rawName(id4b));
    const claim4b = join(dir4, `.owner-claim-raw-${rawName(id4b)}`);
    writeFileSync(raw4b, "PARTIAL_", { mode: 0o600 });
    writeFileSync(makeWxiMarker(raw4b, body4b, 999999997, "4".repeat(48), "33334444"), "", { mode: 0o600 });
    const origRename4b = fs.renameSync;
    const origUnlink4b = fs.unlinkSync;
    let failedMeta4b = false;
    let failedRelease4b = false;
    const renameM4b = t.mock.method(fs, "renameSync", (src, dst) => {
      if (!failedMeta4b && String(dst).endsWith(`${rawName(id4b)}.meta.json`)) {
        failedMeta4b = true;
        throw Object.assign(new Error("meta EIO"), { code: "EIO" });
      }
      return origRename4b(src, dst);
    });
    const unlinkM4b = t.mock.method(fs, "unlinkSync", (p) => {
      if (!failedRelease4b && String(p).endsWith(`.owner-claim-raw-${rawName(id4b)}`)) {
        failedRelease4b = true;
        throw Object.assign(new Error("release unlink EIO"), { code: "EIO" });
      }
      return origUnlink4b(p);
    });
    syncBuiltinESMExports();
    try {
      captureOwnedToolResult({ dir: dir4, root: h4.root, toolCallId: id4b, text: "PARTIAL_FULL_BODY_4B" });
    } finally {
      renameM4b.mock.restore();
      unlinkM4b.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(failedMeta4b, true);
    assert.equal(failedRelease4b, true);
    assert.equal(existsSync(claim4b), true, "simulated release unlink EIO left claim on disk");
    assert.equal(readFileSync(claim4b, "utf8"), "released\n", "failed release unlink tombstones claim");
    const c4bSt = statSync(claim4b, { bigint: true });
    const succ4b = join(dir4, `.owner-claim-${c4bSt.dev}-${c4bSt.ino}`);
    const retry4b = captureOwnedToolResult({ dir: dir4, root: h4.root, toolCallId: id4b, text: "PARTIAL_FULL_BODY_4B" });
    assert.equal(retry4b.ok, true);
    assert.equal(existsSync(claim4b), true, "tombstoned predecessor claim stays intact so live peer successors cannot be orphaned");
    assert.equal(existsSync(succ4b), false, "subsequent same-owner call cleanly releases its successor claim");
  } finally {
    if (existsSync(lock4)) unlinkSync(lock4);
  }

  // 5. Ancestor directory A -> B -> A substitution (moving shadowRoot itself!) during recoverVisibleRaw MUST be refused!
  if (process.platform !== "linux") {
    const h5 = runtime(t);
    const f5 = h5.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine: eng5 } = h5.engine({}, "local");
    const sDir5 = join(h5.root, f5.session.id);
    const altRoot5 = `${h5.root}-alt-ancestor`;
    const altSDir5 = join(altRoot5, f5.session.id);
    mkdirSync(sDir5, { recursive: true, mode: 0o700 });
    mkdirSync(altSDir5, { recursive: true, mode: 0o700 });
    const longText5 = f5.session.eventAt(f5.longRound[1]).data.message.content[0].text;
    captureOwnedToolResult({ dir: sDir5, root: h5.root, toolCallId: "long", text: longText5 });
    captureOwnedToolResult({ dir: altSDir5, root: altRoot5, toolCallId: "long", text: longText5 });
    const restoreSwap5 = swapDuringRead(t, () => {
      fs.renameSync(h5.root, `${h5.root}-aside`);
      fs.renameSync(altRoot5, h5.root);
      fs.renameSync(h5.root, altRoot5);
      fs.renameSync(`${h5.root}-aside`, h5.root);
    });
    try {
      eng5.recoverVisibleRaw(f5.session);
    } finally {
      restoreSwap5();
      fs.rmSync(altRoot5, { recursive: true, force: true });
      fs.rmSync(`${h5.root}-aside`, { recursive: true, force: true });
    }
    const rec5 = eng5.rawSeen.get(eng5.rawKey(f5.session, "long"));
    assert.equal(rec5?.ok, false, "ancestor A->B->A substitution during recovery must be refused");
    assert.equal(rec5?.retryable, true);
    eng5.recoverVisibleRaw(f5.session);
    assert.equal(eng5.rawSeen.get(eng5.rawKey(f5.session, "long"))?.ok, true, "revalidate on a stable directory");
  }

  // 6. Normal 2-link hardlink publication during recoverVisibleRaw MUST return retryable: true (never sticky refusal)!
  const h6 = runtime(t);
  const f6 = h6.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng6 } = h6.engine({}, "local");
  const sDir6 = join(h6.root, f6.session.id);
  mkdirSync(sDir6, { recursive: true, mode: 0o700 });
  const longText6 = f6.session.eventAt(f6.longRound[1]).data.message.content[0].text;
  const cap6 = captureOwnedToolResult({ dir: sDir6, root: h6.root, toolCallId: "long", text: longText6 });
  assert.equal(cap6.ok, true);
  const tempLink6 = join(sDir6, ".hardlink-pub-tmp");
  linkSync(cap6.path, tempLink6);
  try {
    eng6.recoverVisibleRaw(f6.session);
    const mid6 = eng6.rawSeen.get(eng6.rawKey(f6.session, "long"));
    assert.equal(mid6?.ok, false);
    assert.equal(mid6?.reason, "unreadable-file");
    assert.equal(mid6?.retryable, true, "2-link hardlink publication window must stay retryable");
    assert.equal(eng6.permanentRawRefusalFor(f6.session, "long"), null);
  } finally {
    unlinkSync(tempLink6);
  }
  eng6.recoverVisibleRaw(f6.session);
  assert.equal(eng6.rawSeen.get(eng6.rawKey(f6.session, "long"))?.ok, true, "after hardlink temp unlinks, next recovery succeeds");

  // 7. Second host module instance MUST be recognized as live by the first instance (never mistaken for dead worker)!
  const h7 = runtime(t);
  const dir7 = join(h7.root, "r24-second-host");
  mkdirSync(dir7, { recursive: true, mode: 0o700 });
  const secondMod = await import(`../shadow.js?r24=${Date.now()}`);
  writeFileSync(join(dir7, "owner"), "999999998", { mode: 0o600 });
  const oSt7 = statSync(join(dir7, "owner"), { bigint: true });
  // Second module instance acquires the claim via its own rotationOwner:
  assert.equal(secondMod.winExclusiveClaimChain(dir7, `${oSt7.dev}-${oSt7.ino}`, {}, h7.root), true);
  // First module instance MUST respect the second live host module's claim (NOT chain past it!):
  claimSharedSessionOwner(dir7, {}, h7.root);
  assert.equal(readFileSync(join(dir7, "owner"), "utf8"), "999999998", "second live host module claim must never be mistaken for dead worker");

  // 8. First recovery batch with limit=1 and many permanent refusals MUST do at most 1 rawSeen.set write (no O(N) refusal prepass)!
  const h8 = runtime(t);
  const f8 = h8.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng8 } = h8.engine({}, "local");
  const ids8 = [...new Set(eng8.surfaceToolIds(f8.session))];
  assert.ok(ids8.length >= 3);
  for (const id of ids8) {
    eng8.notePermanentRawRefusal(f8.session, id, { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false });
  }
  let rawSeenWrites8 = 0;
  const rawMap8 = new Map();
  const origSet8 = rawMap8.set.bind(rawMap8);
  rawMap8.set = (k, v) => { rawSeenWrites8 += 1; return origSet8(k, v); };
  eng8.rawSeen = rawMap8;
  const batch8 = eng8.recoverVisibleRawBatch(f8.session, {}, 0, 1, ids8);
  assert.equal(batch8.nextIndex, 1);
  assert.equal(rawSeenWrites8, 1, "limit=1 first batch must write at most 1 refused entry instead of scanning all permanent refusals");
});

test("cold recovery freezes intermediate multi-hop parents and changes only the shared clock once", t => {
  const { root } = runtime(t);
  const middle = join(root, "middle"), shared = join(root, "shared");
  const shadow = join(shared, "shadow"), session = join(shadow, "session");
  mkdirSync(middle);
  mkdirSync(session, { recursive: true });
  const alias = join(root, "alias"), hop = join(middle, "hop");
  fs.symlinkSync(shared, hop, "junction");
  fs.symlinkSync(hop, alias, "junction");
  let tick = 100n;
  const clock = ancestorClock(join(alias, "shadow", "session"), () => Number(tick > 100n));
  const read = fn => clock((path, options) => Object.assign(fn(path, options), { ctimeNs: tick }));
  const stat = read(fs.statSync), lstat = read(fs.lstatSync);
  const opts = { bigint: true };
  assert.equal(lstat(middle, opts).ctimeNs, 100n);
  assert.equal(stat(alias, opts).ctimeNs, 100n);
  for (tick of [110n, 120n, 130n]) {
    assert.equal(stat(middle, opts).ctimeNs, 100n);
    assert.equal(lstat(shared, opts).ctimeNs, 101n);
    assert.equal(stat(hop, opts).ctimeNs, 101n);
    for (const path of [shadow, session, hop]) assert.equal(lstat(path, opts).ctimeNs, tick);
  }
});

test("Round 25 invariants: digest-certified .wx blocks extending complete/empty raw, surviving meta without raw fails closed, shared unmarked conflict refuses permanently, depth-1025 provenance never reverses, post-summary unverified schedules retry, release-time tombstone lets peer chain immediately, cold recovery avoids verifiedRaw reopen & tracks physical aliases, standalone worker registers live owner, limit=1 bounds cross-session & cached-retryable passes", async (t) => {
  // 1. Dead .wx-* carrying digest of complete "OK" or empty "" MUST refuse longer prefix replay as duplicate-tool-call-id!
  const h1 = runtime(t);
  const dir1 = join(h1.root, "r25-wx-digest");
  mkdirSync(dir1, { recursive: true, mode: 0o700 });
  const id1a = "r25-complete-marked";
  const raw1a = join(dir1, rawName(id1a));
  writeFileSync(raw1a, "OK", { mode: 0o600 });
  writeFileSync(`${raw1a}.wx-999999997-${"1".repeat(48)}-2-${contentHash("OK")}-a1b2c3d4`, "", { mode: 0o600 });
  const res1a = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1a, text: "OK_DIFFERENT_LONGER" });
  assert.equal(res1a.ok, false);
  assert.equal(res1a.reason, "duplicate-tool-call-id");
  assert.equal(res1a.retryable, false);
  assert.equal(readFileSync(raw1a, "utf8"), "OK", "complete marked raw must never be extended by longer replay");
  assert.equal(existsSync(`${raw1a}.meta.json`), false);

  const id1b = "r25-empty-marked";
  const raw1b = join(dir1, rawName(id1b));
  writeFileSync(raw1b, "", { mode: 0o600 });
  writeFileSync(`${raw1b}.wx-999999997-${"2".repeat(48)}-0-${contentHash("")}-b2c3d4e5`, "", { mode: 0o600 });
  const res1b = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1b, text: "NONEMPTY_OVER_MARKED_EMPTY" });
  assert.equal(res1b.ok, false);
  assert.equal(res1b.reason, "duplicate-tool-call-id");
  assert.equal(res1b.retryable, false);
  assert.equal(readFileSync(raw1b, "utf8"), "", "complete empty marked raw must never be replaced by nonempty replay");

  // Legacy digest-less dead .wx-* also refuses strictPrefix (only exactBytes allowed):
  const id1c = "r25-legacy-wx-prefix";
  const raw1c = join(dir1, rawName(id1c));
  writeFileSync(raw1c, "LEGACY_ORIG", { mode: 0o600 });
  writeFileSync(`${raw1c}.wx-999999997-${"3".repeat(48)}-c3d4e5f6`, "", { mode: 0o600 });
  const res1c = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1c, text: "LEGACY_ORIG_EXTENDED" });
  assert.equal(res1c.ok, false);
  assert.equal(res1c.reason, "duplicate-tool-call-id");
  assert.equal(res1c.retryable, false);
  assert.equal(readFileSync(raw1c, "utf8"), "LEGACY_ORIG");

  // 2. Cold capture when raw is absent while surviving .meta.json exists MUST fail closed without writing raw or overwriting meta!
  const id2 = "r25-surviving-meta";
  const orig2 = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id2, text: "ORIGINAL_FIRST_WRITE" });
  assert.equal(orig2.ok, true);
  const savedMeta2 = readFileSync(`${orig2.path}.meta.json`, "utf8");
  unlinkSync(orig2.path); // Simulate post-capture raw deletion damage while meta survives.
  const spoof2 = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id2, text: "SPOOFED_REPLACEMENT" });
  assert.equal(spoof2.ok, false);
  assert.equal(spoof2.reason, "missing-file");
  assert.equal(spoof2.retryable, false);
  assert.equal(existsSync(orig2.path), false, "surviving metadata without raw must block writing new raw");
  assert.equal(readFileSync(`${orig2.path}.meta.json`, "utf8"), savedMeta2, "surviving first-write metadata must never be overwritten");

  // 3. Shared capture with contradicting unmarked raw on hardlink-capable dir MUST return permanent duplicate-tool-call-id!
  const lock3 = join(h1.root, ".spine-rotation.lock");
  writeFileSync(lock3, JSON.stringify({ v: 1, pid: 999999999, id: "f".repeat(48) }) + "\n", { mode: 0o600 });
  try {
    const id3 = "r25-shared-unmarked-conflict";
    const raw3 = join(dir1, rawName(id3));
    writeFileSync(raw3, "HARDLINK_COMPLETE_ORIGINAL", { mode: 0o600 });
    const res3 = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id3, text: "CONFLICTING_SHARED_REPLAY" });
    assert.equal(res3.ok, false);
    assert.equal(res3.reason, "duplicate-tool-call-id", "shared capture must permanently refuse proven unmarked hardlink conflict");
    assert.equal(res3.retryable, false);
    assert.equal(readFileSync(raw3, "utf8"), "HARDLINK_COMPLETE_ORIGINAL");
  } finally {
    if (existsSync(lock3)) unlinkSync(lock3);
  }

  // 4. Depth-1025 replacement chains: matching root -> ok: true; wrong root + bare PRUNE_MARKER -> duplicate-tool-call-id!
  const h4 = runtime(t);
  const f4 = h4.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng4 } = h4.engine({}, "local");
  h4.capture(eng4, f4);
  const origRec4 = eng4.rawSeen.get(eng4.rawKey(f4.session, "long"));
  // Build lightweight synthetic 1025-hop matching and mismatching chains on a session facade:
  const makeDeepChain = (rootText, leafText) => {
    const events = new Map();
    events.set(1, { seq: 1, type: "tool/result", data: { message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: rootText }] }) } });
    for (let i = 2; i <= 1026; i += 1) {
      events.set(i, {
        seq: i,
        type: "tool/result",
        surfaceOp: { op: "replace", startSeq: i - 1, endSeq: i - 1 },
        data: { message: createToolResultMessage({ callId: "long", content: [{ type: "text", text: i === 1026 ? leafText : `hop${i}\n${PRUNE_MARKER}\ntail${i}` }] }) },
      });
    }
    return { id: f4.session.id, seq: 1026, surface: { nodes: [1026] }, eventAt: (s) => events.get(s) };
  };
  const origBody4 = readFileSync(origRec4.path, "utf8");
  const deepGood = makeDeepChain(origBody4, `hop1026\n${PRUNE_MARKER}\ntail1026`);
  assert.equal(eng4.cachedCaptureFor(deepGood, deepGood.eventAt(1026))?.ok, true, "depth-1025 matching chain must succeed without cap reversal");
  const deepBad = makeDeepChain("DIFFERENT_ROOT_BODY_1025", PRUNE_MARKER);
  assert.equal(eng4.cachedCaptureFor(deepBad, deepBad.eventAt(1026))?.reason, "duplicate-tool-call-id", "depth-1025 mismatching bare-marker chain must be rejected");

  // 5. Post-summary unverified marker-read failure throws "raw backup missing before cut" with retryable=true and schedules deferred retry!
  const h5 = runtime(t);
  const f5 = h5.use(fixture({ totalTokens: 55000, long: { name: "shell", tokens: 30000 } }));
  route(f5);
  const { engine: eng5 } = h5.engine({}, "local");
  h5.capture(eng5, f5);
  f5.round("long", { turn: 1, tokens: 100, text: PRUNE_MARKER });
  turnEnd(f5, 1);
  let retryScheduled5 = false;
  eng5.scheduleMaintenanceRetry = () => { retryScheduled5 = true; };
  const origSum5 = eng5.summarize.bind(eng5);
  let sumDone5 = false;
  eng5.summarize = async (req, agent, signal) => {
    const res = await origSum5(req, agent, signal);
    sumDone5 = true;
    return res;
  };
  const origRead5 = fs.readFileSync;
  let injectedPost5 = false;
  const readM5 = t.mock.method(fs, "readFileSync", (p, ...rest) => {
    if (sumDone5 && !injectedPost5 && String(new Error().stack || "").includes("verifiedRaw")) {
      injectedPost5 = true;
      throw Object.assign(new Error("post-summary verifiedRaw EIO"), { code: "EIO" });
    }
    return origRead5(p, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await eng5.finishTurn(f5.agent(), f5.session.snapshotEvents(), { skipCapture: true });
  } finally {
    readM5.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(sumDone5, true, "expected summarize to run before post-summary verifiedRaw check");
  assert.equal(injectedPost5, true);
  assert.equal(retryScheduled5, true, "post-summary unverified error must schedule deferred maintenance retry");
  assert.equal(f5.summaries().length, 0);

  // 6. Release-time unlink failure tombstones claim with "released\n" so a DIFFERENT live host module chains past it immediately!
  const h6 = runtime(t);
  const dir6 = join(h6.root, "r25-release-tombstone");
  mkdirSync(dir6, { recursive: true, mode: 0o700 });
  const lock6 = join(h6.root, ".spine-rotation.lock");
  writeFileSync(lock6, JSON.stringify({ v: 1, pid: 999999999, id: "f".repeat(48) }) + "\n", { mode: 0o600 });
  try {
    const id6 = "r25-peer-tombstone";
    const body6 = "PEER_RECOVERABLE_AFTER_TOMBSTONE\n".repeat(4);
    const raw6 = join(dir6, rawName(id6));
    const claim6 = join(dir6, `.owner-claim-raw-${rawName(id6)}`);
    writeFileSync(raw6, "PEER_RECOVERABLE_", { mode: 0o600 });
    writeFileSync(makeWxiMarker(raw6, body6, 999999997, "5".repeat(48), "d4e5f607"), "", { mode: 0o600 });
    const origRename6 = fs.renameSync;
    const origUnlink6 = fs.unlinkSync;
    let failMeta6 = false;
    let failUnlink6 = false;
    const renameM6 = t.mock.method(fs, "renameSync", (src, dst) => {
      if (!failMeta6 && String(dst).endsWith(`${rawName(id6)}.meta.json`)) {
        failMeta6 = true;
        throw Object.assign(new Error("meta EIO"), { code: "EIO" });
      }
      return origRename6(src, dst);
    });
    const unlinkM6 = t.mock.method(fs, "unlinkSync", (p) => {
      if (!failUnlink6 && String(p).endsWith(`.owner-claim-raw-${rawName(id6)}`)) {
        failUnlink6 = true;
        throw Object.assign(new Error("release unlink EIO"), { code: "EIO" });
      }
      return origUnlink6(p);
    });
    syncBuiltinESMExports();
    try {
      captureOwnedToolResult({ dir: dir6, root: h6.root, toolCallId: id6, text: body6 });
    } finally {
      renameM6.mock.restore();
      unlinkM6.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(failMeta6, true);
    assert.equal(failUnlink6, true);
    assert.equal(readFileSync(claim6, "utf8"), "released\n", "failed release unlink must tombstone claim with 'released\\n'");
    // Different live host module instance chains past "released\n" immediately!
    const peerShadow = await import(`../shadow.js?r25peer=${Date.now()}`);
    const peerClaim = peerShadow.acquireExclusiveClaimChain(dir6, `raw-${rawName(id6)}`, {}, h6.root, { releasable: true });
    assert.equal(peerClaim.won, true, "different live module must chain past tombstoned released claim immediately");
    peerShadow.releaseExclusiveClaim(peerClaim);
  } finally {
    if (existsSync(lock6)) unlinkSync(lock6);
  }

  // 7. Cold recovery does NOT reopen record.path in verifiedRaw, AND physical ancestor swap behind symlink alias is refused!
  const h7 = runtime(t);
  const f7 = h7.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const sDir7 = join(h7.root, f7.session.id);
  mkdirSync(sDir7, { recursive: true, mode: 0o700 });
  const longText7 = f7.session.eventAt(f7.longRound[1]).data.message.content[0].text;
  const cap7 = captureOwnedToolResult({ dir: sDir7, root: h7.root, toolCallId: "long", text: longText7 });
  assert.equal(cap7.ok, true);
  // Add non-replace PRUNE_MARKER so inspectVisibleSurface needs the original text:
  const longData7 = f7.session.eventAt(f7.longRound[1]).data;
  f7.add("tool/result", { ...longData7, message: { ...longData7.message, content: [{ type: "text", text: PRUNE_MARKER }] } }, 100);
  for (const changes of [0, 1]) {
    const { engine } = h7.engine({}, "local");
    const inspect = t.mock.method(engine, "inspectVisibleSurface");
    try {
      await withRecoveryClock(t, sDir7, "long", changes, opens => {
        engine.recoverVisibleRaw(f7.session);
        assert.equal(opens.length, process.platform === "linux" ? 1 : 1 + changes);
        for (const stack of opens) {
          assert.match(stack, /\breadExistingSafe\b[\s\S]*\breadRawToolResult\b/);
          assert.doesNotMatch(stack, /\bverifiedRaw\b/);
        }
      });
      const inspections = inspect.mock.calls.filter(call => call.arguments[0] === "long");
      assert.equal(inspections.length, 1);
      assert.equal(inspections[0].arguments[4], longText7, "cold recovery must pass freshText to surface inspection");
      assert.equal(engine.rawSeen.get(engine.rawKey(f7.session, "long"))?.ok, true);
    } finally {
      inspect.mock.restore();
    }
  }
  // Symlink passed directly to verifiedRaw must be rejected via O_NOFOLLOW without following!
  const symTarget7 = join(h7.root, "outside-verified.txt");
  writeFileSync(symTarget7, longText7, { mode: 0o600 });
  const symPath7 = join(h7.root, "sym-verified.txt");
  fs.symlinkSync(symTarget7, symPath7);
  assert.equal(verifiedRaw({ ok: true, path: symPath7, sha256: cap7.sha256, bytes: cap7.bytes, toolCallId: "long" }).ok, false, "verifiedRaw must refuse symlinks via O_NOFOLLOW");

  // 8. Standalone worker (rawPinBus without spineOwner) registers live owner so host respects its live claim & unregisters on exit!
  const h8 = runtime(t);
  const sDir8 = join(h8.root, "r25-standalone");
  mkdirSync(sDir8, { recursive: true, mode: 0o700 });
  const cut8 = join(sDir8, "cut-1-12345678.txt");
  const w8 = new Worker(new URL("../shadow-save-worker.mjs", import.meta.url), {
    workerData: {
      shadow: h8.root,
      file: cut8,
      body: "standalone worker body",
      required: true,
      protectPaths: [],
      sessionKey: "r25-standalone",
      cap: 1024 * 1024,
      access: {},
      rotationIO: {},
      rawPinBus: shadowRawPinBusBuffer(),
    },
  });
  const msg8 = await new Promise((resolve, reject) => {
    w8.once("message", resolve);
    w8.once("error", reject);
  });
  await w8.terminate();
  assert.equal(msg8.ok, true, msg8.error?.message);

  // Also prove a live standalone worker (rawPinBus without spineOwner) holding a claim is respected as live by host, then dead after exit!
  const claimDir8 = join(h8.root, "r25-standalone-claim");
  mkdirSync(claimDir8, { recursive: true, mode: 0o700 });
  writeFileSync(join(claimDir8, "owner"), "999999998", { mode: 0o600 });
  const oSt8 = statSync(join(claimDir8, "owner"), { bigint: true });
  const shadowUrl8 = new URL("../shadow.js", import.meta.url).href;
  const w8b = new Worker(`
    import { parentPort, workerData } from "node:worker_threads";
    const s = await import(${JSON.stringify(shadowUrl8)});
    const won = s.winExclusiveClaimChain(workerData.dir, workerData.key, {}, workerData.root);
    parentPort.postMessage({ won });
    await new Promise((resolve) => parentPort.once("message", resolve));
  `, {
    eval: true,
    workerData: { dir: claimDir8, root: h8.root, key: `${oSt8.dev}-${oSt8.ino}`, rawPinBus: shadowRawPinBusBuffer() },
  });
  const claimed8b = await new Promise((resolve, reject) => {
    w8b.once("message", resolve);
    w8b.once("error", reject);
  });
  assert.equal(claimed8b.won, true);
  // While standalone worker is LIVE: host must NOT chain past its claim!
  claimSharedSessionOwner(claimDir8, {}, h8.root);
  assert.equal(readFileSync(join(claimDir8, "owner"), "utf8"), "999999998", "live standalone worker claim must be respected by host");
  // Let standalone worker exit cleanly -> process.once("exit") unregisters its owner token -> host chains cleanly!
  const exit8b = new Promise((resolve) => w8b.once("exit", resolve));
  w8b.postMessage("release");
  await exit8b;
  claimSharedSessionOwner(claimDir8, {}, h8.root);
  assert.equal(readFileSync(join(claimDir8, "owner"), "utf8"), String(process.pid), "exited standalone worker claim must chain cleanly");

  // 9. limit=1 bounds BOTH cross-session trust prepass AND cached retryable missing-meta records!
  const h9 = runtime(t);
  const f9a = h9.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const f9b = h9.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng9 } = h9.engine({}, "local");
  // Trust exists ONLY in session A:
  h9.capture(eng9, f9a);
  // Session B has cached retryable missing-meta entries on all visible IDs:
  const ids9b = [...new Set(eng9.surfaceToolIds(f9b.session))];
  assert.ok(ids9b.length >= 3);
  for (const id of ids9b) {
    eng9.rawSeen.set(eng9.rawKey(f9b.session, id), { ok: false, reason: "missing-meta", toolCallId: id, retryable: true });
  }
  const batch9 = eng9.recoverVisibleRawBatch(f9b.session, {}, 0, 1, ids9b);
  assert.equal(batch9.nextIndex, 1, "limit=1 must bound cached retryable missing-meta records to 1 per batch");
  assert.equal(batch9.done, false);
});

test("Round 26 invariants: inode-bound .wxi blocks dead pre-open marker from replacing hardlink original, concurrent publication rechecks raw before missing-file, tombstoned claim preserves live peer exclusivity, multi-hop alias & realpath errors fail closed, non-blocking descriptor reads refuse symlinks & FIFOs, saved verifiedRaw never certifies deleted raw, standalone worker liveness handles terminate() & omitted bus, root change obeys limit=1 budget", async (t) => {
  // 1a. Dead pre-open .wx-* (plain OR legacy digest) CANNOT certify another writer's complete shorter hardlink raw!
  const h1 = runtime(t);
  const dir1 = join(h1.root, "r26-wxi");
  mkdirSync(dir1, { recursive: true, mode: 0o700 });
  const id1a = "r26-preopen-vs-hardlink";
  const raw1a = join(dir1, rawName(id1a));
  const longer1a = "OK_MUCH_LONGER_REPLAY";
  writeFileSync(raw1a, "OK", { mode: 0o600 });
  // Simulate dead linkless writer leaving pre-open marker (including legacy digest format) before hardlink writer published "OK":
  writeFileSync(`${raw1a}.wx-999999997-${"1".repeat(48)}-${Buffer.byteLength(longer1a)}-${contentHash(longer1a)}-11223344`, "", { mode: 0o600 });
  const res1a = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1a, text: longer1a });
  assert.equal(res1a.ok, false);
  assert.equal(res1a.reason, "duplicate-tool-call-id");
  assert.equal(res1a.retryable, false);
  assert.equal(readFileSync(raw1a, "utf8"), "OK", "dead pre-open marker must never authorize extending another writer's complete original");

  // 1b. Dead .wxi-* bound to a DIFFERENT inode also refuses strictPrefix replacement!
  const id1b = "r26-wrong-inode-wxi";
  const raw1b = join(dir1, rawName(id1b));
  const decoy1b = join(dir1, "decoy-inode.tmp");
  writeFileSync(raw1b, "OK", { mode: 0o600 });
  writeFileSync(decoy1b, "DECOY", { mode: 0o600 });
  const decoySt1b = statSync(decoy1b, { bigint: true });
  writeFileSync(
    `${raw1b}.wxi-999999997-${"2".repeat(48)}-${decoySt1b.dev.toString(16)}-${decoySt1b.ino.toString(16)}-${decoySt1b.birthtimeNs.toString(16)}-${Buffer.byteLength(longer1a)}-${contentHash(longer1a)}-22334455`,
    "",
    { mode: 0o600 },
  );
  const res1b = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1b, text: longer1a });
  assert.equal(res1b.ok, false);
  assert.equal(res1b.reason, "duplicate-tool-call-id");
  assert.equal(res1b.retryable, false);
  assert.equal(readFileSync(raw1b, "utf8"), "OK");

  // 1c. Real linkless write creates inode-bound .wxi-* AFTER open("wx") & BEFORE write(fd, body), then cleans up both .wx-* and .wxi-*!
  const id1c = "r26-real-linkless-wxi";
  const body1c = "REAL_LINKLESS_INODE_BOUND_BODY\n".repeat(10);
  const raw1c = join(dir1, rawName(id1c));
  const origLink1c = fs.linkSync;
  const origWrite1c = fs.writeFileSync;
  let sawWxiDuringWrite = false;
  const linkM1c = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes(dir1)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink1c(src, dst);
  });
  const writeM1c = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof target === "number" && existsSync(raw1c) && Buffer.isBuffer(data) && data.toString("utf8") === body1c) {
      const st = statSync(raw1c, { bigint: true });
      const expectedPrefix = `${rawName(id1c)}.wxi-${process.pid}-`;
      const expectedInodeSeg = `-${st.dev.toString(16)}-${st.ino.toString(16)}-${st.birthtimeNs.toString(16)}-${Buffer.byteLength(body1c)}-${contentHash(body1c)}-`;
      sawWxiDuringWrite = readdirSync(dir1).some((n) => n.startsWith(expectedPrefix) && n.includes(expectedInodeSeg));
    }
    return origWrite1c(target, data, ...rest);
  });
  syncBuiltinESMExports();
  let cap1c;
  try {
    cap1c = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1c, text: body1c });
  } finally {
    linkM1c.mock.restore();
    writeM1c.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(cap1c.ok, true);
  assert.equal(sawWxiDuringWrite, true, "real linkless write must publish exact inode+digest .wxi-* before writing body");
  assert.equal(readdirSync(dir1).some((n) => n.startsWith(`${rawName(id1c)}.wx`) ), false, "both .wx-* and .wxi-* must be cleaned up after metaPath lands");

  // 2. Concurrent publication between existsSync(file) and lstatSync(metaPath) under shared guard must verify & succeed (NOT permanent missing-file)!
  const h2 = runtime(t);
  const f2 = h2.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng2 } = h2.engine({}, "local");
  const sDir2 = join(h2.root, f2.session.id);
  mkdirSync(sDir2, { recursive: true, mode: 0o700 });
  const longEv2 = f2.session.eventAt(f2.longRound[1]);
  const longText2 = longEv2.data.message.content[0].text;
  const raw2 = join(sDir2, rawName("long"));
  const meta2 = `${raw2}.meta.json`;
  const lock2 = join(h2.root, ".spine-rotation.lock");
  writeFileSync(lock2, JSON.stringify({ v: 1, pid: 999999999, id: "f".repeat(48) }) + "\n", { mode: 0o600 });
  try {
    const origExists2 = fs.existsSync;
    let simulatedConcurrentPub = false;
    const existsM2 = t.mock.method(fs, "existsSync", (p) => {
      if (!simulatedConcurrentPub && String(p) === raw2 && String(new Error().stack || "").includes("captureToolResultLocked")) {
        simulatedConcurrentPub = true;
        // Peer publishes BOTH raw and meta right after existsSync(file) returns false!
        writeFileSync(raw2, longText2, { mode: 0o600 });
        writeFileSync(meta2, JSON.stringify({ toolCallId: "long", bytes: Buffer.byteLength(longText2, "utf8"), sha256: contentHash(longText2) }), { mode: 0o600 });
        return false;
      }
      return origExists2(p);
    });
    syncBuiltinESMExports();
    let res2;
    try {
      res2 = eng2.captureOne(f2.session, longEv2);
    } finally {
      existsM2.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(simulatedConcurrentPub, true);
    assert.equal(res2.ok, true, "concurrent publication between existsSync(file) and lstatSync(metaPath) must succeed instead of permanent missing-file");
    assert.equal(eng2.permanentRawRefusalFor(f2.session, "long"), null);
    assert.equal(eng2.captureOne(f2.session, longEv2).ok, true);
  } finally {
    if (existsSync(lock2)) unlinkSync(lock2);
  }

  // 3. Tombstoned released claim MUST NOT be unlinked while a live peer holds its successor!
  const h3 = runtime(t);
  const dir3 = join(h3.root, "r26-tombstone-exclusivity");
  mkdirSync(dir3, { recursive: true, mode: 0o700 });
  const key3 = "r26-overlap-key";
  const claim3 = join(dir3, `.owner-claim-${key3}`);
  const firstClaim3 = acquireExclusiveClaimChain(dir3, key3, {}, h3.root, { releasable: true });
  assert.equal(firstClaim3.won, true);
  const origUnlink3 = fs.unlinkSync;
  const unlinkM3 = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p) === claim3) throw Object.assign(new Error("release unlink EIO"), { code: "EIO" });
    return origUnlink3(p);
  });
  syncBuiltinESMExports();
  try {
    releaseExclusiveClaim(firstClaim3);
  } finally {
    unlinkM3.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(claim3, "utf8"), "released\n");
  const peerShadow3 = await import(`../shadow.js?r26peer=${Date.now()}`);
  const peerClaim3 = peerShadow3.acquireExclusiveClaimChain(dir3, key3, {}, h3.root, { releasable: true });
  assert.equal(peerClaim3.won, true, "peer must acquire successor past tombstoned claim");
  // While peer STILL HOLDS peerClaim3, original module MUST NOT unlink claim3 or win simultaneously!
  const overlapAttempt3 = acquireExclusiveClaimChain(dir3, key3, {}, h3.root, { releasable: true });
  assert.equal(overlapAttempt3.won, false, "original module must not break claim exclusivity while peer holds successor");
  assert.equal(existsSync(claim3), true, "tombstoned predecessor must stay on disk while peer holds successor");
  peerShadow3.releaseExclusiveClaim(peerClaim3);
  const afterPeer3 = acquireExclusiveClaimChain(dir3, key3, {}, h3.root, { releasable: true });
  assert.equal(afterPeer3.won, true, "after peer releases successor, original module acquires cleanly");
  releaseExclusiveClaim(afterPeer3);

  // 4. Multi-hop directory alias swap (intermediate symlink outside lexical & canonical chains) & realpath error both fail closed!
  if (process.platform !== "linux") {
    const h4 = runtime(t);
    const f4 = h4.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const realBase4 = join(h4.root, "real-base");
    const realSub4 = join(realBase4, "real-sub");
    const realLeaf4 = join(realSub4, "leaf");
    const realSess4 = join(realLeaf4, f4.session.id);
    const evilSub4 = join(h4.root, "evil-base", "evil-sub");
    const evilLeaf4 = join(evilSub4, "leaf");
    const evilSess4 = join(evilLeaf4, f4.session.id);
    mkdirSync(realSess4, { recursive: true, mode: 0o700 });
    mkdirSync(evilSess4, { recursive: true, mode: 0o700 });
    const midParent4 = join(h4.root, "mid-parent");
    mkdirSync(midParent4, { recursive: true, mode: 0o700 });
    const midLink4 = join(midParent4, "mid-link");
    fs.symlinkSync(realSub4, midLink4, "dir");
    const aliasParent4 = join(h4.root, "alias-parent");
    mkdirSync(aliasParent4, { recursive: true, mode: 0o700 });
    const aliasRoot4 = join(aliasParent4, "hop-root");
    fs.symlinkSync(join(midLink4, "leaf"), aliasRoot4, "dir");
    const longText4 = f4.session.eventAt(f4.longRound[1]).data.message.content[0].text;
    assert.equal(captureOwnedToolResult({ dir: realSess4, root: realLeaf4, toolCallId: "long", text: longText4 }).ok, true);
    assert.equal(captureOwnedToolResult({ dir: evilSess4, root: evilLeaf4, toolCallId: "long", text: longText4 }).ok, true);

    const savedShadow4 = process.env.SPINE_SHADOW_DIR;
    process.env.SPINE_SHADOW_DIR = aliasRoot4;
    try {
      // 4a: Swap intermediate symlink midLink4 (neither lexical prefix of aliasRoot4 nor final canonical prefix realSub4!) during read!
      const { engine: eng4a } = h4.engine({}, "local");
      const origOpen4a = fs.openSync;
      let swappedMid4 = false;
      const openM4a = t.mock.method(fs, "openSync", (p, ...rest) => {
        const fd = origOpen4a(p, ...rest);
        if (!swappedMid4 && String(p).endsWith(rawName("long"))) {
          swappedMid4 = true;
          unlinkSync(midLink4);
          fs.symlinkSync(evilSub4, midLink4, "dir");
        }
        return fd;
      });
      syncBuiltinESMExports();
      try {
        eng4a.recoverVisibleRaw(f4.session);
      } finally {
        openM4a.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(swappedMid4, true);
      const rec4a = eng4a.rawSeen.get(eng4a.rawKey(f4.session, "long"));
      assert.equal(rec4a?.ok, false, "swapping intermediate multi-hop symlink must fail closed");
      assert.equal(rec4a?.retryable, true);
      // Restore midLink4 -> realSub4 for 4b:
      unlinkSync(midLink4);
      fs.symlinkSync(realSub4, midLink4, "dir");

      // The deliberate path substitution in 4a can trip the Windows ACL
      // fuse. Test the independent failure below with a fresh permission cache.
      resetShadowAccessState();
      // 4b: realpathSync.native error during snapshotAncestorChain must NOT be swallowed!
      const { engine: eng4b } = h4.engine({}, "local");
      const origReal4b = fs.realpathSync.native;
      let injectedRealErr4b = false;
      const realM4b = t.mock.method(fs.realpathSync, "native", (p, ...rest) => {
        if (!injectedRealErr4b && String(new Error().stack || "").includes("snapshotAncestorChain")) {
          injectedRealErr4b = true;
          throw Object.assign(new Error("realpath EIO"), { code: "EIO" });
        }
        return origReal4b(p, ...rest);
      });
      syncBuiltinESMExports();
      try {
        eng4b.recoverVisibleRaw(f4.session);
      } finally {
        realM4b.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(injectedRealErr4b, true);
      assert.equal(eng4b.rawSeen.get(eng4b.rawKey(f4.session, "long"))?.ok, false, "realpath error in snapshotAncestorChain must fail closed");
    } finally {
      if (savedShadow4 === undefined) delete process.env.SPINE_SHADOW_DIR;
      else process.env.SPINE_SHADOW_DIR = savedShadow4;
    }
  }

  // 5. Final cut / prune reads (readRawToolResult without expectedDirIdentity & rawVerifiedSet) refuse symlinks & never block on POSIX FIFOs!
  const h5 = runtime(t);
  const f5 = h5.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng5 } = h5.engine({}, "local");
  h5.capture(eng5, f5);
  const sDir5 = join(h5.root, f5.session.id);
  const raw5 = join(sDir5, rawName("long"));
  const origBody5 = readFileSync(raw5, "utf8");
  const symTarget5 = join(h5.root, "symlink-body-5.txt");
  writeFileSync(symTarget5, origBody5, { mode: 0o600 });
  unlinkSync(raw5);
  fs.symlinkSync(symTarget5, raw5);
  assert.equal(readRawToolResult({ dir: sDir5, toolCallId: "long", tighten: false }).ok, false, "readRawToolResult without expectedDirIdentity must refuse symlink via O_NOFOLLOW");
  assert.equal(eng5.rawVerifiedSet(f5.session).has("long"), false, "rawVerifiedSet must refuse symlinked raw");
  unlinkSync(raw5);
  if (process.platform !== "win32") {
    execFileSync("mkfifo", [raw5]);
    const fifoRead5 = readRawToolResult({ dir: sDir5, toolCallId: "long", tighten: false });
    assert.equal(fifoRead5.ok, false, "readRawToolResult must refuse POSIX FIFO without blocking");
    assert.equal(eng5.rawVerifiedSet(f5.session).has("long"), false, "rawVerifiedSet must refuse POSIX FIFO without blocking");
    unlinkSync(raw5);
  }

  // 6. Saved verifiedRaw result MUST NOT certify a backup after on-disk raw is deleted!
  const h6 = runtime(t);
  const dir6 = join(h6.root, "r26-saved-verified");
  mkdirSync(dir6, { recursive: true, mode: 0o700 });
  const cap6 = captureOwnedToolResult({ dir: dir6, root: h6.root, toolCallId: "r26-del", text: "SAVED_VERIFIED_ORIGINAL_BODY" });
  assert.equal(cap6.ok, true);
  const saved6 = verifiedRaw(cap6);
  assert.equal(saved6.ok, true);
  assert.equal(typeof saved6.text, "string");
  unlinkSync(cap6.path);
  assert.equal(verifiedRaw(saved6).ok, false, "verifiedRaw(saved) must recheck disk and fail after deletion");
  assert.ok(pointerFor(saved6).startsWith("无完整备份"), "pointerFor(saved) must not certify deleted raw");
  assert.equal(verifiedIds([saved6]).size, 0, "verifiedIds([saved]) must not certify deleted raw");

  // 7. Standalone worker liveness: BOTH forced Worker.terminate() AND omitted workerData.rawPinBus!
  const h7 = runtime(t);
  const shadowUrl7 = new URL("../shadow.js", import.meta.url).href;
  const runClaimProbe = async (passBus) => {
    const dir7 = join(h7.root, passBus ? "r26-w-shared" : "r26-w-nobus");
    mkdirSync(dir7, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir7, "owner"), "999999998", { mode: 0o600 });
    const oSt7 = statSync(join(dir7, "owner"), { bigint: true });
    const wData = { dir: dir7, root: h7.root, key: `${oSt7.dev}-${oSt7.ino}` };
    if (passBus) wData.rawPinBus = shadowRawPinBusBuffer();
    const w = new Worker(`
      import { parentPort, workerData } from "node:worker_threads";
      const s = await import(${JSON.stringify(shadowUrl7)});
      const won = s.winExclusiveClaimChain(workerData.dir, workerData.key, {}, workerData.root);
      parentPort.postMessage({ won });
      setTimeout(() => {}, 60000);
    `, { eval: true, workerData: wData });
    const msg = await new Promise((resolve, reject) => {
      w.once("message", resolve);
      w.once("error", reject);
    });
    assert.equal(msg.won, true);
    // While standalone worker is live, host MUST respect its claim (even when workerData.rawPinBus was omitted!):
    claimSharedSessionOwner(dir7, {}, h7.root);
    assert.equal(readFileSync(join(dir7, "owner"), "utf8"), "999999998", `live standalone worker (passBus=${passBus}) must be respected by host`);
    // Forced Worker.terminate() MUST immediately clear ACTIVE_WORKERS so host chains past dead claim!
    await w.terminate();
    claimSharedSessionOwner(dir7, {}, h7.root);
    assert.equal(readFileSync(join(dir7, "owner"), "utf8"), String(process.pid), `terminated standalone worker (passBus=${passBus}) must immediately allow host takeover`);
  };
  await runClaimProbe(true);
  await runClaimProbe(false);

  // 8. Root change with 1 or 5 trusted IDs in old root A and 2,000 visible IDs strictly obeys limit=1 batch budget!
  const h8 = runtime(t);
  const f8 = h8.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng8 } = h8.engine({}, "local");
  h8.capture(eng8, f8);
  const oldTrustedCount = eng8.trustedRawIdentities.size;
  assert.ok(oldTrustedCount >= 1);
  const ids2000 = ["long", ...Array.from({ length: 1999 }, (_, i) => `synth-id-${i}`)];
  const rootB8 = `${h8.root}-r26-budget-b`;
  mkdirSync(join(rootB8, f8.session.id), { recursive: true, mode: 0o700 });
  const savedShadow8 = process.env.SPINE_SHADOW_DIR;
  let trustedLookups8 = 0;
  const origTrustedGet8 = eng8.trustedRawIdentities.get.bind(eng8.trustedRawIdentities);
  eng8.trustedRawIdentities.get = (k) => {
    trustedLookups8 += 1;
    return origTrustedGet8(k);
  };
  try {
    process.env.SPINE_SHADOW_DIR = rootB8;
    const b8 = eng8.recoverVisibleRawBatch(f8.session, {}, 0, 1, ids2000);
    assert.equal(b8.done, false);
    assert.equal(b8.nextIndex, 0);
    assert.ok(trustedLookups8 <= 1, `limit=1 root-change batch must do at most 1 trusted lookup, got ${trustedLookups8}`);
  } finally {
    if (savedShadow8 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow8;
    fs.rmSync(rootB8, { recursive: true, force: true });
  }
});

test("Round 27 invariants: root A->B->A re-warm & limit=1 failing-B drain invalidate every warm A record, relative multi-hop symlink with .. walks mid_sym without lexical collapse, terminated standalone worker clears LIVE_PENDING, rotation & failed .wxi creation never unlink raw while .wxi survives", async (t) => {
  // 1a. A -> B -> A (re-warm via captureOne) -> B (failing ensureShadowDirIdentity) must still invalidate A's warm entry!
  const h1 = runtime(t);
  const f1 = h1.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
  const { engine: eng1 } = h1.engine({}, "local");
  h1.capture(eng1, f1);
  const visible1 = [...new Set(eng1.surfaceToolIds(f1.session))];
  assert.ok(visible1.length >= 3);
  const rootB1 = `${h1.root}-r27-b`;
  mkdirSync(join(rootB1, f1.session.id), { recursive: true, mode: 0o700 });
  const savedShadow1 = process.env.SPINE_SHADOW_DIR;
  try {
    // First switch A -> B:
    process.env.SPINE_SHADOW_DIR = rootB1;
    eng1.recoverVisibleRawBatch(f1.session, {}, 0, 20, visible1);
    assert.equal(eng1.rawSeen.get(eng1.rawKey(f1.session, "long"))?.ok, false);
    // Switch back to A and re-warm via live captureOne:
    process.env.SPINE_SHADOW_DIR = h1.root;
    const longEv1 = f1.session.eventAt(f1.longRound[1]);
    assert.equal(eng1.captureOne(f1.session, longEv1)?.ok, true);
    assert.equal(eng1.rawSeen.get(eng1.rawKey(f1.session, "long"))?.ok, true);
    // Switch to B AGAIN with failing ensureShadowDirIdentity: MUST invalidate re-warmed A record!
    process.env.SPINE_SHADOW_DIR = rootB1;
    const failAccess1 = {
      runner({ path }) {
        if (String(path).includes(rootB1)) throw new Error("ACL denied on B2");
      },
    };
    const b1Again = eng1.recoverVisibleRawBatch(f1.session, failAccess1, 0, 20, visible1);
    assert.equal(b1Again.done, true);
    assert.equal(eng1.rawSeen.get(eng1.rawKey(f1.session, "long"))?.ok, false, "A->B->A->B re-warmed record must be invalidated before failing ensureShadowDirIdentity");
    assert.equal(eng1.rawSeen.get(eng1.rawKey(f1.session, "long"))?.reason, "hash-mismatch");

    // 1b. First A -> B switch under limit=1 with >= 3 warm records in A and failing ensureShadowDirIdentity on B:
    //     MUST drain ALL warm A records at 1 per batch BEFORE running ensureShadowDirIdentity(B) or returning done:true!
    const h1b = runtime(t);
    const f1b = h1b.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const { engine: eng1b } = h1b.engine({}, "local");
    h1b.capture(eng1b, f1b);
    const ids1b = [...new Set(eng1b.surfaceToolIds(f1b.session))];
    assert.ok(ids1b.length >= 3);
    for (const id of ids1b) assert.equal(eng1b.rawSeen.get(eng1b.rawKey(f1b.session, id))?.ok, true);
    const rootB1b = `${h1b.root}-r27-b1b`;
    mkdirSync(join(rootB1b, f1b.session.id), { recursive: true, mode: 0o700 });
    let dirBChecks1b = 0;
    const failAccess1b = {
      runner({ path }) {
        if (String(path).includes(rootB1b)) { dirBChecks1b += 1; throw new Error("ACL denied on B1b"); }
      },
    };
    try {
      process.env.SPINE_SHADOW_DIR = rootB1b;
      let idx = 0;
      let steps = 0;
      let res;
      do {
        res = eng1b.recoverVisibleRawBatch(f1b.session, failAccess1b, idx, 1, ids1b);
        idx = res.nextIndex;
        steps += 1;
        if (!res.done) assert.equal(dirBChecks1b, 0, "limit=1 invalidation batch must not run ensureShadowDirIdentity outside budget");
      } while (!res.done && steps < 20);
      assert.equal(res.done, true);
      assert.equal(dirBChecks1b, 1, "ensureShadowDirIdentity runs once after all old-root invalidations drain");
      for (const id of ids1b) {
        assert.equal(eng1b.rawSeen.get(eng1b.rawKey(f1b.session, id))?.ok, false, `every warm A record (${id}) must be invalidated before done:true`);
      }
    } finally {
      fs.rmSync(rootB1b, { recursive: true, force: true });
    }
  } finally {
    if (savedShadow1 === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = savedShadow1;
    fs.rmSync(rootB1, { recursive: true, force: true });
  }

  // 2. Relative multi-hop symlink target containing ".." across an unexpanded mid_sym (hop -> ../p1/p2/mid_sym/../../leaf):
  //    MUST succeed when untouched (no false ENOENT from lexical collapse) AND fail closed when mid_sym swaps!
  if (process.platform !== "linux") {
    const h2 = runtime(t);
    const f2 = h2.use(fixture({ totalTokens: 18000, long: { name: "shell", tokens: 3000 } }));
    const realBase2 = join(h2.root, "real-base");
    const realD2 = join(realBase2, "d1", "d2");
    const realLeaf2 = join(realBase2, "leaf");
    const realSess2 = join(realLeaf2, f2.session.id);
    const evilBase2 = join(h2.root, "evil-base");
    const evilD2 = join(evilBase2, "d1", "d2");
    const evilLeaf2 = join(evilBase2, "leaf");
    const evilSess2 = join(evilLeaf2, f2.session.id);
    mkdirSync(realD2, { recursive: true, mode: 0o700 });
    mkdirSync(realSess2, { recursive: true, mode: 0o700 });
    mkdirSync(evilD2, { recursive: true, mode: 0o700 });
    mkdirSync(evilSess2, { recursive: true, mode: 0o700 });
    const p2Dir = join(h2.root, "p1", "p2");
    mkdirSync(p2Dir, { recursive: true, mode: 0o700 });
    const midSym2 = join(p2Dir, "mid_sym");
    // Win32 normalizes .. before traversing reparse points. Use a relative
    // directory link to the redirectable leaf on that platform.
    const windows = process.platform === "win32";
    fs.symlinkSync(windows ? realLeaf2 : realD2, midSym2, "dir");
    const aliasParent2 = join(h2.root, "alias-parent");
    mkdirSync(aliasParent2, { recursive: true, mode: 0o700 });
    const hop2 = join(aliasParent2, "hop");
    // Relative target with ".." crossing unexpanded mid_sym; p1/leaf does NOT exist!
    fs.symlinkSync(windows ? "../p1/p2/mid_sym" : "../p1/p2/mid_sym/../../leaf", hop2, "dir");
    const longText2 = f2.session.eventAt(f2.longRound[1]).data.message.content[0].text;
    assert.equal(captureOwnedToolResult({ dir: realSess2, root: realLeaf2, toolCallId: "long", text: longText2 }).ok, true);
    assert.equal(captureOwnedToolResult({ dir: evilSess2, root: evilLeaf2, toolCallId: "long", text: longText2 }).ok, true);

    const savedShadow2 = process.env.SPINE_SHADOW_DIR;
    process.env.SPINE_SHADOW_DIR = hop2;
    try {
      const { engine: eng2a } = h2.engine({}, "local");
      eng2a.recoverVisibleRaw(f2.session);
      assert.equal(eng2a.rawSeen.get(eng2a.rawKey(f2.session, "long"))?.ok, true, "relative multi-hop symlink with .. across mid_sym must recover cleanly when untouched");

      // Even if decoy p1/leaf -> realLeaf2 ALSO exists, swapping mid_sym during read must fail closed!
      fs.symlinkSync(realLeaf2, join(h2.root, "p1", "leaf"), "dir");
      const { engine: eng2b } = h2.engine({}, "local");
      const origOpen2b = fs.openSync;
      let swappedMid2 = false;
      const openM2b = t.mock.method(fs, "openSync", (p, ...rest) => {
        const fd = origOpen2b(p, ...rest);
        if (!swappedMid2 && String(p).endsWith(rawName("long"))) {
          swappedMid2 = true;
          unlinkSync(midSym2);
          fs.symlinkSync(windows ? evilLeaf2 : evilD2, midSym2, "dir");
        }
        return fd;
      });
      syncBuiltinESMExports();
      try {
        eng2b.recoverVisibleRaw(f2.session);
      } finally {
        openM2b.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(swappedMid2, true);
      assert.equal(eng2b.rawSeen.get(eng2b.rawKey(f2.session, "long"))?.ok, false, "swapping mid_sym behind relative .. symlink target must fail closed");
    } finally {
      if (savedShadow2 === undefined) delete process.env.SPINE_SHADOW_DIR;
      else process.env.SPINE_SHADOW_DIR = savedShadow2;
    }
  }

  // 3. Forced Worker.terminate() on standalone worker (with OR without workerData.rawPinBus) MUST clear LIVE_PENDING!
  const h3 = runtime(t);
  const shadowUrl3 = new URL("../shadow.js", import.meta.url).href;
  for (const passBus of [true, false]) {
    const dir3 = join(h3.root, passBus ? "r27-lp-shared" : "r27-lp-nobus");
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const cut3 = join(dir3, "cut-9901-abcdef12.txt");
    const pending3 = `${cut3}.pending`;
    writeFileSync(pending3, JSON.stringify({ v: 1, state: "inflight", pid: process.pid }), { mode: 0o600 });
    const wData3 = { file: cut3 };
    if (passBus) wData3.rawPinBus = shadowRawPinBusBuffer();
    const w3 = new Worker(`
      import { parentPort, workerData } from "node:worker_threads";
      const s = await import(${JSON.stringify(shadowUrl3)});
      s.registerLivePendingBackup(workerData.file);
      parentPort.postMessage("registered");
      setTimeout(() => {}, 60000);
    `, { eval: true, workerData: wData3 });
    await new Promise((resolve, reject) => {
      w3.once("message", resolve);
      w3.once("error", reject);
    });
    assert.equal(isLiveInProcessPendingBackup(cut3), true, `standalone worker (passBus=${passBus}) LIVE_PENDING must be visible while alive`);
    await w3.terminate();
    assert.equal(isLiveInProcessPendingBackup(cut3), false, `forced Worker.terminate() (passBus=${passBus}) must clear standalone worker LIVE_PENDING`);
    rotateShadow({ dir: h3.root, incomingBytes: 0, sessionKey: passBus ? "r27-lp-shared" : "r27-lp-nobus", cap: 1024 * 1024 });
    assert.equal(existsSync(pending3), false, `terminated standalone worker orphan .pending (passBus=${passBus}) must sweep cleanly`);
  }

  // 4a. rotateShadow removes .wxi-* BEFORE raw-*.txt (refuses raw unlink if .wxi-* fails to unlink) and cleans .wx-* too!
  const h4 = runtime(t);
  const dir4 = join(h4.root, "r27-rot-wxi");
  mkdirSync(dir4, { recursive: true, mode: 0o700 });
  const id4a = "r27-obsolete-wxi";
  const body4a = "OBSOLETE_RAW_FOR_ROTATION\n".repeat(40);
  const raw4a = join(dir4, rawName(id4a));
  writeFileSync(raw4a, body4a, { mode: 0o600 });
  const wxi4a = makeWxiMarker(raw4a, body4a, 999999997, "7".repeat(48), "aabbccdd");
  const wx4a = `${raw4a}.wx-999999997-${"7".repeat(48)}-11223344`;
  writeFileSync(wxi4a, "", { mode: 0o600 });
  writeFileSync(wx4a, "", { mode: 0o600 });
  const origUnlink4a = fs.unlinkSync;
  const blockWxiUnlink = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).includes(`${rawName(id4a)}.wxi-`)) throw Object.assign(new Error("wxi unlink EIO"), { code: "EIO" });
    return origUnlink4a(p);
  });
  syncBuiltinESMExports();
  try {
    rotateShadow({ dir: h4.root, incomingBytes: 2000, sessionKey: "r27-rot-wxi", cap: 100 });
  } finally {
    blockWxiUnlink.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(wxi4a), true);
  assert.equal(existsSync(raw4a), true, "rotation must NOT unlink raw-*.txt when its .wxi-* marker fails to unlink");
  // Now allow .wxi-* unlink: rotation removes .wxi-*, raw-*.txt, AND .wx-* cleanly!
  rotateShadow({ dir: h4.root, incomingBytes: 2000, sessionKey: "r27-rot-wxi", cap: 100 });
  assert.equal(existsSync(wxi4a), false, "rotation must remove dead .wxi-* marker");
  assert.equal(existsSync(raw4a), false, "rotation removes obsolete raw-*.txt once .wxi-* is gone");
  assert.equal(existsSync(wx4a), false, "rotation must clean up dead .wx-* marker after raw removal");

  // 4b. Failed createPerWriterWxiMarker (fsyncSync EIO + unlinkSync EIO on .wxi-*) MUST NOT unlink raw while .wxi-* survives!
  const id4b = "r27-wxi-create-fail";
  const body4b = "WXI_CREATE_FAIL_BODY\n".repeat(10);
  const raw4b = join(dir4, rawName(id4b));
  const origLink4b = fs.linkSync;
  const origOpen4b = fs.openSync;
  const origFsync4b = fs.fsyncSync;
  const origUnlink4b = fs.unlinkSync;
  let wxiFd4b = -1;
  let wxiPath4b = "";
  let failedFsync4b = false;
  const linkM4b = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes(dir4)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink4b(src, dst);
  });
  const openM4b = t.mock.method(fs, "openSync", (p, ...rest) => {
    const fd = origOpen4b(p, ...rest);
    if (String(p).includes(`${rawName(id4b)}.wxi-`)) {
      wxiFd4b = fd;
      wxiPath4b = String(p);
    }
    return fd;
  });
  const fsyncM4b = t.mock.method(fs, "fsyncSync", (fd) => {
    if (fd === wxiFd4b && !failedFsync4b) {
      failedFsync4b = true;
      throw Object.assign(new Error("wxi fsync EIO"), { code: "EIO" });
    }
    return origFsync4b(fd);
  });
  const unlinkM4b = t.mock.method(fs, "unlinkSync", (p) => {
    if (wxiPath4b && String(p) === wxiPath4b) {
      throw Object.assign(new Error("wxi cleanup EIO"), { code: "EIO" });
    }
    return origUnlink4b(p);
  });
  syncBuiltinESMExports();
  let cap4b;
  try {
    cap4b = captureOwnedToolResult({ dir: dir4, root: h4.root, toolCallId: id4b, text: body4b });
  } finally {
    linkM4b.mock.restore();
    openM4b.mock.restore();
    fsyncM4b.mock.restore();
    unlinkM4b.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(failedFsync4b, true);
  assert.equal(cap4b.ok, false);
  assert.equal(existsSync(wxiPath4b), true, "simulated .wxi-* cleanup failure left .wxi-* on disk");
  assert.equal(existsSync(raw4b), true, "failed createPerWriterWxiMarker must NOT unlink raw while .wxi-* survives");
});

test("Round 28 invariants: per-write linkless marker token unblocks same-process retry after rollback unlink failure and same-process rotation after post-publish marker unlink failure, and inspectLinklessMarkers fails closed when shadowFileIdentity returns empty for a surviving marker", async (t) => {
  // 1a. Failed .wxi-* creation + failed .wxi-* unlink leaves raw + .wxi-<pid>-w<48-hex>-* on disk;
  //     once transient I/O heals, same-process retry MUST recover cleanly (not wedge with missing-meta)!
  const h1 = runtime(t);
  const dir1 = join(h1.root, "r28-per-write-token");
  mkdirSync(dir1, { recursive: true, mode: 0o700 });
  const id1a = "r28-rollback-retry";
  const body1a = "ROLLBACK_THEN_RETRY_SAME_PROCESS\n".repeat(12);
  const raw1a = join(dir1, rawName(id1a));
  const origLink1 = fs.linkSync;
  const origOpen1 = fs.openSync;
  const origFsync1 = fs.fsyncSync;
  const origUnlink1 = fs.unlinkSync;
  let wxiFd1a = -1;
  let wxiPath1a = "";
  let failedFsync1a = false;
  const linkM1a = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes(dir1)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink1(src, dst);
  });
  const openM1a = t.mock.method(fs, "openSync", (p, ...rest) => {
    const fd = origOpen1(p, ...rest);
    if (String(p).includes(`${rawName(id1a)}.wxi-`)) { wxiFd1a = fd; wxiPath1a = String(p); }
    return fd;
  });
  const fsyncM1a = t.mock.method(fs, "fsyncSync", (fd) => {
    if (fd === wxiFd1a && !failedFsync1a) { failedFsync1a = true; throw Object.assign(new Error("wxi fsync EIO"), { code: "EIO" }); }
    return origFsync1(fd);
  });
  const unlinkM1a = t.mock.method(fs, "unlinkSync", (p) => {
    if (wxiPath1a && String(p) === wxiPath1a) throw Object.assign(new Error("wxi cleanup EIO"), { code: "EIO" });
    return origUnlink1(p);
  });
  syncBuiltinESMExports();
  try {
    const fail1a = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1a, text: body1a });
    assert.equal(fail1a.ok, false);
  } finally {
    linkM1a.mock.restore();
    openM1a.mock.restore();
    fsyncM1a.mock.restore();
    unlinkM1a.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(failedFsync1a, true);
  assert.equal(existsSync(wxiPath1a), true);
  assert.equal(existsSync(raw1a), true);
  assert.equal(inspectLinklessMarkers(dir1, raw1a).state, "dead", "exited write's per-write marker must transition to dead immediately");
  const retry1a = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1a, text: body1a });
  assert.equal(retry1a.ok, true, "same-process retry after rollback marker unlink failure must recover instead of wedging");
  assert.equal(existsSync(wxiPath1a), false, "recovered retry must remove stale .wxi-* marker");
  assert.equal(readRawToolResult({ dir: dir1, toolCallId: id1a, tighten: false }).ok, true);

  // 1b. Post-publish marker unlink failure on a successful linkless capture must NOT wedge same-process rotateShadow!
  const id1b = "r28-postpub-rotate";
  const body1b = "POST_PUBLISH_MARKER_UNLINK_FAIL\n".repeat(40);
  const raw1b = join(dir1, rawName(id1b));
  const linkM1b = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes(dir1)) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink1(src, dst);
  });
  const unlinkM1b = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).includes(`${rawName(id1b)}.wx`)) throw Object.assign(new Error("post-publish marker EIO"), { code: "EIO" });
    return origUnlink1(p);
  });
  syncBuiltinESMExports();
  let cap1b;
  try {
    cap1b = captureOwnedToolResult({ dir: dir1, root: h1.root, toolCallId: id1b, text: body1b });
  } finally {
    linkM1b.mock.restore();
    unlinkM1b.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(cap1b.ok, true);
  assert.equal(readdirSync(dir1).some((n) => n.startsWith(`${rawName(id1b)}.wxi-`)), true);
  assert.equal(inspectLinklessMarkers(dir1, raw1b).state, "dead", "completed linkless capture marker must be dead in same process");
  rotateShadow({ dir: h1.root, incomingBytes: 4000, sessionKey: "r28-per-write-token", cap: 100 });
  assert.equal(existsSync(raw1b), false, "same-process rotation must evict unpinned raw even when post-publish marker unlink failed");
  assert.equal(readdirSync(dir1).some((n) => n.startsWith(`${rawName(id1b)}.wx`)), false, "rotation must clean up surviving .wxi-* and .wx-* markers");

  // 2. inspectLinklessMarkers MUST fail closed (state: "live") when shadowFileIdentity returns "" for a surviving marker!
  const h2 = runtime(t);
  const dir2 = join(h2.root, "r28-empty-id-marker");
  mkdirSync(dir2, { recursive: true, mode: 0o700 });
  const id2 = "r28-dead-marker-nlink2";
  const body2 = "PARTIAL_PREFIX_LONG_BODY\n".repeat(10);
  const raw2 = join(dir2, rawName(id2));
  writeFileSync(raw2, "PARTIAL_PREFIX", { mode: 0o600 });
  const wxi2 = makeWxiMarker(raw2, body2, 999999997, "8".repeat(48), "deadbeef");
  writeFileSync(wxi2, "", { mode: 0o600 });
  // Create a second hard link to wxi2 so accessEntry/shadowFileIdentity returns "" (nlink > 1) while wxi2 still exists on disk!
  const extraLink2 = join(dir2, ".extra-marker-link");
  linkSync(wxi2, extraLink2);
  try {
    assert.equal(inspectLinklessMarkers(dir2, raw2).state, "live", "surviving dead marker with empty shadowFileIdentity must fail closed as live");
    // Owned capture MUST return retryable missing-meta (NEVER permanent duplicate-tool-call-id!):
    const cap2 = captureOwnedToolResult({ dir: dir2, root: h2.root, toolCallId: id2, text: body2 });
    assert.equal(cap2.ok, false);
    assert.equal(cap2.reason, "missing-meta");
    assert.equal(cap2.retryable, true, "unidentifiable surviving dead marker must fail closed retryably instead of poisoning duplicate-tool-call-id");
    // Rotation MUST NOT unlink raw2 while unidentifiable wxi2 survives on disk!
    rotateShadow({ dir: h2.root, incomingBytes: 4000, sessionKey: "r28-empty-id-marker", cap: 100 });
    assert.equal(existsSync(raw2), true, "rotation must not unlink raw-*.txt when inspectLinklessMarkers fails closed on surviving .wxi-*");
  } finally {
    if (existsSync(extraLink2)) unlinkSync(extraLink2);
  }
  // Once extra link is gone, shadowFileIdentity succeeds and recovery completes cleanly!
  const recovered2 = captureOwnedToolResult({ dir: dir2, root: h2.root, toolCallId: id2, text: body2 });
  assert.equal(recovered2.ok, true);
});

test("Round 29 invariants: writeShadowFileLocked unregisters wxWriteToken in finally even when discardShadowFiles throws during rollback, keeping claim chains and session owner takeover unblocked", (t) => {
  const h = runtime(t);
  const dir = join(h.root, "r29-discard-throws");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const origLink = fs.linkSync;
  const origWrite = fs.writeFileSync;
  const origUnlink = fs.unlinkSync;

  // 1. Direct writeShadowFile(..., { exclusive: true, trackLinklessMarker: true }):
  //    write throws EIO AND rollback unlink throws EIO -> discardShadowFiles throws AggregateError ->
  //    finally MUST still unregister wxWriteToken so inspectLinklessMarkers reports "dead", not "live".
  const directFile = join(dir, "direct-claim");
  const linkM1 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r29-discard-throws")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  syncBuiltinESMExports();
  let writeCount1 = 0;
  try {
    assert.throws(
      () => writeShadowFile(directFile, "hello\n", {}, {
        exclusive: true,
        trackLinklessMarker: true,
        root: h.root,
        canRollbackPostPublish: ({ linkless } = {}) => linkless === true,
        write: (fd, body) => {
          writeCount1 += 1;
          if (writeCount1 === 2) throw Object.assign(new Error("direct write EIO"), { code: "EIO" });
          return origWrite(fd, body);
        },
        unlink: (p) => {
          if (String(p).endsWith("direct-claim")) throw Object.assign(new Error("rollback unlink EIO"), { code: "EIO" });
          return origUnlink(p);
        },
      }),
      (err) => err instanceof AggregateError,
      "discardShadowFiles must surface AggregateError when rollback unlink fails",
    );
  } finally {
    linkM1.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(directFile), true, "failed rollback leaves partial directFile on disk");
  assert.equal(readdirSync(dir).some((n) => n.startsWith("direct-claim.wx-")), true, "pre-open .wx-* marker survives while file survives");
  assert.equal(inspectLinklessMarkers(dir, directFile).state, "dead", "finally must unregister wxWriteToken even when discardShadowFiles throws");

  // 2. acquireExclusiveClaimChain / claimSharedSessionOwner on linkless dir when claim write + rollback unlink both throw EIO:
  //    Once transient I/O heals, same-process claimSharedSessionOwner MUST NOT wedge forever.
  const dir2 = join(h.root, "r29-owner-claim-wedge");
  mkdirSync(dir2, { recursive: true, mode: 0o700 });
  const linkM2 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r29-owner-claim-wedge")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let claimStageSeen = false;
  let failedClaimWrite = false;
  const writeM2 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof target === "number" && typeof data === "string" && data.includes(`${process.pid}:`)) {
      if (!claimStageSeen) {
        claimStageSeen = true;
      } else if (!failedClaimWrite) {
        failedClaimWrite = true;
        throw Object.assign(new Error("claim write EIO"), { code: "EIO" });
      }
    }
    return origWrite(target, data, ...rest);
  });
  const unlinkM2 = t.mock.method(fs, "unlinkSync", (p) => {
    const s = String(p);
    if (s.includes("r29-owner-claim-wedge") && /^\.owner-claim-[0-9a-zA-Z-]+$/.test(basename(s)) && !s.endsWith(".tmp")) {
      throw Object.assign(new Error("claim rollback unlink EIO"), { code: "EIO" });
    }
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  let failedOwnerErr = null;
  try {
    claimSharedSessionOwner(dir2, {}, h.root);
  } catch (err) {
    failedOwnerErr = err;
  } finally {
    linkM2.mock.restore();
    writeM2.mock.restore();
    unlinkM2.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(failedClaimWrite, true, "must have triggered linkless claim write failure");
  assert.ok(failedOwnerErr instanceof AggregateError, `expected AggregateError from failed claim rollback, got ${failedOwnerErr}`);
  const strandedClaim = readdirSync(dir2).find((n) => /^\.owner-claim-[0-9a-zA-Z-]+$/.test(n));
  assert.ok(strandedClaim, "stranded 0-byte claim file must exist after failed rollback");
  assert.equal(inspectLinklessMarkers(dir2, join(dir2, strandedClaim)).state, "dead", "stranded claim marker must be dead after finally cleanup");

  // Retry same-process session owner claim on the linkless dir: MUST succeed via dead-claim chaining instead of wedging!
  const linkM2Retry = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r29-owner-claim-wedge")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  syncBuiltinESMExports();
  try {
    claimSharedSessionOwner(dir2, {}, h.root);
  } finally {
    linkM2Retry.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(join(dir2, "owner")), true, "same-process claimSharedSessionOwner must publish owner after transient claim rollback AggregateError");
  assert.equal(readFileSync(join(dir2, "owner"), "utf8").trim(), String(process.pid));

  // 3. keepLinklessMarker: true WITHOUT onLinklessWriteToken callback must NOT leak wxWriteToken either.
  const dir3 = join(h.root, "r29-keep-no-callback");
  mkdirSync(dir3, { recursive: true, mode: 0o700 });
  const file3 = join(dir3, "no-cb-file");
  const linkM3 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r29-keep-no-callback")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  syncBuiltinESMExports();
  try {
    writeShadowFile(file3, "body\n", {}, {
      exclusive: true,
      trackLinklessMarker: true,
      keepLinklessMarker: true,
      root: h.root,
    });
  } finally {
    linkM3.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(inspectLinklessMarkers(dir3, file3).state, "dead", "keepLinklessMarker without onLinklessWriteToken must still unregister token in finally");

  // 4. Clean acquireExclusiveClaimChain release check on linkless dir still works normally.
  const claim4 = acquireExclusiveClaimChain(dir3, "r29-clean", {}, h.root, { releasable: true });
  assert.equal(claim4.won, true);
  releaseExclusiveClaim(claim4);
});

test("Round 30 invariants: failed rollback of linkless raw write preserves inode certification on disk or bus across write+unlink EIO and post-open verifyRotationScope ESHADOWBUSY without poisoning duplicate-tool-call-id", (t) => {
  const h = runtime(t);
  const origLink = fs.linkSync;
  const origWrite = fs.writeFileSync;
  const origUnlink = fs.unlinkSync;
  const origOpen = fs.openSync;
  const origLstat = fs.lstatSync;

  // Path A1: write EIO + rollback unlink(raw) EIO where sibling .wxi-* recreation succeeds on disk.
  const dirA1 = join(h.root, "r30-path-a1");
  mkdirSync(dirA1, { recursive: true, mode: 0o700 });
  const idA1 = "r30-a1-raw";
  const bodyA1 = "ROUND30_PATH_A1_PAYLOAD\n".repeat(40);
  const rawA1 = join(dirA1, rawName(idA1));
  const linkMA1 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r30-path-a1")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let writeStageA1 = 0;
  const writeMA1 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof target === "number" && Buffer.isBuffer(data) && data.toString("utf8") === bodyA1) {
      writeStageA1 += 1;
      if (writeStageA1 === 2) throw Object.assign(new Error("linkless raw write EIO"), { code: "EIO" });
    }
    return origWrite(target, data, ...rest);
  });
  const unlinkMA1 = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).endsWith(rawName(idA1))) throw Object.assign(new Error("raw rollback unlink EIO"), { code: "EIO" });
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  let capA1;
  try {
    capA1 = captureOwnedToolResult({ dir: dirA1, root: h.root, toolCallId: idA1, text: bodyA1 });
  } finally {
    linkMA1.mock.restore();
    writeMA1.mock.restore();
    unlinkMA1.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(capA1.ok, false);
  assert.equal(capA1.reason, "unwritable");
  assert.equal(capA1.retryable, true);
  assert.equal(existsSync(rawA1), true, "Path A1 leaves 0-byte raw on disk after rollback unlink EIO");
  assert.equal(readdirSync(dirA1).some((n) => n.startsWith(`${rawName(idA1)}.wxi-`)), true, "Path A1 restores .wxi-* on disk when sibling creation succeeds");
  // Contradicting replay MUST still fail closed as duplicate-tool-call-id:
  const badA1 = captureOwnedToolResult({ dir: dirA1, root: h.root, toolCallId: idA1, text: `${bodyA1}EXTRA_DIFFERENT` });
  assert.equal(badA1.ok, false);
  assert.equal(badA1.reason, "duplicate-tool-call-id");
  assert.equal(badA1.retryable, false);
  // Same-body retry MUST recover cleanly:
  const retryA1 = captureOwnedToolResult({ dir: dirA1, root: h.root, toolCallId: idA1, text: bodyA1 });
  assert.equal(retryA1.ok, true, "Path A1 same-body retry must recover instead of poisoning duplicate-tool-call-id");
  assert.equal(readRawToolResult({ dir: dirA1, toolCallId: idA1, tighten: false, includeText: true }).text, bodyA1);

  // Path A2: total disk EIO (write EIO + rollback unlink(raw) EIO + .wxi-* recreation openSync EIO) ->
  // falls back to STRANDED_WXI on shadowRawPinBus, still rejects contradicting replay, and recovers same-body retry!
  const dirA2 = join(h.root, "r30-path-a2");
  mkdirSync(dirA2, { recursive: true, mode: 0o700 });
  const idA2 = "r30-a2-raw";
  const bodyA2 = "ROUND30_PATH_A2_BUS_FALLBACK\n".repeat(40);
  const rawA2 = join(dirA2, rawName(idA2));
  const linkMA2 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r30-path-a2")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let writeStageA2 = 0;
  let wxiOpensA2 = 0;
  const openMA2 = t.mock.method(fs, "openSync", (p, flags, mode) => {
    if (String(p).includes(`${rawName(idA2)}.wxi-`) && flags === "wx") {
      wxiOpensA2 += 1;
      if (wxiOpensA2 >= 2) throw Object.assign(new Error("recreate wxi EIO"), { code: "EIO" });
    }
    return origOpen(p, flags, mode);
  });
  const writeMA2 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof target === "number" && Buffer.isBuffer(data) && data.toString("utf8") === bodyA2) {
      writeStageA2 += 1;
      if (writeStageA2 === 2) throw Object.assign(new Error("linkless raw write EIO"), { code: "EIO" });
    }
    return origWrite(target, data, ...rest);
  });
  const unlinkMA2 = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).endsWith(rawName(idA2))) throw Object.assign(new Error("raw rollback unlink EIO"), { code: "EIO" });
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  let capA2;
  try {
    capA2 = captureOwnedToolResult({ dir: dirA2, root: h.root, toolCallId: idA2, text: bodyA2 });
  } finally {
    linkMA2.mock.restore();
    openMA2.mock.restore();
    writeMA2.mock.restore();
    unlinkMA2.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(capA2.ok, false);
  assert.equal(capA2.reason, "unwritable");
  assert.equal(capA2.retryable, true);
  assert.equal(existsSync(rawA2), true);
  assert.equal(readdirSync(dirA2).some((n) => n.startsWith(`${rawName(idA2)}.wxi-`)), false, "Path A2 simulates total disk EIO preventing .wxi-* recreation");
  assert.equal(readdirSync(dirA2).some((n) => n.startsWith(`${rawName(idA2)}.wx-`)), true, "Path A2 retains pre-open .wx-* marker");
  const markersA2 = inspectLinklessMarkers(dirA2, rawA2);
  assert.equal(markersA2.state, "dead");
  const strandedA2 = lookupStrandedWxi(rawA2, shadowFileIdentity(rawA2), markersA2.deadMarkers);
  assert.equal(strandedA2.entries.length, 1, "Path A2 must record stranded inode certification in shadowRawPinBus");
  // Contradicting replay MUST fail closed as duplicate-tool-call-id:
  const badA2 = captureOwnedToolResult({ dir: dirA2, root: h.root, toolCallId: idA2, text: `${bodyA2}TAMPERED` });
  assert.equal(badA2.ok, false);
  assert.equal(badA2.reason, "duplicate-tool-call-id");
  assert.equal(badA2.retryable, false);
  // Same-body retry MUST recover cleanly and clear the bus entry:
  const retryA2 = captureOwnedToolResult({ dir: dirA2, root: h.root, toolCallId: idA2, text: bodyA2 });
  assert.equal(retryA2.ok, true, "Path A2 same-body retry must recover via STRANDED_WXI bus entry");
  assert.equal(readRawToolResult({ dir: dirA2, toolCallId: idA2, tighten: false, includeText: true }).text, bodyA2);
  assert.equal(lookupStrandedWxi(rawA2, shadowFileIdentity(rawA2), markersA2.deadMarkers).entries.length, 0, "successful recovery must clear STRANDED_WXI slot");

  // Path B: single transient verifyRotationScope() ESHADOWBUSY right after openSync(raw, "wx") BEFORE createPerWriterWxiMarker (zero unlink failure required!).
  const dirB = join(h.root, "r30-path-b");
  mkdirSync(dirB, { recursive: true, mode: 0o700 });
  const idB = "r30-b-raw";
  const bodyB = "ROUND30_PATH_B_SCOPE_BUSY\n".repeat(40);
  const rawB = join(dirB, rawName(idB));
  const linkMB = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r30-path-b")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let openedRawB = false;
  let lockStatFailsB = 0;
  const openMB = t.mock.method(fs, "openSync", (p, flags, mode) => {
    const fdRes = origOpen(p, flags, mode);
    if (String(p).endsWith(rawName(idB)) && flags === "wx") openedRawB = true;
    return fdRes;
  });
  const lstatMB = t.mock.method(fs, "lstatSync", (p, opts) => {
    if (openedRawB && String(p).endsWith(".spine-rotation.lock") && lockStatFailsB < 3) {
      lockStatFailsB += 1;
      throw Object.assign(new Error("transient rotation lock stat EIO"), { code: "EIO" });
    }
    return origLstat(p, opts);
  });
  syncBuiltinESMExports();
  let capB;
  try {
    capB = captureOwnedToolResult({ dir: dirB, root: h.root, toolCallId: idB, text: bodyB });
  } finally {
    linkMB.mock.restore();
    openMB.mock.restore();
    lstatMB.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(openedRawB, true);
  assert.ok(lockStatFailsB >= 1, "must have triggered verifyRotationScope ESHADOWBUSY right after openSync(raw, wx)");
  assert.equal(capB.ok, false);
  assert.equal(capB.reason, "unwritable");
  assert.equal(capB.retryable, true);
  assert.equal(existsSync(rawB), true, "Path B leaves 0-byte raw on disk because verifyRotationScope failed");
  assert.equal(readdirSync(dirB).some((n) => n.startsWith(`${rawName(idB)}.wxi-`)), false, "Path B failed before createPerWriterWxiMarker");
  // Contradicting replay MUST fail closed as duplicate-tool-call-id:
  const badB = captureOwnedToolResult({ dir: dirB, root: h.root, toolCallId: idB, text: `${bodyB}OTHER` });
  assert.equal(badB.ok, false);
  assert.equal(badB.reason, "duplicate-tool-call-id");
  assert.equal(badB.retryable, false);
  // Same-body retry MUST recover cleanly:
  const retryB = captureOwnedToolResult({ dir: dirB, root: h.root, toolCallId: idB, text: bodyB });
  assert.equal(retryB.ok, true, "Path B same-body retry must recover via STRANDED_WXI instead of poisoning duplicate-tool-call-id");
  assert.equal(readRawToolResult({ dir: dirB, toolCallId: idB, tighten: false, includeText: true }).text, bodyB);

  // Path C: rotateShadow evicting an unpinned stranded raw-*.txt clears STRANDED_WXI too.
  const dirC = join(h.root, "r30-path-c-rotate");
  mkdirSync(dirC, { recursive: true, mode: 0o700 });
  const idC = "r30-c-raw";
  const bodyC = "ROUND30_PATH_C_ROTATE_CLEAR\n".repeat(40);
  const rawC = join(dirC, rawName(idC));
  const linkMC = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r30-path-c-rotate")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let openedRawC = false;
  let lockStatFailsC = 0;
  const openMC = t.mock.method(fs, "openSync", (p, flags, mode) => {
    const fdRes = origOpen(p, flags, mode);
    if (String(p).endsWith(rawName(idC)) && flags === "wx") openedRawC = true;
    return fdRes;
  });
  const lstatMC = t.mock.method(fs, "lstatSync", (p, opts) => {
    if (openedRawC && String(p).endsWith(".spine-rotation.lock") && lockStatFailsC < 3) {
      lockStatFailsC += 1;
      throw Object.assign(new Error("transient rotation lock stat EIO"), { code: "EIO" });
    }
    return origLstat(p, opts);
  });
  syncBuiltinESMExports();
  try {
    captureOwnedToolResult({ dir: dirC, root: h.root, toolCallId: idC, text: bodyC });
  } finally {
    linkMC.mock.restore();
    openMC.mock.restore();
    lstatMC.mock.restore();
    syncBuiltinESMExports();
  }
  const preIdC = shadowFileIdentity(rawC);
  const markersC = inspectLinklessMarkers(dirC, rawC);
  assert.equal(lookupStrandedWxi(rawC, preIdC, markersC.deadMarkers).entries.length, 1);
  rotateShadow({ dir: h.root, incomingBytes: 4000, sessionKey: "r30-path-c-rotate", cap: 100 });
  assert.equal(existsSync(rawC), false, "rotation must evict unpinned stranded raw");
  assert.equal(lookupStrandedWxi(rawC, preIdC, markersC.deadMarkers).entries.length, 0, "rotation must clear STRANDED_WXI slot");
});

test("Round 31 invariants: stranded raw keeps certification across Path A1 + failed rotateShadow unlink and lstatSync EIO on deleted .wxi-*, while successful rollback unlink never leaks STRANDED_WXI on post-unlink lstatSync EIO", (t) => {
  const h = runtime(t);
  const origLink = fs.linkSync;
  const origWrite = fs.writeFileSync;
  const origUnlink = fs.unlinkSync;
  const origOpen = fs.openSync;
  const origLstat = fs.lstatSync;

  // 1a. Path A1 (write EIO + rollback unlink EBUSY -> restores .wxi-* on disk AND registers STRANDED_WXI)
  //     followed by rotateShadow hitting EBUSY on unlink(raw) (even when disk .wxi-* restore also fails):
  //     empty "" replay MUST be rejected as duplicate-tool-call-id and legitimate same-body retry MUST recover!
  const dir1 = join(h.root, "r31-a1-then-rotate-ebusy");
  mkdirSync(dir1, { recursive: true, mode: 0o700 });
  const id1 = "r31-a1-rot";
  const body1 = "ROUND31_A1_ROTATE_EBUSY\n".repeat(40);
  const raw1 = join(dir1, rawName(id1));
  const linkM1 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r31-a1-then-rotate-ebusy")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let writeStage1 = 0;
  const writeM1 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof target === "number" && Buffer.isBuffer(data) && data.toString("utf8") === body1) {
      writeStage1 += 1;
      if (writeStage1 === 2) throw Object.assign(new Error("write EIO"), { code: "EIO" });
    }
    return origWrite(target, data, ...rest);
  });
  const unlinkM1 = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).endsWith(rawName(id1))) throw Object.assign(new Error("antivirus EBUSY"), { code: "EBUSY" });
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  try {
    const cap1 = captureOwnedToolResult({ dir: dir1, root: h.root, toolCallId: id1, text: body1 });
    assert.equal(cap1.ok, false);
    assert.equal(cap1.retryable, true);
  } finally {
    linkM1.mock.restore();
    writeM1.mock.restore();
    unlinkM1.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(raw1), true);
  assert.equal(readdirSync(dir1).some((n) => n.startsWith(`${rawName(id1)}.wxi-`)), true);
  // Now rotateShadow attempts eviction while raw1 STILL throws EBUSY AND disk .wxi-* recreation fails:
  const openM1Rot = t.mock.method(fs, "openSync", (p, flags, mode) => {
    if (String(p).includes(`${rawName(id1)}.wxi-`) && flags === "wx") {
      throw Object.assign(new Error("rotate restore wxi EIO"), { code: "EIO" });
    }
    return origOpen(p, flags, mode);
  });
  const unlinkM1Rot = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).endsWith(rawName(id1))) throw Object.assign(new Error("antivirus EBUSY"), { code: "EBUSY" });
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  try {
    const rot1 = rotateShadow({ dir: h.root, incomingBytes: 4000, sessionKey: "r31-a1-then-rotate-ebusy", cap: 100 });
    assert.equal(rot1.failed, true);
  } finally {
    openM1Rot.mock.restore();
    unlinkM1Rot.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(raw1), true);
  assert.equal(readdirSync(dir1).some((n) => n.startsWith(`${rawName(id1)}.wxi-`)), false, "rotate deleted disk .wxi-* and restore failed");
  // Contradicting empty "" replay MUST NOT adopt 0-byte raw1!
  const emptyReplay1 = captureOwnedToolResult({ dir: dir1, root: h.root, toolCallId: id1, text: "" });
  assert.equal(emptyReplay1.ok, false);
  assert.equal(emptyReplay1.reason, "duplicate-tool-call-id");
  assert.equal(emptyReplay1.retryable, false);
  // Legitimate same-body retry MUST recover cleanly via STRANDED_WXI!
  const retry1 = captureOwnedToolResult({ dir: dir1, root: h.root, toolCallId: id1, text: body1 });
  assert.equal(retry1.ok, true);
  assert.equal(readRawToolResult({ dir: dir1, toolCallId: id1, tighten: false, includeText: true }).text, body1);

  // 1b. External dead PID .wxi-* + rotateShadow unlink(raw) EBUSY: rotateShadow restores the external dead PID .wxi-* on disk.
  // #201: keep the marker beyond MAX_PATH even on a short Windows temp root.
  const session1b = "r31-ext-pid-rotate".padEnd(112, "x");
  const dir1b = join(h.root, session1b);
  mkdirSync(dir1b, { recursive: true, mode: 0o700 });
  const id1b = "r31-ext-rot";
  const body1b = "ROUND31_EXT_PID_ROTATE\n".repeat(40);
  const raw1b = join(dir1b, rawName(id1b));
  writeFileSync(raw1b, "", { mode: 0o600 });
  const extWxi1b = makeWxiMarker(raw1b, body1b, 999999995, "a".repeat(48), "12345678");
  writeFileSync(extWxi1b, "", { mode: 0o600 });
  const unlinkM1b = t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).endsWith(rawName(id1b))) throw Object.assign(new Error("ext EBUSY"), { code: "EBUSY" });
    return origUnlink(p);
  });
  syncBuiltinESMExports();
  try {
    const rot1b = rotateShadow({ dir: h.root, incomingBytes: 4000, sessionKey: session1b, cap: 100 });
    assert.equal(rot1b.failed, true);
  } finally {
    unlinkM1b.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readdirSync(dir1b).some((n) => n.startsWith(`${rawName(id1b)}.wxi-999999995-`)), true, "rotate must restore external dead PID .wxi-* when raw unlink fails");
  assert.equal(shadowAccessFused(), false, "a long marker must not block subsequent backups");
  assert.equal(captureOwnedToolResult({ dir: dir1b, root: h.root, toolCallId: id1b, text: "" }).reason, "duplicate-tool-call-id");
  assert.equal(captureOwnedToolResult({ dir: dir1b, root: h.root, toolCallId: id1b, text: body1b }).ok, true);

  // 2. Sub-path 2: clearLinklessMarker unlinks .wxi-* during catch, then lstatSync(wxi) throws EIO
  //    (so pathDefinitelyAbsent(wxi) returns false, wxiCleared = false, discardShadowFiles skipped):
  //    STRANDED_WXI must still be registered so empty "" replay is refused and same-body retry recovers!
  const dir2 = join(h.root, "r31-wxi-lstat-eio");
  mkdirSync(dir2, { recursive: true, mode: 0o700 });
  const id2 = "r31-wxi-eio";
  const body2 = "ROUND31_WXI_LSTAT_EIO\n".repeat(40);
  const raw2 = join(dir2, rawName(id2));
  const linkM2 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r31-wxi-lstat-eio")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let writeStage2 = 0;
  let wxiUnlinked2 = false;
  const writeM2 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof target === "number" && Buffer.isBuffer(data) && data.toString("utf8") === body2) {
      writeStage2 += 1;
      if (writeStage2 === 2) throw Object.assign(new Error("write EIO"), { code: "EIO" });
    }
    return origWrite(target, data, ...rest);
  });
  const unlinkM2 = t.mock.method(fs, "unlinkSync", (p) => {
    const res = origUnlink(p);
    if (String(p).includes(`${rawName(id2)}.wxi-`)) wxiUnlinked2 = true;
    return res;
  });
  const lstatM2 = t.mock.method(fs, "lstatSync", (p, opts) => {
    if (wxiUnlinked2 && String(p).includes(`${rawName(id2)}.wxi-`)) {
      throw Object.assign(new Error("post-unlink wxi lstat EIO"), { code: "EIO" });
    }
    return origLstat(p, opts);
  });
  const openM2 = t.mock.method(fs, "openSync", (p, flags, mode) => {
    if (wxiUnlinked2 && String(p).includes(`${rawName(id2)}.wxi-`) && flags === "wx") {
      throw Object.assign(new Error("recreate wxi EIO"), { code: "EIO" });
    }
    return origOpen(p, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    const cap2 = captureOwnedToolResult({ dir: dir2, root: h.root, toolCallId: id2, text: body2 });
    assert.equal(cap2.ok, false);
    assert.equal(cap2.retryable, true);
  } finally {
    linkM2.mock.restore();
    writeM2.mock.restore();
    unlinkM2.mock.restore();
    lstatM2.mock.restore();
    openM2.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(wxiUnlinked2, true);
  assert.equal(existsSync(raw2), true);
  assert.equal(readdirSync(dir2).some((n) => n.startsWith(`${rawName(id2)}.wxi-`)), false);
  const emptyReplay2 = captureOwnedToolResult({ dir: dir2, root: h.root, toolCallId: id2, text: "" });
  assert.equal(emptyReplay2.ok, false);
  assert.equal(emptyReplay2.reason, "duplicate-tool-call-id");
  const retry2 = captureOwnedToolResult({ dir: dir2, root: h.root, toolCallId: id2, text: body2 });
  assert.equal(retry2.ok, true);
  assert.equal(readRawToolResult({ dir: dir2, toolCallId: id2, tighten: false, includeText: true }).text, body2);

  // 3. P2 #2: discardShadowFiles SUCCEEDS in unlinking file, then lstatSync(file) throws EIO:
  //    writeShadowFileLocked MUST NOT register STRANDED_WXI for the freed inode AND MUST still clear .wx-*!
  const dir3 = join(h.root, "r31-post-unlink-lstat-eio");
  mkdirSync(dir3, { recursive: true, mode: 0o700 });
  const id3 = "r31-freed-inode";
  const body3 = "ROUND31_FREED_INODE_NO_LEAK\n".repeat(40);
  const raw3 = join(dir3, rawName(id3));
  const linkM3 = t.mock.method(fs, "linkSync", (src, dst) => {
    if (String(dst).includes("r31-post-unlink-lstat-eio")) throw Object.assign(new Error("no hardlinks"), { code: "ENOTSUP" });
    return origLink(src, dst);
  });
  let writeStage3 = 0;
  let freedInode3 = "";
  let rawUnlinked3 = false;
  let wxName3 = "";
  const openM3 = t.mock.method(fs, "openSync", (p, flags, mode) => {
    const fdRes = origOpen(p, flags, mode);
    if (String(p).includes(`${rawName(id3)}.wx-`) && flags === "wx") wxName3 = String(p);
    return fdRes;
  });
  const writeM3 = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof target === "number" && Buffer.isBuffer(data) && data.toString("utf8") === body3) {
      writeStage3 += 1;
      if (writeStage3 === 2) {
        freedInode3 = shadowFileIdentity(raw3);
        throw Object.assign(new Error("write EIO"), { code: "EIO" });
      }
    }
    return origWrite(target, data, ...rest);
  });
  const unlinkM3 = t.mock.method(fs, "unlinkSync", (p) => {
    const res = origUnlink(p);
    if (String(p).endsWith(rawName(id3))) rawUnlinked3 = true;
    return res;
  });
  const lstatM3 = t.mock.method(fs, "lstatSync", (p, opts) => {
    if (rawUnlinked3 && String(p).endsWith(rawName(id3))) {
      throw Object.assign(new Error("post-unlink file lstat EIO"), { code: "EIO" });
    }
    return origLstat(p, opts);
  });
  syncBuiltinESMExports();
  try {
    const cap3 = captureOwnedToolResult({ dir: dir3, root: h.root, toolCallId: id3, text: body3 });
    assert.equal(cap3.ok, false);
    assert.equal(cap3.retryable, true);
  } finally {
    linkM3.mock.restore();
    openM3.mock.restore();
    writeM3.mock.restore();
    unlinkM3.mock.restore();
    lstatM3.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(rawUnlinked3, true);
  assert.ok(freedInode3);
  assert.equal(existsSync(raw3), false, "file was unlinked by rollback");
  assert.equal(readdirSync(dir3).some((n) => n.startsWith(`${rawName(id3)}.wx`)), false, "fileUnlinked must allow .wx-* cleanup even when post-unlink lstatSync(file) throws EIO");
  // Extract token from wxName3 and confirm STRANDED_WXI has ZERO entry for freedInode3!
  const tokenMatch3 = /\.wx-\d+-(w[0-9a-f]{48})-/.exec(wxName3);
  assert.ok(tokenMatch3);
  const leaked3 = lookupStrandedWxi(raw3, freedInode3, [{
    path: wxName3,
    identity: "1:1:1",
    pid: process.pid,
    token: tokenMatch3[1],
    expectedInode: null,
    expectedBytes: null,
    expectedSha256: null,
  }]);
  assert.equal(leaked3.entries.length, 0, "must never register STRANDED_WXI for an already-unlinked freed inode");
});
