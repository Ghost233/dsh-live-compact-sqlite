import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createUserMessage, isAgentLoopRequest, LlmRuntime } from "@deepseek-ai/dsh-llm";
import { usesWindowPressure } from "../adapter.js";
import { fidelityContract, POLICY_PRIORS } from "../penro-policy.js";
import Engine, { isCheckpoint } from "../index.js";
import { setup, persist, outerCall } from "./helpers/hybrid.mjs";
import { DECISIONS_NAME, readCutStats, sessionDir, shadowAccessFuseBuffer, shadowDirectory } from "../shadow.js";
import { rawName } from "../raw.js";
import { archiveDelete, archiveList, archiveRead, archiveReady } from "../sqlite-archive.js";
import { isSqliteRawPath, openSqliteStore, sqliteCanonicalDir, sqliteDeleteRaw, sqliteReadRawByPath } from "../sqlite-store.js";

function archiveNames(dir) {
  return archiveReady(shadowDirectory())
    ? archiveList(dir).map((entry) => entry.name)
    : fs.readdirSync(dir);
}

function readArchiveText(dir, name) {
  const path = join(dir, name);
  return archiveReady(shadowDirectory())
    ? archiveRead(path).toString("utf8")
    : fs.readFileSync(path, "utf8");
}

function corruptArchive(dir, name) {
  if (archiveReady(shadowDirectory())) {
    const db = openSqliteStore(shadowDirectory(), { create: false });
    assert.equal(
      db.prepare("UPDATE archives SET body = zeroblob(length(body)) WHERE dir = ? AND name = ?")
        .run(sqliteCanonicalDir(dir), name).changes,
      1,
    );
  } else {
    fs.appendFileSync(join(dir, name), "!");
  }
}

function deleteArchive(dir, name) {
  const path = join(dir, name);
  if (archiveReady(shadowDirectory())) assert.ok(archiveDelete(path));
  else fs.unlinkSync(path);
}

function readDecisionRows(root = shadowDirectory()) {
  const path = join(root, DECISIONS_NAME);
  const text = archiveReady(root) ? archiveRead(path).toString("utf8") : fs.readFileSync(path, "utf8");
  return text.trim().split("\n").map(JSON.parse);
}

function fileBackend(t) {
  const previous = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "0";
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = previous;
  });
}

const block = (text) => ({ type: "text", text });
async function ingress(x, callId, text, name = "bash", extra = {}) {
  const exec = { agent: x.agent, name, arguments: { command: "pwd" }, callId, signal: x.signal, ...extra.exec };
  const result = { content: [block(text)], isError: false, ...extra.result };
  return await x.tools.ctx.waterfall("tools/post-execute", exec, result, async () => ({ kind: "accept" }));
}
const huge = "info ok\n".repeat(6300) + "Error: first diagnostic\n" + "tail stack\n".repeat(6500);

test("hybrid: separate engines admit one mid-turn maintenance per session step", async (t) => {
  const x = await setup(t);
  const otherScope = x.ctx.isolate("duplicate-maintenance");
  const other = new Engine(otherScope, { auto: false, retainTokens: 100 });
  await other.answeredRoute;
  other.engineFor = () => ({ engine: "cloud", source: "fixture" });
  x.engine.standDown = other.standDown = () => false;
  t.after(async () => otherScope.fiber.dispose());
  x.begin();
  let step = 0;
  while (x.meter.measure(x.session).totalTokens < 60000 && step < 48)
    x.round("concurrent" + step++);
  assert.ok(x.meter.measure(x.session).totalTokens >= 48000);
  x.agent.status = "running";
  x.agent.inbox = { nextStep: [], nextTurn: [] };
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const calls = [];
  x.engine.runDriverMaintenance = async (...args) => { calls.push("first"); entered(); await blocked; return false; };
  other.runDriverMaintenance = async () => { calls.push("other"); };
  const request = { agent: x.agent, signal: x.signal, turn: 1, step: step + 1, messages: [] };
  const revision = x.session.seq;
  const firstTask = x.engine.tryMidTurnCut(request, revision);
  try {
    await started;
    await other.tryMidTurnCut(request, revision);
    assert.deepEqual(calls, ["first"]);
  } finally {
    release();
    await firstTask;
  }
  await other.tryMidTurnCut(request, revision);
  assert.deepEqual(calls, ["first"], "a completed step cannot be scheduled twice");
  x.round("later-complete-step");
  await other.tryMidTurnCut({ ...request, step: step + 2 }, x.session.seq);
  assert.deepEqual(calls, ["first", "other"], "a later completed step remains eligible");
});

test("hybrid: ingress archives and decision scans stay off the Host thread", async t => {
  fileBackend(t);
  const x = await setup(t);
  x.begin();
  const read = fs.readdirSync;
  let scans = 0;
  const spy = t.mock.method(fs, "readdirSync", (path, ...args) => {
    if (path === shadowDirectory()) scans++;
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const result = await ingress(x, "worker", huge);
    assert.match(result.content[0].text, /shadow:ingress:worker/);
    // A subsequent duplicate is a FIFO barrier for the adopted preview’s decision and statistics.
    assert.equal((await ingress(x, "worker", huge)).content, undefined);
    assert.equal(scans, 0);
    const stats = readCutStats(shadowDirectory());
    assert.equal(stats.ingressOffloadCount, 1);
    assert.equal(stats.ingressSavedTokens, x.engine.stateFor(x.agent).ingressSavedTokens);
    const log = fs.readFileSync(join(shadowDirectory(), DECISIONS_NAME), "utf8");
    assert.equal(log.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.kind === "ingress-offload").length, 1);
    const page = await x.context({ action: "read", target: "ingress:worker#L6301-L6301" });
    assert.equal(page.lines[0].text, "Error: first diagnostic");
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("hybrid: worker ingress can fit above the cleanup target without reclaiming current raw", async t => {
  if (process.env.SPINE_TEST_SQLITE_ACTIVE !== "1") fileBackend(t);
  const { archive, loadArchive } = await import("../penro-vault.js");
  const { captureOwnedToolResult } = await import("../raw.js");
  const { listShadowEntries } = await import("../shadow.js");
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = "1000000";
  const x = await setup(t);
  x.begin();
  const root = shadowDirectory(), dir = sessionDir(root, x.session.id);
  const retired = { id: "retired" };
  const writer = { stateFor() {}, shadowProtection() { return {}; } };
  const old = archive(writer, { session: retired }, "ingress:old", "a".repeat(150000));
  fs.unlinkSync(join(sessionDir(root, retired.id), "owner"));
  archive(writer, x.agent, "ingress:keep", "b".repeat(550000));
  const raw = captureOwnedToolResult({ root, dir, toolCallId: "obsolete", text: "c".repeat(200000) });
  assert.ok(raw.ok);
  const sqlite = archiveReady(root);
  assert.equal(sqlite, process.env.SPINE_TEST_SQLITE_ACTIVE === "1");
  const readRaw = () => sqlite
    ? sqliteReadRawByPath(raw.path, { includeText: true })
    : { text: fs.readFileSync(raw.path, "utf8"), meta: fs.readFileSync(raw.path + ".meta.json", "utf8") };
  const original = readRaw();
  assert.equal(original.text, "c".repeat(200000));
  const used = () => listShadowEntries(root).reduce((n, file) => n + file.size, 0);
  const before = used();
  assert.ok(before > 900000 && before < 1000000);
  // Even after reclaiming the retired pair, this larger result would need
  // current raw. Refuse before deleting either member of the retired pair.
  assert.equal((await ingress(x, "too-big", "log\n".repeat(70000))).content, undefined);
  assert.equal(used(), before);
  assert.equal(loadArchive(retired, "ingress:old").text.length, 150000);
  // This one fits at ~96%. Chasing 80% would require a main-thread handoff
  // that an ingress write cannot perform.
  const body = "ok\n".repeat(70000);
  const result = await ingress(x, "fits", body);
  assert.match(result.content?.[0].text ?? "", /shadow:ingress:fits/);
  assert.equal((await ingress(x, "fits", body)).content, undefined); // FIFO barrier
  assert.ok(used() > 800000 && used() <= 1000000);
  for (const path of [old.file, old.meta]) {
    assert.equal(sqlite ? archiveRead(path) !== null : fs.existsSync(path), false);
  }
  assert.equal(loadArchive(x.session, "ingress:fits").text, body);
  assert.equal(loadArchive(x.session, "ingress:keep").text.length, 550000);
  assert.deepEqual(readRaw(), original);
  assert.equal(readCutStats(root).ingressOffloadCount, 1);
});

test("hybrid: unacknowledged or stale ingress never publishes or charges savings", async t => {
  const x = await setup(t);
  x.begin();
  const engine = x.engine, state = engine.stateFor(x.agent);
  const save = engine.saveIngressAsync.bind(engine);
  const abort = new AbortController();
  let afterSave;
  const fuse = new Int32Array(shadowAccessFuseBuffer());
  const original = x.agent.ctx;
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  const root = shadowDirectory();
  let receipts = 0;
  t.mock.method(engine, "saveIngressAsync", async (...args) => {
    const receipt = await save(...args);
    if (receipt) receipts++;
    afterSave();
    return receipt;
  });
  const cases = [
    ["truncate", () => {
      const dir = sessionDir(root, x.session.id);
      const name = fs.readdirSync(dir).find(n => n.startsWith("ingress-") && n.endsWith(".raw"));
      assert.ok(name);
      fs.truncateSync(join(dir, name), 0);
    }],
    ["abort", () => abort.abort()],
    ["freeze", () => { state.frozen = true; }],
    ["disable", () => { engine.liveConfig = { ingressOffload: false }; }],
    ["owner", () => { x.agent.ctx = { get: () => ({}) }; }],
    ["session", () => { x.agent.session = { id: x.session.id }; }],
    ["limit", () => { process.env.SPINE_SHADOW_MAX_BYTES = "4096"; }],
    ["root", () => { process.env.SPINE_SHADOW_DIR = join(root, "other"); }],
    ["lost", () => { throw Object.assign(Error("lost receipt"), { code: "ESHADOWWORKER" }); }],
    ["fuse", () => { Atomics.store(fuse, 0, 1); }],
  ];
  for (const [id, change] of cases) {
    afterSave = change;
    try {
      const extra = id === "abort" ? { exec: { signal: abort.signal } } : {};
      assert.equal((await ingress(x, id, huge, "bash", extra)).content, undefined, id);
      assert.equal(state.penro.pending.size, 0, id);
      assert.equal(state.ingressOffloadCount ?? 0, 0, id);
      assert.equal(readCutStats(root).ingressOffloadCount ?? 0, 0, id);
      assert.equal(engine.inflightSessionSaves.size, 0, id);
    } finally {
      x.agent.ctx = original;
      x.agent.session = x.session;
      process.env.SPINE_SHADOW_DIR = root;
      if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
      else process.env.SPINE_SHADOW_MAX_BYTES = previous;
      state.frozen = false;
      engine.liveConfig = {};
      if (id === "fuse") Atomics.store(fuse, 0, 0);
    }
  }
  assert.equal(receipts, cases.length);
  assert.equal(fs.existsSync(join(root, DECISIONS_NAME)), false);
});

for (const race of ["owner", "fuse", "session", "abort", "freeze", "disable"]) {
  test("hybrid: stale ingress during delayed metrics retains original output: " + race, async t => {
    const x = await setup(t);
    x.begin();
    const { engine, agent } = x, state = engine.stateFor(agent);
    const root = shadowDirectory(), fuse = new Int32Array(shadowAccessFuseBuffer());
    const ctx = agent.ctx, config = engine.liveConfig, abort = new AbortController();
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const save = engine.saveIngressAsync.bind(engine);
    t.mock.method(engine, "saveIngressAsync", async (...args) => {
      const receipt = await save(...args);
      return { ...receipt, async record(details) {
        const result = await receipt.record(details);
        ready.resolve();
        await release.promise;
        return result;
      } };
    });
    const result = { content: [block(huge)], isError: false };
    const original = { kind: "accept" };
    const hook = x.tools.ctx.waterfall("tools/post-execute", {
      agent, callId: race, name: "bash", arguments: { command: "pwd" }, signal: abort.signal,
    }, result, () => original);
    try {
      await Promise.race([ready.promise, hook.then(() => assert.fail("metrics were never awaited"))]);
      assert.equal(state.penro.pending.size, 0);
      assert.equal(state.ingressOffloadCount ?? 0, 0);
      assert.equal(fs.existsSync(join(root, DECISIONS_NAME)), false);
      switch (race) {
        case "owner": agent.ctx = { get: () => ({}) }; break;
        case "fuse": Atomics.store(fuse, 0, 1); break;
        case "session": agent.session = { id: x.session.id }; break;
        case "abort": abort.abort(); break;
        case "freeze": state.frozen = true; break;
        case "disable": engine.liveConfig = { ingressOffload: false }; break;
      }
      release.resolve();
      const decision = await hook;
      assert.equal(decision.content, undefined);
      assert.equal(decision, original);
      assert.deepEqual(result.content, [block(huge)]);
      assert.equal(state.ingressOffloadCount ?? 0, 0);
      assert.equal(state.ingressSavedTokens ?? 0, 0);
      assert.equal(state.penro.pending.size, 0);
    } finally {
      release.resolve();
      agent.ctx = ctx;
      agent.session = x.session;
      state.frozen = false;
      engine.liveConfig = config;
      if (race === "fuse") Atomics.store(fuse, 0, 0);
    }
    assert.equal(readCutStats(root).ingressOffloadCount ?? 0, 0);
    assert.equal(fs.existsSync(join(root, DECISIONS_NAME)), false);
  });
}

test("decision capacity: a recovered fence keeps recording even when session archives cannot rotate", async t => {
  const x = await setup(t);
  const root = shadowDirectory(), dir = sessionDir(root, x.session.id);
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (previous == null) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = "4096";
  fs.mkdirSync(dir, { recursive: true });
  const archive = join(dir, "cut-1-aaaaaaaa.txt");
  fs.writeFileSync(archive, "x".repeat(4600));
  const pid = 190000001, kill = process.kill;
  t.mock.method(process, "kill", (id, signal) => {
    if (id === pid && signal === 0) throw Object.assign(new Error("fixture dead owner"), { code: "ESRCH" });
    return kill.call(process, id, signal);
  });
  const lock = join(root, ".spine-rotation.lock");
  const holder = JSON.stringify({ v: 1, pid, id: "f".repeat(48) }) + "\n";
  fs.writeFileSync(lock, holder);
  const warnings = [], state = x.engine.stateFor(x.agent);
  x.ctx.logger.warn = message => warnings.push(message);
  const write = () => x.engine.recordDecision(state, { phase: "engine", detail: "private-fixture" });
  for (let i = 0; i < 3; i++) assert.equal(write(), true);
  assert.equal(warnings.length, 0);
  assert.equal(readDecisionRows(root).length, 3);
  assert.equal(fs.readFileSync(archive, "utf8"), "x".repeat(4600));
  assert.equal(fs.readFileSync(lock, "utf8"), holder);
  const oversized = () => x.engine.recordDecision(state, { detail: "x".repeat(1024 * 1024) });
  assert.equal(oversized(), false);
  assert.equal(oversized(), false);
  assert.equal(warnings.length, 1);
  assert.equal(write(), true);
  assert.equal(write(), true);
  assert.equal(oversized(), false);
  assert.equal(warnings.length, 2);
  const log = fs.readFileSync(join(root, "spine-maintenance.jsonl"), "utf8");
  const events = log.trim().split("\n").map(JSON.parse).filter(r => r.phase === "decision-log");
  assert.deepEqual(events.map(r => r.result), ["blocked", "resumed", "blocked"]);
  assert.ok(events[0].incomingBytes > events[0].cap);
  assert.equal(events[0].cap, 1024 * 1024);
  assert.doesNotMatch(warnings.join("") + log, /private-fixture|ffffffffffff/);
});

test("decision capacity: a failed worker metric cannot be mistaken for a successful write", async t => {
  const x = await setup(t);
  x.begin();
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (previous == null) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = "4096";
  const warnings = [];
  x.ctx.logger.warn = message => warnings.push(message);
  const receipt = await x.engine.saveIngressAsync(x.agent, { target: "ingress:test", body: "fixture", extra: {} });
  assert.ok(receipt?.current());
  const commit = receipt.record({ phase: "engine", ingressSavedTokens: 2, payload: "x".repeat(1024 * 1024) });
  await commit();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /decision-capacity/);
  assert.doesNotMatch(warnings[0], /xxx/);
  assert.ok(receipt.current());
});

test("hybrid: immediate raw capture retains the adopted preview before metrics rotate the root", async t => {
  const x = await setup(t);
  x.begin();
  const preview = (await ingress(x, "capture", huge)).content[0].text;
  const event = x.round("capture", preview);
  const record = x.engine.captureOne(x.session, event);
  assert.equal(record.ok, true);
  assert.equal(isSqliteRawPath(record.path) ? sqliteReadRawByPath(record.path, { includeText: true }).text : fs.readFileSync(record.path, "utf8"), preview);
  await x.engine.flushPendingCaptures(x.session);
  assert.equal(readCutStats(shadowDirectory()).ingressOffloadCount, 1);
});

test("hybrid: adopted ingress metrics fence other sessions sharing the shadow root", async t => {
  const parent = await setup(t);
  parent.begin();
  const child = await setup(t, { localCut: false }, undefined, shadowDirectory());
  child.begin();
  child.notice();
  const execute = t.mock.method(child.controller(), "execute");
  const release = Promise.withResolvers();
  const save = parent.engine.saveIngressAsync.bind(parent.engine);
  t.mock.method(parent.engine, "saveIngressAsync", async (...args) => {
    const receipt = await save(...args);
    return { ...receipt, async record(details) {
      const commit = await receipt.record(details);
      return async () => {
        await commit();
        await release.promise;
      };
    } };
  });
  let find;
  try {
    assert.ok((await ingress(parent, "shared", huge)).content);
    find = child.context({ action: "find", queries: ["evidence"] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(execute.mock.callCount(), 0, "the parent still owns the rotation window");
  } finally {
    release.resolve();
    await find;
  }
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(readCutStats(shadowDirectory()).ingressOffloadCount, 1);
});

test("hybrid: a warm ingress worker cannot use a stale larger capacity", async t => {
  const x = await setup(t);
  x.begin();
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  try {
    assert.ok((await ingress(x, "initial", huge)).content);
    process.env.SPINE_SHADOW_MAX_BYTES = "4096";
    assert.equal((await ingress(x, "too-big", huge)).content, undefined);
    assert.equal(x.engine.stateFor(x.agent).ingressOffloadCount, 1);
  } finally {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  }
});

test("JSON samples accept nested commas, escaped quotes, empty and singleton arrays", async () => {
  const { jsonArrayEdges, jsonSample } = await import("../penro-structure-view.js");
  assert.equal(jsonArrayEdges("[ ]", 0), "JSON array (0)");
  for (const field of ["a,]", 'a",[,]', "a\\", "🌉"]) {
    const head = JSON.stringify({ field, points: [[1, 2], [3, 4]] });
    const tail = "[1.200e3, -0]";
    assert.ok(jsonArrayEdges(`[ ${head} ]`, 1).endsWith("Last: " + head));
    assert.equal(jsonArrayEdges(` [ ${head},null,${tail} ] `, 3),
      `JSON array (3)\nFirst: ${head}\nLast: ${tail}`);
  }
  const clipped = jsonSample(JSON.stringify({ id: "x".repeat(1000000) }), 500);
  assert.equal(clipped, '{"id": … [partial]');
});

test("ingress JSON samples preserve numeric lexemes, duplicate keys and string escapes", async t => {
  const x = await setup(t);
  x.begin();
  const first = '{"part":"base","id":9007199254740993,"y":0.123456789012345678901,"n":-0,"scale":1e400}';
  const last = '{"z":3.50e-5,"z":1.00,"nested":["],{",{"unit":"\\u006dm"}]}';
  const raw = `[ ${first},\n${' {"part":"rail"},'.repeat(4000)}\n ${last} ]`;
  const view = (await ingress(x, "digits", raw)).content[0].text;
  assert.ok(view.includes("First: " + first));
  assert.ok(view.includes("Last: " + last));
  assert.ok(view.includes("JSON array (4002)"));
  const page = await x.context({ action: "read", target: "ingress:digits#L3" });
  assert.equal(page.lines[0].text, " " + last + " ]");
});

test("ingress JSON clipping never invents a shorter number or splits a string", async t => {
  const x = await setup(t);
  x.begin();
  const edge = limit => '{"a":"' + "x".repeat(limit - 20) + ',]","value":9007199254740993}';
  const entry = n => edge(n) + "\n";
  const block = '{"part":"rail"}';
  for (const [id, raw] of [
    ["arr", `[${edge(500)},${(block + ",").repeat(4000)}${edge(500)}]`],
    ["obj", edge(1000).slice(0, -1) + ',"rest":"' + "r".repeat(110000) + '"}'],
    ["nd", entry(700) + (block + "\n").repeat(4000) + edge(700)],
  ]) {
    const preview = (await ingress(x, id, raw)).content[0].text;
    assert.match(preview, /partial/i, id);
    assert.doesNotMatch(preview, /"value":9/, id);
    assert.ok(preview.isWellFormed());
  }
  const quoted = JSON.stringify("🚀".repeat(500));
  const text = `[${quoted},${(block + ",").repeat(4000)}-0]`;
  const view = (await ingress(x, "quoted", text)).content[0].text;
  assert.ok(view.isWellFormed());
  assert.ok(view.includes("Last: -0"));
});

test("hybrid: ingress is reversible, session scoped, and fails open", async (t) => {
  const x = await setup(t);
  x.begin();
  const n = x.session.seq;
  assert.equal(x.tool().isConcurrencySafe({}), false);
  assert.equal((await ingress(x, "small", "OK")).content, undefined);
  for (const name of ["write", "edit", "todo_write", "subagent_run", "job_kill", "job_list", "live_compact_context", "str_replace_editor"])
    assert.equal((await ingress(x, "omit", huge, name)).content, undefined);
  const picture = { type: "image", data: "untouched" };
  const output = await ingress(x, "job", huge, "shell", {
    result: { content: [block(huge), picture], isError: true },
  });
  assert.ok(output.content, "expected preview");
  assert.equal(output.content[1], picture);
  assert.match(output.content[0].text, /first error @ line 6301/);
  assert.match(output.content[0].text, /\[shadow:ingress:job\]/);
  assert.equal(x.session.seq, n);
  const c = x.controller(),
    prior = c.policy.getOffloadPrior();
  const read = (target) => x.context({ action: "read", target });
  const page = await read("ingress:job#L6301-L6302");
  assert.equal(page.lines[0].text, "Error: first diagnostic");
  assert.ok(c.policy.getOffloadPrior() > prior);
  assert.equal(
    (await x.context({ action: "read", target: "ingress:job", query: "diagnostic" })).lines[0].line,
    6301,
  );
  for (const id of ["../job", "ingress:../job", "ingress:job/../x", "ingress:unregistered", "C:\\temp"])
    await assert.rejects(read(id));
  await assert.rejects(
    x.context({ action: "read", target: "ingress:job" }, { agent: { ...x.agent, session: { id: "other" } } }),
  );
  for (const [id, text, re] of [
    ["json", JSON.stringify({ data: huge }), /JSON object keys: data/],
    ["ndjson", '{"foo":"widget"}\n'.repeat(6000), /NDJSON .*keys: foo/],
  ]) {
    assert.match((await ingress(x, id, text)).content[0].text, re);
  }
  const root = shadowDirectory(),
    dir = sessionDir(root, x.session.id);
  const rawNameMatch = archiveNames(dir).find((s) => s.endsWith(".raw") && readArchiveText(dir, s) === huge);
  assert.ok(rawNameMatch);
  if (archiveReady(root)) {
    corruptArchive(dir, rawNameMatch);
    await assert.rejects(read("ingress:job"));
  } else if (process.platform !== "win32") {
    const raw = join(dir, rawNameMatch);
    assert.equal(fs.statSync(raw).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    fs.renameSync(raw, raw + ".orig");
    fs.symlinkSync(raw + ".orig", raw);
    await assert.rejects(read("ingress:job"));
  }
  fs.writeFileSync(join(x.root, "blocked"), "no directory");
  process.env.SPINE_SHADOW_DIR = join(x.root, "blocked");
  assert.equal((await ingress(x, "blocked", huge)).content, undefined);
  process.env.SPINE_SHADOW_DIR = root;
  assert.equal(x.engine.stateFor(x.agent).ingressOffloadCount, 3);
});

async function forkFixture(t, x, id, origin = "rewind", at = x.session.seq - 1) {
  const { buildForkCreation } = await import("@deepseek-ai/dsh-session-data");
  const fork = buildForkCreation(x.session, id, {
    at, meta: origin ? { origin, parentSession: x.session.id } : {},
  });
  const child = await setup(t, { localCut: false }, {
    header: fork.header, events: fork.options.seed, inheritedEventCount: fork.options.inheritedEventCount,
  }, shadowDirectory());
  const service = child.engine.hostService.bind(child.engine);
  const source = x.session;
  child.engine.hostService = (key) => {
    if (key === "sessions") return { get: (sid) => sid === source.id ? source : undefined, list: () => [source] };
    return service(key);
  };
  return child;
}

test("#203: retry verified raw recall after transient ancestor churn, never return an unstable read", {
  skip: process.platform === "linux" && "Linux reads through a pinned directory descriptor",
}, async t => {
  fileBackend(t);
  const x = await setup(t);
  if (x.engine.answeredRoute == null) return t.skip("requires V4 fork data");
  x.begin();
  x.round("ordinary", "verified result");
  x.end();
  x.capture();
  const child = await forkFixture(t, x, "read-after-churn");
  const read = () => child.context({ action: "read", target: "ordinary" });
  const root = shadowDirectory();
  const raw = join(sessionDir(root, x.session.id), rawName("ordinary"));
  const outer = fs.realpathSync.native(x.root);
  const { openSync, statSync, lstatSync } = fs;
  const shared = statSync(tmpdir(), { bigint: true });
  let opens = 0, changed = outer, until = 2;
  const open = t.mock.method(fs, "openSync", (path, ...args) => {
    if (path === raw) opens++;
    return openSync(path, ...args);
  });
  // Other test processes create siblings in the shared temp directory. Pin
  // just its timestamp (including aliases), so the third snapshot is stable.
  const clock = original => (path, options) => {
    const info = original(path, options);
    if (info?.dev === shared.dev && info.ino === shared.ino) info.ctimeNs = shared.ctimeNs;
    if (path === changed && options?.bigint) info.ctimeNs += BigInt(Math.min(opens, until));
    return info;
  };
  const stat = t.mock.method(fs, "statSync", clock(statSync));
  const lstat = t.mock.method(fs, "lstatSync", clock(lstatSync));
  syncBuiltinESMExports();
  try {
    assert.equal((await read()).lines[0].text, "verified result");
    assert.equal(opens, 3);
    opens = 0;
    until = Infinity;
    await assert.rejects(read(), /Inherited archive unavailable/);
    assert.equal(opens, 3, "persistent churn must stop");
    opens = 0;
    changed = fs.realpathSync.native(root);
    await assert.rejects(read(), /Inherited archive unavailable/);
    assert.equal(opens, 1, "never retry a change to the shadow root");
    opens = 0;
    changed = outer;
    until = 2;
    fs.writeFileSync(raw, "corrupt result");
    await assert.rejects(read(), /Inherited archive unavailable/);
    assert.equal(opens, 1, "a bad hash is not a timestamp-only conflict");
  } finally {
    open.mock.restore();
    stat.mock.restore();
    lstat.mock.restore();
    syncBuiltinESMExports();
  }
});

test("V4: inherited archives require the exact seeded event and stop at the fork boundary", async (t) => {
  const x = await setup(t);
  if (x.engine.answeredRoute == null) return t.skip("requires V4 fork data");
  x.begin();
  const id = "call_owned|fc_part";
  const preview = (await ingress(x, id, huge)).content[0].text;
  const seededResult = x.round(id, preview);
  x.round("ordinary", "exact visible result");
  x.end();
  x.capture();
  const boundary = x.session.seq - 1;
  x.begin();
  const later = (await ingress(x, "later", huge + "AFTER_BOUNDARY")).content[0].text;
  x.round("later", later);
  x.end();
  const child = await forkFixture(t, x, "rewind-owner", "rewind", boundary);
  const read = (target) => child.context({ action: "read", target });
  assert.equal((await read(`ingress:${id}#L6301`)).lines[0].text, "Error: first diagnostic");
  assert.equal((await read(id + "#L6301")).lines[0].text, "Error: first diagnostic");
  assert.equal((await read("ordinary")).lines[0].text, "exact visible result");
  child.begin("[shadow:ingress:later]");
  child.round("example", later);
  await assert.rejects(read("ingress:later"));
  await assert.rejects(read("later"));
  await assert.rejects(read(`ingress:${id}:catalog`));
  const plain = await forkFixture(t, x, "ordinary-fork", null, boundary);
  const page = await plain.context({ action: "read", target: `ingress:${id}#L6301` });
  assert.equal(page.lines[0].text, "Error: first diagnostic");
  const available = plain.engine.hostService.bind(plain.engine);
  plain.engine.hostService = (name) => name === "sessions" ? { list: () => [] } : available(name);
  await assert.rejects(plain.context({ action: "read", target: id }), /Inherited archive unavailable/);
  const service = child.engine.hostService.bind(child.engine);
  const storage = await persist(x);
  const reader = await storage.backend().open(x.session.id, "read");
  let restored;
  try { restored = (await reader.read()).events; } finally { await reader.close(); }
  const opens = [];
  child.engine.hostService = (name) => name === "sessions" ? { get: () => undefined } :
    name === "sessionData" ? { open: async (sid, options) => {
      opens.push([sid, options.mode]);
      return { header: x.session.header, inheritedEventCount: 0, seq: restored.length,
        readEvents: async (from, to) => restored.slice(from, to) };
    } } : service(name);
  assert.equal((await read(id + "#L6301")).lines[0].text, "Error: first diagnostic");
  assert.deepEqual(opens, [[x.session.id, "read"]]);
  child.engine.hostService = (name) => name === "sessions" ? { get: () => ({
    header: x.session.header, inheritedEventCount: 0,
    readEvents: async (from, to) => (await x.session.readEvents(from, to)).map((e) => ({ ...e, time: e.time + 1 })),
  }) } : service(name);
  await assert.rejects(read(id));
  child.engine.hostService = service;
  child.end();
  const grandchild = await forkFixture(t, child, "rewind-twice");
  const chain = new Map([[child.session.id, child.session], [x.session.id, x.session]]);
  grandchild.engine.hostService = (key) => key === "sessions" ? { get: (sid) => chain.get(sid) } : service(key);
  assert.equal((await grandchild.context({ action: "read", target: id + "#L6301" })).lines[0].text, "Error: first diagnostic");
  const subagent = await forkFixture(t, x, "subagent-copy", "subagent", boundary);
  await assert.rejects(subagent.context({ action: "read", target: id }), /Inherited archive unavailable/);
  const reused = await forkFixture(t, x, "fork-reused", "rewind", boundary);
  reused.begin();
  const local = reused.round(id, "A different child result");
  const bySeq = (seq) => reused.context({ action: "read", target: id + "#S" + seq + "#L1" });
  assert.equal((await bySeq(local.seq)).lines[0].text, "A different child result");
  assert.equal((await bySeq(seededResult.seq)).lines[0].text, "info ok");
  assert.equal((await read(id + "#S" + seededResult.seq + "#L6301")).lines[0].text, "Error: first diagnostic");
  await assert.rejects(bySeq(local.seq + 1));
  await assert.rejects(read("ingress:" + id + "#S" + seededResult.seq));
  await assert.rejects(read(id + "#S" + Number.MAX_SAFE_INTEGER + "0"));
  await assert.rejects(reused.context({ action: "read", target: id }), /Inherited archive unavailable/);
  const dir = sessionDir(shadowDirectory(), x.session.id);
  const file = archiveNames(dir).find((s) => s.startsWith("ingress-") && s.endsWith(".raw") && readArchiveText(dir, s) === huge);
  assert.ok(file);
  corruptArchive(dir, file);
  await assert.rejects(read(`ingress:${id}`), /Inherited archive unavailable/);
  deleteArchive(dir, file.replace(/.raw$/, ".json"));
  await assert.rejects(read(id), /Inherited archive unavailable/);
});

test("#223: inherited pages reuse positions, not source validation or child-local ambiguity", async t => {
  const x = await setup(t, { localCut: false });
  if (x.engine.answeredRoute == null) return t.skip("requires V4 fork data");
  x.begin();
  const id = "paged";
  const text = "first\nsecond\nthird\n" + huge;
  const original = x.round(id, (await ingress(x, id, text)).content[0].text);
  for (let i = 0; i < 120; i++) x.round("padding-" + i, "ok");
  x.end();
  const child = await forkFixture(t, x, "paged-child");
  const page = target => child.context({ action: "read", target });
  const calls = [];
  const read = child.session.readEvents.bind(child.session);
  const limit = child.session.inheritedEventCount;
  let tamper;
  const abort = new AbortController();
  t.mock.method(child.session, "readEvents", async (start, end) => {
    calls.push([start, end]);
    const events = await read(start, end);
    if (start > 0 && !abort.signal.aborted) abort.abort();
    return events.map(event => event.seq === tamper ? { ...event, type: "changed" } : event);
  });
  const parent = t.mock.method(x.session, "readEvents");
  const { inheritedSource } = await import("../penro-inheritance.js");
  await assert.rejects(inheritedSource(child.engine, child.session, id, abort.signal), { name: "AbortError" });
  calls.length = 0;
  assert.equal((await page(id + "#L1")).lines[0].text, "first");
  assert.ok(calls.length && calls.every(([a, b]) => b - a < limit), "bounded cold scan");
  assert.equal(calls[0][0], 0, "an aborted scan must not publish a partial cursor");
  calls.length = 0;
  assert.equal((await page("ingress:" + id + "#L2")).lines[0].text, "second");
  assert.equal((await page(id + "#L3")).lines[0].text, "third");
  assert.ok(calls.reduce((n, [a, b]) => n + b - a, 0) <= 6, "only evidence is re-read");
  assert.equal(parent.mock.callCount(), 3, "never cache the source check");
  for (tamper of [original.seq, limit]) await assert.rejects(page(id), /Inherited archive unavailable/);
  tamper = undefined;
  calls.length = 0;
  const before = child.session.seq;
  child.begin();
  child.round("other", "unrelated");
  assert.equal((await page(id + "#L2")).lines[0].text, "second");
  assert.ok(calls.reduce((n, [a, b]) => n + b - a, 0) <= child.session.seq - before + 3);
  const local = child.round(id, "local");
  await assert.rejects(page(id), /Inherited archive unavailable/);
  assert.equal((await page(id + "#S" + local.seq)).lines[0].text, "local");
  assert.equal((await page(id + "#S" + original.seq)).lines[0].text, "first");
});

test("#204: a missing inherited raw denies recall without disabling other sessions", async t => {
  const x = await setup(t);
  if (x.engine.answeredRoute == null) return t.skip("requires V4 fork data");
  const { captureOwnedToolResult, rawName } = await import("../raw.js");
  const { shadowAccessFused } = await import("../shadow.js");
  x.begin();
  x.round("retired", "visible but not a backup");
  x.end();
  x.capture();
  const child = await forkFixture(t, x, "missing-parent-raw");
  const root = shadowDirectory();
  const raw = join(sessionDir(root, x.session.id), rawName("retired"));
  if (isSqliteRawPath(raw)) assert.ok(sqliteDeleteRaw(raw));
  else fs.unlinkSync(raw);
  assert.equal(shadowAccessFused(), false);
  await assert.rejects(child.context({ action: "read", target: "retired" }), /Inherited archive unavailable/);
  assert.equal(fs.existsSync(raw), false, "never reconstruct from visible text");
  assert.equal(shadowAccessFused(), false);
  const saved = captureOwnedToolResult({ root, dir: sessionDir(root, "unrelated"), toolCallId: "new", text: "other result" });
  assert.equal(saved.ok, true);
});

test("V4: inherited folds and catalogs remain navigable after a child refold", async (t) => {
  const x = await setup(t, { localCut: false });
  if (x.engine.answeredRoute == null) return t.skip("requires V4 fork data");
  x.begin();
  for (let i = 0; i < 12; i++) x.round("work" + i, "seed evidence " + i + "\n" + "ok evidence\n".repeat(1700));
  x.end();
  x.begin("next phase");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "protected");
  x.notice({ contextWindow: 40000 });
  const { matches } = await x.context({ action: "find", queries: ["seed evidence"] });
  const outer = outerCall(x);
  const { folded } = await x.context({ action: "fold", changes: [
    { start_id: matches[0].id, end_id: matches[5].id, text: "Decision A. " + "evidence ".repeat(650) },
    { start_id: matches[6].id, end_id: matches[11].id, text: "Decision B. " + "details ".repeat(650) },
  ] }, outer.exec);
  outer.finish();
  x.end();
  const child = await forkFixture(t, x, "child-stage", "side");
  const read = (target) => child.context({ action: "read", target });
  assert.ok((await read("fold:index")).lines.some((line) => line.text.endsWith(folded[0] + ":catalog")));
  for (const target of [folded[0], folded[0] + ":catalog"])
    assert.deepEqual(await read(target), await x.context({ action: "read", target }));
  child.begin("continue");
  for (let i = 0; i < 3; i++) child.round("new" + i, "protected");
  child.notice({ contextWindow: 1500 });
  const { matches: [a, b] } = await child.context({ action: "find", queries: ["Decision A", "Decision B"] });
  const next = outerCall(child);
  const nested = await child.context({ action: "replace", changes: [
    { start_id: a.id, end_id: b.id, text: "Combined decisions." },
  ] }, next.exec);
  next.finish();
  assert.ok((await read(nested.folded[0] + ":catalog")).lines.some((l) => l.text.endsWith(folded[0] + ":catalog")));
  assert.deepEqual(await read(folded[1]), await x.context({ action: "read", target: folded[1] }));
  await assert.rejects(x.context({ action: "read", target: nested.folded[0] }));
});

async function officialForkFixture(t) {
  const x = await setup(t, { localCut: false });
  if (x.engine.answeredRoute == null) return;
  x.llm.stream = async function* () {
    yield { type: "text-delta", index: 0, text: "Reviewed the report." };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const e = x.engine;
  e.listedProviders = () => [{ id: "fixture", visibleModels: ["gpt-5.4"], baseURL: "https://offline.invalid" }];
  e.providerLayers = e.configurableProviders = e.catalogProviders = () => [];
  e.profilePatchText = () => "";
  x.begin();
  x.round("early", "before the fork");
  x.end();
  const before = x.session.seq - 1;
  x.begin("check codes");
  const from = x.session.surface.nodes.length;
  const { seq: end } = x.round("report", "codebook-207\n" + "report line\n".repeat(1200));
  const start = x.session.surface.nodes[from];
  x.round("keep", "latest");
  x.end();
  x.begin("continue");
  await e.compactRegion(start, end, x.agent, x.signal);
  x.end();
  const summary = x.session.snapshotEvents().find(event => event.type === "compaction/summary");
  const target = /shadow:(official:[0-9]+-[a-f0-9]{8})/.exec(summary.data.summary.at(-1).text)[1];
  return { x, before, summary, target };
}

test("#207: an inherited official checkpoint reads only its verified source archive", async t => {
  const fixture = await officialForkFixture(t);
  if (!fixture) return t.skip("requires V4 fork data");
  const { x, before, summary, target } = fixture;
  const read = owner => owner.context({ action: "read", target, query: "codebook-207" });
  const parent = await read(x);
  assert.equal(parent.lines.length, 1);
  const child = await forkFixture(t, x, "official-child");
  assert.ok((await child.context({ action: "read", target: "fold:index" })).lines.some(l => l.text.endsWith(target)));
  assert.deepEqual(await read(child), parent);
  const line = parent.lines[0].line;
  const page = await child.context({ action: "read", target: `${target}#L${line}` });
  assert.deepEqual(page.lines, parent.lines);
  const plain = await forkFixture(t, x, "official-plain", null);
  assert.deepEqual(await read(plain), parent);
  const service = plain.engine.hostService.bind(plain.engine);
  plain.engine.hostService = key => key === "sessions" ? { list: () => [x.session, x.session] } : service(key);
  await assert.rejects(read(plain));
  const early = await forkFixture(t, x, "official-earlier", "rewind", before);
  early.begin(`[shadow:${target}]`);
  await assert.rejects(read(early));
  await assert.rejects(read(await forkFixture(t, x, "official-subagent", "subagent")));

  child.end();
  const nested = await forkFixture(t, child, "official-side", "side");
  const chain = new Map([[child.session.id, child.session], [x.session.id, x.session]]);
  const host = nested.engine.hostService.bind(nested.engine);
  nested.engine.hostService = key => key === "sessions" ? { get: id => chain.get(id) } : host(key);
  assert.deepEqual(await read(nested), parent);
  const source = child.engine.hostService.bind(child.engine);
  const storage = await persist(x);
  const reader = await storage.backend().open(x.session.id, "read");
  let restored;
  try { restored = (await reader.read()).events; } finally { await reader.close(); }
  child.engine.hostService = key => key === "sessions" ? { get: () => undefined } :
    key === "sessionData" ? { open: async (id, { mode }) => {
      assert.equal(id, x.session.id);
      assert.equal(mode, "read");
      return { header: x.session.header, inheritedEventCount: 0, seq: restored.length,
        readEvents: async (from, to) => restored.slice(from, to) };
    } } : source(key);
  assert.deepEqual(await read(child), parent);
  for (const seq of [summary.seq, summary.seq + 1]) {
    child.engine.hostService = key => key === "sessions" ? { get: () => ({
      header: x.session.header, inheritedEventCount: 0, seq: x.session.seq,
      readEvents: async (from, to) => (await x.session.readEvents(from, to)).map(event =>
        event.seq === seq ? { ...event, time: event.time + 1 } : event),
    }) } : source(key);
    await assert.rejects(read(child), /Inherited archive unavailable/);
  }
  child.engine.hostService = source;
  deleteArchive(sessionDir(shadowDirectory(), x.session.id), target.replace(":", "-") + ".txt");
  await assert.rejects(read(child), /Inherited archive unavailable/);
});

async function evidenceFixture(t, { cut = false, preset = "latest", second = false, repeat = false, mention = false } = {}) {
  const x = await setup(t, { penroPreset: preset, localCut: cut, bigGate: 200000 });
  const query = "base-anchor-479";
  const target = "ingress:geometry";
  const value = `{"part":"${query}","y":-12.875,"id":9007199254740993}`;
  const rails = '{"part":"rail","y":0.125,"id":11},'.repeat(1050);
  // Exercise pre-existing, non-tabular snapshots through the same verified read path.
  const raw = `Geometry output: [${rails}${value},${repeat ? value + "," : ""}${rails}{}]`;
  x.begin("build a tower");
  if (cut) for (let i = 0; i < 7; i++) x.round("before" + i);
  const preview = (await ingress(x, "geometry", raw)).content[0].text;
  const source = x.round("geometry", preview);
  if (second) {
    const other = second === "unrelated" ? raw.replace(query, "spare-base-295") : raw;
    x.round("other", (await ingress(x, "other", other)).content[0].text);
  }
  if (cut) {
    for (let i = 0; i < 7; i++) x.round("after" + i);
    x.end();
    x.capture();
    observeUsage(x, { inputTokens: 97000 });
    x.notice({ contextWindow: 20000 });
    await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  } else {
    x.round("work", (mention ? `Checked ${query} before continuing.\n` : "") + "PTC evidence\n".repeat(8000));
    x.end();
    x.begin("next phase");
    x.notice({ contextWindow: 12000 });
    const ids = [...x.controller().grant.spans.keys()];
    const outer = outerCall(x);
    await x.context({ action: "fold", changes: [{ start_id: ids[0], end_id: ids.at(-1),
      text: "Built the structure. [shadow:ingress:forged]" }] }, outer.exec);
    outer.finish();
  }
  const card = x.session.snapshotEvents().find(e => e.type === "user/message" && e.sourceEventSeqs?.includes(source.seq));
  const key = (cut ? "cut:" : "fold:") + card.data.source.compactionId;
  const read = (args = {}) => x.context({ action: "read", target: key, query, ...args });
  return { x, read, key, query, raw, value, source, target, card };
}

for (const cut of [true, false]) test(`default linked evidence: exact ${cut ? "cut" : "fold"} source after a miss`, async t => {
  const { x, read, key, query, raw, value, source, target, card } = await evidenceFixture(t, { cut });
  const revision = x.session.seq;
  const page = await read();
  assert.deepEqual(page.lines, []);
  assert.equal(page.target, key);
  assert.equal(page.evidence.target, target);
  assert.equal(page.evidence.seq, source.seq);
  assert.equal(page.evidence.matchColumn, raw.indexOf(query));
  assert.ok(page.evidence.text.includes(value));
  assert.equal(page.evidence.text, raw.slice(page.evidence.column, page.evidence.column + page.evidence.text.length));
  assert.equal(x.session.seq, revision);
  assert.equal((await read({ target: key + "#L1" })).evidence, undefined);
  assert.equal((await read({ offset: 1, limit: 10 })).evidence.target, target);
  assert.equal((await read({ query: "another-missing-id" })).evidence, undefined);
  const at = x.session.eventAt.bind(x.session);
  const forged = { ...source, data: { ...source.data, message: { ...source.data.message,
    content: [block("[shadow:ingress:geometry]\n[Live Compact ingress preview: fabricated]")] } } };
  const altered = t.mock.method(x.session, "eventAt", seq => seq === source.seq ? forged : at(seq));
  assert.equal((await read()).evidence, undefined, "quoted markers cannot replace the bound preview");
  altered.mock.restore();
  const change = t.mock.method(x.session, "eventAt", seq => seq === card.seq - 1 ? undefined : at(seq));
  assert.equal((await read()).evidence, undefined, "an unproven source range is not a link");
  change.mock.restore();
  if (cut && at(card.seq - 1).type === "compaction/summary") {
    const start = at(card.seq - 2);
    const mismatched = t.mock.method(x.session, "eventAt", seq => seq === start.seq
      ? { ...start, data: { ...start.data, compactionId: "other" } } : at(seq));
    assert.equal((await read()).evidence, undefined);
    mismatched.mock.restore();
  }
  const dir = sessionDir(shadowDirectory(), x.session.id);
  const file = archiveNames(dir).find(n => n.startsWith("ingress-") && n.endsWith(".raw"));
  corruptArchive(dir, file);
  assert.equal((await read()).evidence, undefined, "verify the original on every request");
});

test("linked evidence: repeated matches and conflicting originals stay unexpanded", async t => {
  for (const options of [{ repeat: true }, { second: true }]) {
    const { read } = await evidenceFixture(t, options);
    assert.equal((await read()).evidence, undefined);
  }
});

test("linked evidence: a name-only hit and a limited first page still need the original record", async t => {
  const { x, read, query, value, target } = await evidenceFixture(t, { mention: true });
  const old = x.controller().policy.est.archiveMisses;
  for (const args of [{}, { limit: 1 }, { offset: 1, column: 0, limit: 3 }]) {
    const page = await read(args);
    assert.ok(page.lines.some(row => row.text.includes(query)));
    assert.ok(page.lines.every(row => !row.text.includes("-12.875")));
    assert.equal(page.evidence.text, value);
    assert.equal(page.evidence.target, target);
    assert.ok(x.controller().estimate(JSON.stringify(page)) <= 3900);
  }
  assert.ok(x.controller().policy.est.archiveMisses <= old + 1);
  assert.equal((await read({ offset: 2 })).evidence, undefined);
  assert.equal((await read({ column: 1 })).evidence, undefined);
});

test("linked evidence: disambiguate by content, never by which archive happens to open first", async t => {
  const { read, value, target } = await evidenceFixture(t, { second: "unrelated", preset: "experimental" });
  const page = await read({ limit: 1 });
  assert.equal(page.evidence.target, target);
  assert.equal(page.evidence.text, value);
});

const rowText = result => result.content?.filter(b => b.type === "text").map(b => b.text).join("\n");
const row = '{"列":"零件","向量":[1.000,-0,9007199254740993],"数据":[[0,1],[1,0]]}';
const edge = '{"列":"零件","向量":[1.000,-12.875,9007199254740993],"数据":[[0,1],[1,0]]}';
const repeated = `[${(row + ",").repeat(750)}${edge}${("," + row).repeat(750)}]`;

test("numeric evidence: identical input, identical row coverage regardless of user language or naming", async t => {
  const views = [];
  for (const prompt of ["继续建塔", "go on", "", "change BASE_ANCHOR_LOCAL", "塔身改成 240 mm"]) {
    const x = await setup(t);
    x.begin(prompt || "…");
    const data = await ingress(x, "same", repeated);
    const view = rowText(data);
    assert.ok(view?.includes(edge), "the middle value is present without a name");
    assert.ok(view.includes("[0..749]") && view.includes("[750]") && view.includes("[751..1500]"));
    assert.ok(x.controller().estimate(view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
    views.push(view);
    x.round("same", view);
    const page = await x.context({ action: "read", target: "same", column: repeated.indexOf(edge), limit: 1 });
    assert.ok(page.lines[0].text.startsWith(edge));
  }
  assert.equal(new Set(views).size, 1);
});

test("numeric evidence: successful shell JSON keeps all rows before the terminal status", async t => {
  const x = await setup(t);
  x.begin("…");
  for (const [id, raw] of [["plain-table", repeated], ["printed-table", repeated + "\r\n[exit code: 0]\r\n"]]) {
    const value = { kind: "foreground", exitCode: 0 };
    const view = rowText(await ingress(x, id, raw, "pwsh", { result: { value } }));
    assert.ok(view.includes(edge));
    assert.ok(view.endsWith("\n[exit code: 0]"));
    x.round(id, view, "pwsh");
    const page = await x.context({ action: "read", target: id, column: raw.indexOf(edge), limit: 1 });
    assert.ok(page.lines[0].text.startsWith(edge));
  }
});

test("numeric evidence: keep every row of an irregular table in budget and mark pressure fallback", async t => {
  const x = await setup(t);
  x.begin("Continue");
  const table = JSON.stringify(Array.from({ length: 1200 }, (_, i) => ({ k: i, a: i === 817 ? -12.875 : i / 4, b: i })));
  x.notice({ contextWindow: 200000 });
  const original = await ingress(x, "irregular", table);
  assert.equal(original.content, undefined, "leave the original intact when no complete short form fits");
  x.notice({ contextWindow: 8192 });
  const squeezed = rowText(await ingress(x, "small-window", table));
  assert.match(squeezed, /incomplete/i);
  assert.ok(squeezed.includes("[shadow:ingress:small-window]"));
  assert.equal((await x.context({ action: "read", target: "ingress:small-window", column: table.indexOf("-12.875") })).lines[0].text.slice(0, 7), "-12.875");
});

test("numeric evidence: a one-row edit from 31 to 33 ranges fits the actual preview budget", async t => {
  const x = await setup(t);
  x.begin("Continue");
  x.notice({ contextWindow: 32000 });
  const make = value => Array.from({ length: 1200 }, (_, i) =>
    `{"n":${i},"e":${i === 731 ? value : i > 0 && i < 160 && i % 10 === 0 ? i : -12.875}}`);
  for (const [id, value] of [["before", "-12.875"], ["after", "240.5"]]) {
    const rows = make(value);
    const view = rowText(await ingress(x, id, "[" + rows.join(",") + "]"));
    assert.doesNotMatch(view, /incomplete/);
    assert.ok(x.controller().estimate(view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
    const restored = [];
    for (const line of view.split("\n")) {
      const m = /^\[(\d+)(?:\.\.(\d+))?\] (.*)$/.exec(line);
      if (!m) continue;
      assert.equal(+m[1], restored.length);
      for (let i = +m[1]; i <= +(m[2] ?? m[1]); i++) restored.push(m[3].replaceAll("{{i}}", String(i)));
    }
    assert.deepEqual(restored, rows);
    if (id === "after") assert.ok(view.includes('[731] {"n":731,"e":240.5}'));
    x.round(id, view);
  }
});

test("numeric evidence: a partial newer result keeps its warning and pointer ahead of older data", async t => {
  const { retainedTables } = await import("../penro-tables.js");
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const older = x.round("older", rowText(await ingress(x, "older", repeated)));
  const raw = JSON.stringify(Array.from({ length: 1400 }, (_, i) => ({ r: i, k: i === 731 ? 240.5 : i / 7 })));
  const view = rowText(await ingress(x, "newer", raw));
  const newer = x.round("newer", view);
  assert.match(view, /incomplete.*earlier/i);
  assert.ok(view.includes("[shadow:ingress:newer]"));
  const measurement = x.meter.measure(x.session);
  const window = measurement.nodes.slice(-2).reduce((sum, n) => sum + n.tokens, 0) * 8;
  const keep = retainedTables(x.session, measurement, window);
  assert.ok(keep.has(newer.seq));
  assert.ok(!keep.has(older.seq));
  const page = await x.context({ action: "read", target: "newer", column: raw.indexOf("240.5"), limit: 1 });
  assert.ok(page.lines[0].text.startsWith("240.5"));
  const quote = x.round("other", view);
  assert.ok(!retainedTables(x.session, x.meter.measure(x.session), window).has(quote.seq), "quoted warning is not a new source");
});

test("numeric evidence: charge the entire preview before deciding whether a table fits", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const rows = count => "[" + Array.from({ length: 1200 }, (_, i) =>
    `{"n":${i},"e":${i && i <= count * 10 && i % 10 === 0 ? i : -12.875}}`).join(",") + "]";
  const medium = rowText(await ingress(x, "medium", rows(31)));
  assert.match(medium, /Complete JSON rows/);
  assert.ok(x.controller().estimate(medium) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
  const over = rowText(await ingress(x, "over", rows(60)));
  assert.doesNotMatch(over, /Complete JSON rows/);
  assert.match(over, /incomplete numeric data/);
  assert.ok(over.includes("[shadow:ingress:over]"));
});

test("numeric evidence: expand the complete representation back to every original source row", async t => {
  const x = await setup(t);
  x.begin("继续建塔");
  const rows = Array.from({ length: 1200 }, (_, i) =>
    `{"a":"item-${i}","b":${i}.125,"c":3.50e-5,"d":-0}`);
  rows[117] = rows[117].replace("117.125", "-12.875");
  rows[892] = rows[892].replace("892.125", "240.000");
  const raw = `[${rows.join(",")}]`;
  const text = rowText(await ingress(x, "varying", raw));
  assert.ok(text?.includes(rows[117]) && text.includes(rows[892]));
  const restored = [];
  for (const line of text.split("\n")) {
    const m = /^\[(\d+)(?:\.\.(\d+))?\] (.*)$/.exec(line);
    if (!m) continue;
    assert.equal(+m[1], restored.length);
    for (let i = +m[1]; i <= +(m[2] ?? m[1]); i++) restored.push(m[3].replaceAll("{{i}}", String(i)));
  }
  assert.deepEqual(restored, rows);
  assert.ok(x.controller().estimate(text) < 650);
});

test("numeric evidence: nested arrays retain the envelope and expand to the original rows", async t => {
  const x = await setup(t);
  x.begin("继续");
  x.notice({ contextWindow: 32000 });
  const other = "[[-0,1.20e+4],[-0,1.20e+4]]";
  const raw = `{"units":"cm","a.b":{"零件":[1,2],"more":{"items":${repeated}}},"extra":${other},"rev":9007199254740993}`;
  const view = rowText(await ingress(x, "wrapped", raw, "geometry"));
  assert.ok(view?.includes(edge), "nested exception missing");
  assert.ok(view.includes('$["a.b"]["more"]["items"]'));
  assert.ok(x.controller().estimate(view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
  const lines = view.split("\n");
  let restored = lines.find(s => s.startsWith("Envelope: ")).slice(10);
  for (const [i, line] of lines.entries()) {
    const section = /^(\{\{rows:\d+\}\}) at /.exec(line);
    if (!section) continue;
    const rows = [];
    for (const entry of lines.slice(i + 1)) {
      const m = /^\[(\d+)(?:\.\.(\d+))?\] (.*)$/.exec(entry);
      if (!m) break;
      assert.equal(+m[1], rows.length);
      for (let j = rows.length; j <= +(m[2] ?? m[1]); j++) rows.push(m[3].replaceAll("{{i}}", String(j)));
    }
    restored = restored.replace(section[1], () => "[" + rows.join(",") + "]");
  }
  assert.equal(restored, raw);
  x.round("wrapped", view);
  const page = await x.context({ action: "read", target: "wrapped", column: raw.indexOf(edge), limit: 1 });
  assert.ok(page.lines[0].text.startsWith(edge));
});

test("numeric evidence: nested markers, ambiguous paths and excessive depth cannot claim coverage", async () => {
  const { numericTable } = await import("../penro-tables.js");
  for (const raw of [
    `{"a":${repeated},"\\u0061":0}`, `{"a":${repeated},"s":"{{rows:0}}"}`,
    `{"a":${repeated},"s":"{{i}}"}`, '{"v":'.repeat(48) + repeated + "}".repeat(48),
    `{"a":${repeated},"opaque":"${"x".repeat(400)}"}`,
  ]) assert.notEqual(numericTable(raw)?.complete, true);
});

test("numeric evidence: JSON, NDJSON, vectors, escape sequences, near-misses and logs", async () => {
  const { numericTable } = await import("../penro-tables.js");
  const literal = '{"a":"escaped \\" ],{","b":[-0,1e400,1.000,9007199254740993],"b":-2}';
  for (const raw of [`[${literal},${literal}]`, `${literal}\r\n${literal}\n`]) {
    const view = numericTable(raw);
    assert.equal(view.complete, true);
    assert.ok(view.text.includes("[0..1] " + literal));
  }
  assert.ok(numericTable("[[1,2],[1,2],[-0,2],[1,2]]").text.includes("[2] [-0,2]"));
  for (const raw of ["[bad 42]", '["row 3","row 5"]', "INFO 42\n".repeat(500), "[true,null]", '{"text":"2026"}'])
    assert.equal(numericTable(raw), undefined);
  const marker = '{"a":"{{i}}","b":0}';
  assert.notEqual(numericTable(`[${marker},${marker}]`)?.complete, true);
});

test("numeric evidence: an unarchived numeric table stays with its original call through the next phase", async t => {
  const x = await setup(t, { ingressOffload: false });
  x.begin("Measure");
  const raw = JSON.stringify(Array.from({ length: 160 }, (_, n) => ({ m: n, p: [n, n * n] })));
  const result = x.round("coords", raw);
  for (let i = 0; i < 16; i++) x.round("log-" + i);
  x.end();
  x.capture();
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  x.begin("Continue");
  x.notice({ contextWindow: 40000 });
  assert.ok(x.session.surface.nodes.includes(result.seq));
  assert.ok(x.session.deriveMessages().some(m => m.content?.some(b => b.text === raw)));
  const spans = x.controller().grant?.spans;
  assert.ok(spans?.size);
  assert.ok(![...spans.values()].some(s => s.split(",").includes(String(result.seq))));
});

test("numeric evidence: total protection is bounded, newest first, and ordinary logs stay eligible", async t => {
  const { retainedTables, tableBudget } = await import("../penro-tables.js");
  const x = await setup(t);
  x.begin();
  const original = JSON.stringify(Array.from({ length: 250 }, (_, k) => ({ a: k, b: k / 7 })));
  const old = x.round("v1", original);
  const latest = x.round("v2", original.replace("0.14285714285714285", "-1.25000"));
  x.round("logs", JSON.stringify({ status: 0, body: "log line\n".repeat(2000) }));
  const prices = x.meter.measure(x.session);
  const cost = seq => prices.nodes.find(n => n.seq === seq).tokens;
  const pair = prices.nodes.findIndex(n => n.seq === latest.seq);
  const window = (cost(latest.seq) + prices.nodes[pair - 1].tokens) * 8;
  const keep = retainedTables(x.session, prices, window);
  assert.deepEqual([...keep], [latest.seq]);
  assert.ok([...keep].reduce((sum, seq) => sum + cost(seq), 0) <= tableBudget(window));
  assert.ok(!keep.has(old.seq));
});

for (const suffix of ["", "\nexit_code=0", "\n[Command finished with exit code 0]"])
test("numeric evidence: reading a legacy folded preview needs no object name " + suffix.trim(), async t => {
  const x = await setup(t, { localCut: false });
  x.begin("collect");
  const { archive } = await import("../penro-vault.js");
  const { createHash } = await import("node:crypto");
  const preview = "JSON array (1501)\nFirst: {}\nLast: {}\n[shadow:ingress:old]\n[Live Compact ingress preview: historical]";
  archive(x.engine, x.agent, "ingress:old", repeated + suffix, { resultFrom: x.session.seq,
    previewSha256: createHash("sha256").update(preview).digest("hex") });
  x.round("old", preview);
  x.round("job", "healthy\n".repeat(8000));
  x.end();
  x.begin("继续");
  x.notice({ contextWindow: 12000 });
  const ids = [...x.controller().grant.spans.keys()];
  const outer = outerCall(x);
  const result = await x.context({ action: "fold", changes: [{ start_id: ids[0], end_id: ids.at(-1), text: "done" }] }, outer.exec);
  outer.finish();
  const page = await x.context({ action: "read", target: result.folded[0], limit: 1 });
  assert.ok(page.evidence.rows.includes(edge));
  assert.equal(page.evidence.target, "ingress:old");
  assert.ok(page.evidence.historical);
  assert.equal(page.lines.length, 1);
});

test("numeric evidence: L2 and L3 cannot replace the original pair, but can still compress surrounding logs", async t => {
  for (const cut of [true, false]) {
    const x = await setup(t, { localCut: cut });
    x.begin("新建模型");
    for (let n = 0; n < 7; n++) x.round("before" + n);
    const view = rowText(await ingress(x, "table", repeated));
    const result = x.round("table", view);
    const nodes = x.session.surface.nodes;
    const call = nodes[nodes.indexOf(result.seq) - 1];
    for (let n = 0; n < 14; n++) x.round("after" + n);
    x.end();
    x.capture();
    if (cut) {
      observeUsage(x, { inputTokens: 97000 });
      await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
      assert.ok(x.session.snapshotEvents().some(e => e.data?.source?.kind === "spine-checkpoint"));
    }
    x.begin("继续建塔");
    x.notice({ contextWindow: 12000 });
    const spans = x.controller().grant?.spans;
    assert.ok(spans?.size);
    assert.ok(![...spans.values()].some(s => s.split(",").includes(String(result.seq))));
    const [start_id] = spans.keys();
    const outer = outerCall(x);
    await x.context({ action: "fold", changes: [{ start_id, text: "Other work completed." }] }, outer.exec);
    outer.finish();
    assert.ok(x.session.surface.nodes.includes(call) && x.session.surface.nodes.includes(result.seq));
    assert.ok(x.session.deriveMessages().some(m => m.role === "tool" && m.content.some(b => b.text?.includes(edge))));
  }
});

test("linked evidence: follow a real nested replacement, never an obsolete root or an inherited one", async t => {
  const { x, read, query, key, value } = await evidenceFixture(t, { cut: true });
  x.begin("finish a second stage");
  for (let n = 0; n < 30; n++) x.round("more" + n);
  x.end();
  x.capture();
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  x.begin("next stage");
  x.notice({ contextWindow: 1500 });
  const grant = x.controller().grant;
  assert.ok(grant);
  const ids = [...grant.spans.keys()].filter(id => id.startsWith("x"));
  assert.ok(ids.length);
  const outer = outerCall(x);
  const result = await x.context({ action: "fold", changes: [{
    start_id: ids[0], text: "Finished the earlier cuts.",
  }] }, outer.exec);
  outer.finish();
  const folded = result.folded[0];
  const response = await read({ target: folded });
  assert.ok(response.evidence?.text.includes(value));
  assert.equal((await read({ target: key })).evidence, undefined);
  if (x.engine.answeredRoute == null) return;
  x.end();
  const child = await forkFixture(t, x, "linked-boundary");
  child.engine.liveConfig = { penroPreset: "experimental" };
  child.notice({ contextWindow: 20000 });
  assert.equal(child.controller().policy.settings.preset, "experimental");
  const page = await child.context({ action: "read", target: folded, query });
  assert.equal(page.evidence, undefined);
});

test("hybrid: Responses call IDs survive ingress, local cut pointers and fold catalogs", async (t) => {
  const x = await setup(t);
  x.begin();
  const id = "call_example|fc_first";
  const pointer = `[shadow:ingress:${id}]`;
  const read = (target) => x.context({ action: "read", target });
  for (const bad of ["|fc_first", "call_example|", "call_a|fc_b|extra", "call_a|fc_..", "a|" + "b".repeat(239)])
    assert.equal((await ingress(x, bad, huge)).content, undefined);
  for (const callId of ["plain", id, "call_example|fc_second"]) {
    const text = huge.replace("first diagnostic", callId);
    const output = await ingress(x, callId, text, "run_code");
    assert.ok(output.content, `missing preview for ${callId}`);
    const preview = output.content[0].text;
    assert.ok(preview.includes(`[shadow:ingress:${callId}]`));
    await assert.rejects(read(callId));
    x.round(callId, preview, "run_code");
    for (const target of [callId, "ingress:" + callId])
      assert.equal((await read(target + "#L6301")).lines[0].text, "Error: " + callId);
  }
  const { checkpointPointers } = await import("../plan.js");
  const message = { toolCallId: id, content: [block(pointer + " [shadow:ingress:other|fc_second]")] };
  assert.equal(checkpointPointers("cut1", [message]).text, "[shadow:cut:cut1]\n" + pointer);
  x.round("evidence", "PTC evidence\n".repeat(8000));
  x.end();
  x.begin("next phase");
  x.notice({ contextWindow: 12000 });
  const ids = [...x.controller().grant.spans.keys()];
  const outer = outerCall(x);
  const { folded } = await x.context({ action: "fold",
    changes: [{ start_id: ids[0], end_id: ids.at(-1), text: "Completed stage." }] }, outer.exec);
  outer.finish();
  assert.ok((await read(folded[0] + ":catalog")).lines.some((row) => row.text === "- " + pointer));
  assert.equal((await read(id + "#L6301")).lines[0].text, "Error: " + id);
});

function observeUsage(x, usage) {
  x.controller().observe({ type: "assistant/message", data: { usage } }, x.session);
}

test("hybrid: count prompt and cached input, align the policy budget with the host", async (t) => {
  const x = await setup(t, { auto: true, headroomTokens: 65536, thresholdRatio: 0.8 });
  x.begin();
  x.notice();
  const c = x.controller();
  observeUsage(x, {
    inputTokens: 101,
    cacheReadTokens: 37,
    cacheWriteTokens: 19,
    outputTokens: 200,
    totalTokens: 357,
  });
  assert.equal(c.latest, 157);
  assert.equal(c.latestSurfaceGen, x.session.surface.contentGeneration);
  observeUsage(x, { totalTokens: 500, outputTokens: 375 });
  assert.equal(c.latest, 125);
  observeUsage(x, { totalTokens: 5, outputTokens: 9 });
  assert.equal(c.latest, 125, "invalid usage must not replace a valid provider baseline");
  for (const [window, maxTokens, reserved] of [
    [80000, 4096, 4096],
    [80000, 40000, 40000],
    [80000, Infinity, 12000],
    [80001, -1, 12000],
    [200000, undefined, 0],
    [200000, 16384, 16384],
    [80000, 0, 0],
  ]) {
    const agent = { session: { requestHeader: () => ({ config: { ...x.agent.options, maxTokens } }) } };
    c.configure(agent, { contextWindow: window });
    assert.equal(c.contextWindow, window);
    const physical = window - reserved;
    const host = Math.floor(Math.min(0.8 * window, (usesWindowPressure() ? window : physical) - 65536));
    assert.equal(c.policy.cfg.usableWindow, host > 0 ? Math.min(physical, host) : physical);
  }
});

test("hybrid: appended input drives fold pressure without replacing the usage anchor", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  x.round("earlier", "earlier work\n".repeat(3800));
  for (let n = 0; n < 4; n++) x.round("tail" + n, "ok");
  observeUsage(x, { inputTokens: 60000 });
  const generation = x.session.surface.contentGeneration;
  x.end();
  x.begin("new instructions\n".repeat(36000));
  assert.equal(x.session.surface.contentGeneration, generation);
  const measured = x.meter.measure(x.session).totalTokens;
  assert.ok(measured > 100000);
  const text = x.notice({ contextWindow: 116384 }).messages.at(-1)?.content[0].text;
  assert.match(text ?? "", /Low headroom .~0K before limit/);
  assert.equal(x.controller().latest, 60000);
});

test("hybrid: refuse an unreadable local cut before rotating or replacing anything", async (t) => {
  const x = await setup(t);
  const root = shadowDirectory();
  const dir = sessionDir(root, x.session.id);
  x.begin();
  for (let n = 0; n < 14; n++) x.round("local" + n);
  x.end();
  x.capture();
  const before = [...x.session.surface.nodes];
  const cap = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (cap == null) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = cap;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = "4096";
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.deepEqual([...x.session.surface.nodes], before);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith("cut-")), []);
});

test("hybrid: repeated call IDs require a matching result sequence", async (t) => {
  const x = await setup(t);
  x.begin();
  const large = "ONLY_A\n" + huge;
  const preview = (await ingress(x, "same", large)).content[0].text;
  const a = x.round("same", preview);
  const b = x.round("same", "ONLY_B\n第二行");
  const echo = x.round("same", preview);
  x.round("other", "NOT_THE_SAME");
  const composite = "call_repeat|fc_item";
  x.round(composite, "first");
  const second = x.round(composite, "second");
  x.end();
  const read = (target) => x.context({ action: "read", target });
  await assert.rejects(read("same"), new RegExp(`same#S${a.seq}.*same#S${b.seq}`));
  assert.equal((await read(`same#S${a.seq}#L6302`)).lines[0].text, "Error: first diagnostic");
  assert.equal((await read(`same#S${b.seq}`)).lines[0].text, "ONLY_B");
  assert.equal((await read(`same#S${b.seq}#L2`)).lines[0].text, "第二行");
  assert.equal((await read(`same#S${echo.seq}`)).totalLines, preview.split("\n").length);
  assert.equal((await read("ingress:same")).lines[0].text, "ONLY_A");
  await assert.rejects(read(`same#S${b.seq + 1}`));
  await assert.rejects(read(`other#S${a.seq}`));
  await assert.rejects(read(`ingress:same#S${b.seq}`));
  await assert.rejects(read(composite), /Ambiguous tool call ID/);
  assert.equal((await read(`${composite}#S${second.seq}`)).lines[0].text, "second");
  await assert.rejects(read(`${composite}|extra#S${second.seq}`));
  if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
});

test("hybrid: a second large same-ID result stays inline and is read by its own sequence (#114 BUG-10)", async (t) => {
  const { offload } = await import("../penro-ingress.js");
  const x = await setup(t);
  x.begin();
  const first = await ingress(x, "same", "FIRST\n" + huge);
  const a = x.round("same", first.content[0].text);
  const second = "SECOND\n" + huge.replace("first diagnostic", "second diagnostic");
  const exec = { agent: x.agent, name: "bash", callId: "same", arguments: {}, signal: x.signal };
  assert.equal(offload(x.engine, exec, { content: [block(second)] }, x.controller(), { ingressOffload: true }), undefined);
  assert.equal((await ingress(x, "same", second)).content, undefined);
  const b = x.round("same", second);
  x.end();
  const read = (target) => x.context({ action: "read", target });
  await assert.rejects(read("same"), new RegExp(`same#S${a.seq}.*same#S${b.seq}`));
  assert.equal((await read(`same#S${a.seq}#L6302`)).lines[0].text, "Error: first diagnostic");
  assert.equal((await read(`same#S${b.seq}#L6302`)).lines[0].text, "Error: second diagnostic");
  assert.equal((await read("ingress:same")).lines[0].text, "FIRST");
  assert.equal(x.engine.stateFor(x.agent).ingressOffloadCount, 1);
});

test("hybrid: one measurement supplies group prices and pressure per fresh L3 decision", async t => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const c = x.controller();
  const measure = t.mock.method(x.meter, "measure");
  const decide = t.mock.method(c.policy, "decide");
  x.round("first");
  c.notice(x.agent);
  assert.equal(measure.mock.callCount(), 1);
  const { nodes, totalTokens } = measure.mock.calls[0].result;
  const [groups, pressure] = decide.mock.calls[0].arguments;
  const work = groups.find(g => g.kind === "work");
  assert.equal(work.tokens, nodes.filter(n => work.seqs.includes(n.seq)).reduce((sum, n) => sum + n.tokens, 0));
  assert.equal(pressure, totalTokens);

  c.notice(x.agent);
  assert.equal(measure.mock.callCount(), 1, "an unchanged request reuses its decision");
  x.round("second");
  observeUsage(x, { inputTokens: 100000 });
  c.notice(x.agent);
  assert.equal(measure.mock.callCount(), 2);
  assert.ok(measure.mock.calls[1].result.totalTokens > totalTokens);
  assert.equal(decide.mock.calls[1].arguments[1], 100000, "retain a higher provider anchor");
});

function assertInvalidated(x) {
  const c = x.controller();
  assert.equal(c.grant, null);
  assert.equal(c.latest, 0);
  assert.equal(c.requestSeq, -1);
  const measured = x.meter.measure(x.session).totalTokens;
  const decide = c.policy.decide.bind(c.policy);
  let seen;
  c.policy.decide = (groups, tokens) => {
    seen = tokens;
    return decide(groups, tokens);
  };
  try {
    c.notice(x.agent);
    assert.equal(seen, measured);
    // A projected or replayed surface may bypass session/event, even at the same seq.
    c.latest = measured + 999;
    c.latestSurfaceGen = x.session.surface.contentGeneration - 1;
    c.requestGeneration = c.latestSurfaceGen;
    seen = undefined;
    c.notice(x.agent);
    assert.equal(seen, measured);
    assert.equal(c.latest, 0);
  } finally {
    c.policy.decide = decide;
  }
}

for (const mode of ["hybrid", "pure"]) test(`${mode}: official pressure replacement invalidates usage and fold authorization`, async (t) => {
  const x = await setup(t, { auto: true, ...(mode === "pure" && { localCut: false }) });
  x.begin();
  x.round("large", "evidence example\n".repeat(57000));
  for (let n = 0; n < 4; n++) x.round("small" + n, "ok");
  x.end();
  x.begin("continue");
  x.notice({ contextWindow: 80000 });
  assert.ok(x.controller().grant);
  observeUsage(x, { inputTokens: 275000 });
  const c = x.controller(), p = c.policy;
  p.rentActive = p.rentDone = p.rentSummary = p.rentMixed = 777;
  p.est.prevLatest = c.latest;
  x.llm.stream = async function* () {
    yield { type: "text-delta", index: 0, text: "Summary of completed task." };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const e = x.engine;
  e.listedProviders = () => [{ id: "fixture", visibleModels: ["gpt-5.4"], baseURL: "https://offline.invalid" }];
  e.providerLayers = e.configurableProviders = e.catalogProviders = () => [];
  e.profilePatchText = () => "";
  assert.ok(await e.compactIfNeeded(x.agent, "pressure", x.signal));
  assert.equal(c.state.nativeCompactions, 1);
  assert.equal(c.latestFromUsage, false);
  assert.equal(p.est.prevLatest, undefined);
  assert.equal(p.justCompacted, true);
  assert.deepEqual([p.rentDone, p.rentActive, p.rentSummary, p.rentMixed], [0, 0, 0, 0]);
  assertInvalidated(x);
  if (mode === "pure") {
    const events = x.session.snapshotEvents();
    assert.equal(events.filter(e => e.data.source?.kind === "spine-checkpoint").length, 0);
    const start = events.findIndex(e => e.type === "compaction/start");
    assert.ok(start >= 0);
    assert.equal(events[start + 1].type, "compaction/summary");
    assert.equal(events[start + 2].surfaceOp.op, "replace");
    assert.equal(events[start + 3].type, "compaction/end");
    x.round("after-pressure", "still working");
    x.end();
    if (e.answeredRoute != null) await (await persist(x)).reopen();
  }
});

test("local cuts: only repeat settled jobs touching this cut, even within a turn", async () => {
  const { buildCard, collectJobs } = await import("../plan.js");
  const events = [
    { seq: 1, type: "turn/start", data: { turn: 3 } },
    { seq: 3, type: "job/registered", data: { jobId: "bash-first", toolCall: { callId: "first:ptc:1" } } },
    { seq: 4, type: "job/settled", data: { jobId: "bash-first", status: "completed" } },
    { seq: 5, type: "job/registered", data: { jobId: "bash-across", toolCall: { callId: "first:ptc:2" } } },
    { seq: 6, type: "job/registered", data: { jobId: "bash-open", toolCall: { callId: "first:ptc:3" } } },
    { seq: 12, type: "job/settled", data: { jobId: "bash-across", status: "failed" } },
    { seq: 13, type: "job/registered", data: { jobId: "bash-second", toolCall: { callId: "second" } } },
    { seq: 14, type: "job/settled", data: { jobId: "bash-second", status: "completed" } },
  ];
  const cardAt = (callSeq, seq, toolCallId, records = events) => buildCard("", "", [
    { role: "tool", turn: 3, seq, callSeq, toolCallId, text: "finished" },
  ], { jobs: collectJobs(records), midTurn: true }).text;
  const firstCard = cardAt(2, 8, "first");
  const secondCard = cardAt(11, 15, "second");
  assert.match(firstCard, /bash-first/);
  assert.doesNotMatch(firstCard, /bash-second/);
  assert.doesNotMatch(secondCard, /bash-first/);
  assert.match(secondCard, /bash-second/);
  for (const card of [firstCard, secondCard]) {
    assert.match(card, /bash-open/);
    assert.match(card, /bash-across.*failed/);
  }
  assert.doesNotMatch(cardAt(20, 25, "third"), /bash-(first|across|second)/);
  assert.match(cardAt(20, 25, "third", events.map(({ type, data }) => ({ type, data }))), /bash-first/);
  const killed = collectJobs([
    { seq: 2, type: "tool/result", data: { turn: 3, message: { toolCallId: "a", content: "started background job bash-fallback" } } },
    { seq: 4, type: "tool/call", data: { turn: 3, callId: "b", name: "job_kill", arguments: '{"job_id":"bash-fallback"}' } },
    { seq: 5, type: "tool/result", data: { turn: 3, message: { toolCallId: "b", content: "killed" } } },
  ]);
  assert.equal(killed[0].endSeq, 5);
  assert.equal(killed[0].startSeq, 2);
});

test("hybrid: index tool history only when selecting a span and reuse it across a drain", async (t) => {
  const x = await setup(t, {
    auto: true, billingMode: "metered", minTokens: 150000, bigGate: 256000, chunkMax: 1300, turnEndMinGain: 0,
  });
  x.begin("prior context\n".repeat(11000));
  for (const id of ["one", "two"]) x.round(id, "ok\n".repeat(1500));
  for (let i = 0; i < 3; i++) x.round("recent" + i, "recent data\n".repeat(6500));
  x.end();
  x.capture();

  // Observe only reads of the supplied history. The selector and writer may
  // still inspect the live surface on every pass.
  const decisions = t.mock.method(x.engine, "recordDecision");
  const state = x.engine.stateFor(x.agent);
  const reads = [];
  const events = x.session.snapshotEvents().map(event => {
    if (event.type !== "assistant/message") return event;
    const data = {
      ...event.data,
      get message() {
        reads.push(state.localCutCount ?? 0);
        return event.data.message;
      },
    };
    return { ...event, data };
  });
  const finish = () => x.engine.finishTurn(x.agent, events, { skipCapture: true });
  assert.equal(await finish(), true);
  assert.equal(decisions.mock.calls.at(-1).arguments[1].reason, "below-min-tokens");
  assert.deepEqual(reads, []);

  x.engine.liveConfig = { ...x.engine.liveConfig, minTokens: 20000, keepRoundTokens: 150000 };
  assert.equal(await finish(), true);
  assert.equal(decisions.mock.calls.at(-1).arguments[1].reason, "keep-round-tokens");
  assert.deepEqual(reads, []);

  x.engine.liveConfig = { ...x.engine.liveConfig, keepRoundTokens: 32000 };
  assert.equal(await finish(), true);
  assert.equal(state.localCutCount, 2);
  assert.ok(reads.length > 0 && reads.every(count => count === 0));
});

test("hybrid: schedule low-gain turn-end batches (#133)", async (t) => {
  async function run(t, {
    floor = 2000, window = 256000, projected, route = "fixture", config = {}, shortTail = false,
    work = (x) => x.round("small", "ok\n".repeat(1500)), pending = false,
  } = {}) {
    const x = await setup(t, { auto: true, minTokens: 20000, bigGate: 256000, turnEndMinGain: floor, ...config });
    x.agent.options.maxTokens = 8192;
    x.begin("prior context\n".repeat(shortTail ? 16000 : 11000));
    work(x);
    for (let i = 0; i < 3; i++) x.round("recent" + i, shortTail ? "ok" : "recent data\n".repeat(6500));
    x.end();
    x.capture();
    if (pending === "event") x.append("model/selection", { provider: route, model: "new-model" });
    else if (pending) x.agent.model = { current: () => ({ provider: route, model: "new-model" }) };
    x.session.requestContext = () => ({ ...x.agent.options, provider: route, contextWindow: window });
    const state = x.engine.stateFor(x.agent);
    const total = x.meter.measure(x.session).totalTokens;
    const growth = (projected ?? total) - total;
    assert.ok(growth >= 0 && growth <= total);
    state.turnBase = total - growth;
    const before = [...x.session.surface.nodes];
    const save = t.mock.method(x.engine, "saveShadowBodyAsync");
    const done = await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
    assert.equal(done, true);
    const rows = readDecisionRows();
    return { x, state, before, rows, writes: save.mock.callCount(), cuts: rows.filter((r) => r.result === "committed") };
  }

  await t.test("default path: a legal but expensive small cut still commits", async (t) => {
    const { state, cuts, writes } = await run(t, { floor: 0 });
    assert.equal(cuts.length, 1);
    assert.equal(state.localCutCount, cuts.length);
    assert.equal(state.cutSavedTokens, cuts[0].saved);
    assert.equal(writes, 1);
    assert.ok(cuts[0].tokens >= 1000 && cuts[0].saved > 0 && cuts[0].saved < 2000);
  });
  await t.test("room to wait: keep the original without a cut backup or a retry", async (t) => {
    const { x, state, before, rows, writes, cuts } = await run(t);
    assert.equal(writes, 0);
    assert.equal(cuts.length, 0);
    assert.equal(state.approvedCard, null);
    assert.deepEqual([...x.session.surface.nodes], before);
    assert.ok(!fs.existsSync(join(shadowDirectory(), "spine-cuts.jsonl")));
    const skip = rows.find((r) => r.trigger === "turn-end" && r.reason === "turn-end-low-gain");
    assert.equal(skip.phase, "cut-skip");
    assert.ok(skip.estimatedSaved > 0 && skip.estimatedSaved < 2000);
    assert.ok(skip.estimatedRewrite > skip.estimatedSaved);
  });
  await t.test("a second span can amortize the same suffix", async (t) => {
    const { cuts } = await run(t, { work(x) {
      x.round("small", "ok\n".repeat(1500));
      x.round("more", "large log line\n".repeat(9000));
    } });
    assert.equal(cuts.length, 2);
    assert.ok(cuts[0].saved < 2000 && cuts[1].saved > 2000);
  });
  const smallPair = {
    config: { chunkMax: 1300 },
    work(x) {
      x.round("one", "ok\n".repeat(1500));
      x.round("two", "ok\n".repeat(1500));
    },
  };
  await t.test("price both small windows once before opening a drain", async (t) => {
    const { rows, writes, before, x } = await run(t, { ...smallPair, floor: 2100 });
    const skip = rows.find((row) => row.reason === "turn-end-low-gain");
    assert.equal(writes, 0);
    assert.deepEqual([...x.session.surface.nodes], before);
    assert.equal(skip.plannedCuts, 2);
    assert.ok(skip.estimatedSaved > skip.tokens && skip.estimatedSaved < 2100);
    assert.ok(skip.estimatedRewrite > 50000 && skip.estimatedRewrite < 65000);
  });
  await t.test("a qualifying batch is not vetoed again on its last cut", async (t) => {
    const { cuts, writes } = await run(t, { ...smallPair, floor: 1500 });
    assert.equal(writes, 2);
    assert.equal(cuts.length, 2);
    assert.ok(cuts.every((row) => row.saved < 1500));
    assert.ok(cuts[0].saved + cuts[1].saved >= 1500);
  });
  await t.test("partial packing keeps the stock drain instead of double counting a split window", async (t) => {
    const { cuts } = await run(t, {
      floor: 6000, config: { chunkMax: 3300 },
      work(x) {
        for (let i = 0; i < 5; i++) x.round("pack" + i, "ok\n".repeat(1450));
      },
    });
    assert.equal(cuts.length, 3);
    assert.equal(cuts[0].tokens, cuts[1].tokens);
    assert.ok(cuts[0].tokens > cuts[2].tokens);
  });
  const alternatives = {
    shortTail: true,
    work(x) {
      x.round("old", "other\n".repeat(3200));
      x.round("long", "long log line\n".repeat(3700), "read");
    },
  };
  async function checkOpening(t, floor, stop, retainOld) {
    const { x, cuts } = await run(t, { ...alternatives, floor, config: { keepRoundTokens: stop } });
    assert.equal(cuts.length, 1);
    assert.ok(cuts[0].after <= stop);
    const visible = x.session.surface.nodes.map((n) => x.session.eventAt(n).data.message?.toolCallId);
    assert.equal(visible.includes("old"), retainOld);
    assert.ok(!visible.includes("long"));
    assert.ok(visible.includes("recent2"));
    return cuts[0].after;
  }
  await t.test("preserve more prefix if both legal candidates reach the stop line", async (t) => {
    await checkOpening(t, 2000, 62000, true);
  });
  await t.test("charge the read pointer at the stop boundary", async (t) => {
    // Measure the actual card; marker and pointer lengths vary across releases.
    const afterRead = await checkOpening(t, 2000, 62000, true);
    await checkOpening(t, 2000, afterRead - 1, false);
  });
  await t.test("do not fence off older work if the long read alone falls short", async (t) => {
    await checkOpening(t, 2000, 60000, false);
  });
  await t.test("leave the original ranking alone when disabled", async (t) => {
    await checkOpening(t, 0, 62000, false);
  });
  // 224k minus headroom. Only pre-RC hosts also subtract the 8,192 output reserve.
  const line = usesWindowPressure() ? 158464 : 150272;
  for (const delta of [-1, 0]) await t.test("projected pressure " + (line + delta), async (t) => {
    const { cuts } = await run(t, { window: 224000, projected: line + delta });
    assert.equal(cuts.length, delta === 0 ? 1 : 0);
  });
  for (const [name, options] of [
    ["pending model selection before request header changes", { pending: true }],
    ["headless selection without an agent model reader", { pending: "event" }],
    ["near pressure", { window: 160000 }],
    ["route pressure override", { config: {
      modelPolicies: [{ provider: "fixture", model: "gpt-5.4", thresholdRatio: 0.35 }],
    } }],
    ["unknown window", { window: null }],
    ["changed route", { route: "different" }],
    ["sufficient gain", { floor: 100 }],
    ["small gain covers a short suffix", { shortTail: true }],
  ]) await t.test(name, async (t) => {
    assert.equal((await run(t, options)).cuts.length, 1);
  });
});

test("#250: a local cut preserves typed assistant sources for host projection, not shadow text", async t => {
  const x = await setup(t, { engineMode: "local", firstStepPrefix: true, stageFold: false });
  delete x.engine.engineFor; // Use the configured local route rather than the cloud fixture.
  const provider = "local-qwen", model = "Qwen4-35B-A3B";
  Object.assign(x.agent.options, { provider, model });
  x.begin();
  for (let i = 0; i < 16; i++) {
    if (i % 2) x.agent.options.replayState = {
      response: { kind: "pi-ai", version: 2, api: "openai-completions", provider, model,
        stopReason: "toolUse", responseId: "fixture-private-" + i },
      blocks: [{ type: "tool-call" }],
    };
    else delete x.agent.options.replayState;
    x.round("local" + i);
  }
  x.end();
  x.capture();
  const before = x.meter.measure(x.session).totalTokens;
  x.notice({ messages: x.session.deriveMessages(), contextWindow: before + 2400, maxTokens: 0 });
  const originals = new Map(x.session.deriveMessages().filter(m => m.role === "assistant").map(m => [m.id, m]));
  const adapter = {};
  const runtime = Object.assign(Object.create(LlmRuntime.prototype), { adapters: new Map([[provider, { adapter }]]) });
  const summarize = x.engine.summarize.bind(x.engine);
  let checked = false;
  x.engine.summarize = async (input, ...rest) => {
    assert.ok(input.liveCompact);
    // Exercise the real DSH history filter without a transport or model call.
    const { messages } = runtime.forAdapter({ messages: input.messages }, adapter);
    const replies = messages.filter(m => m.role === "assistant");
    assert.ok(replies.some(m => m.source.replayState) && replies.some(m => !m.source.replayState));
    for (const reply of replies) assert.deepEqual(reply, originals.get(reply.id));
    checked = true;
    return summarize(input, ...rest);
  };
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.ok(checked);
  assert.ok(x.meter.measure(x.session).totalTokens < before);
  const card = x.session.snapshotEvents().find(e => e.data?.source?.kind === "spine-checkpoint");
  assert.ok(card);
  assert.doesNotMatch(JSON.stringify(card.data), /fixture-private-/);
  const body = readArchiveText(sessionDir(shadowDirectory(), x.session.id), card.data.source.backupName);
  assert.match(body, /healthy response/);
  assert.doesNotMatch(body, /fixture-private-/);
});

test("#250: refuse an untyped historical assistant before starting the L2 backup", async t => {
  const x = await setup(t, { engineMode: "local", billingMode: "local", stageFold: false });
  delete x.engine.engineFor;
  x.begin();
  for (let i = 0; i < 16; i++) x.round("missing" + i);
  x.end();
  x.capture();
  const before = x.session.seq;
  const total = x.meter.measure(x.session).totalTokens;
  x.notice({ contextWindow: total + 2400, maxTokens: 0 });
  const decisions = t.mock.method(x.engine, "recordDecision");
  const summarize = t.mock.method(x.engine, "summarize");
  const original = x.session.eventAt.bind(x.session);
  t.mock.method(x.session, "eventAt", seq => {
    const event = original(seq);
    if (event?.type !== "assistant/message") return event;
    return { ...event, data: { ...event.data, message: { ...event.data.message, source: undefined } } };
  });
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.ok(decisions.mock.calls.some(c => c.arguments[1].reason === "missing-assistant-source"));
  assert.equal(summarize.mock.callCount(), 0);
  assert.equal(x.session.seq, before);
});

test("hybrid: local cut references the exact archive and raw call", async (t) => {
  const x = await setup(t, { bigGate: 150000 });
  x.begin();
  const preview = (await ingress(x, "huge", huge)).content[0].text;
  const bare = (target) => x.context({ action: "read", target });
  await assert.rejects(bare("huge"));
  for (let n = 0; n < 7; n++) x.round("local" + n);
  const original = x.round("huge", preview);
  for (let n = 7; n < 14; n++) x.round("local" + n);
  x.end();
  x.capture();
  observeUsage(x, { inputTokens: 97000 });
  x.notice({ contextWindow: 20000 });
  const c = x.controller(), p = c.policy, est = p.est;
  assert.ok(c.grant);
  assert.equal(est.prevLatest, 97000);
  const before = x.meter.measure(x.session).totalTokens;
  const unchanged = () => [est.ewmaCompactOut, est.ewmaSummaryRatio, est.ewmaFoldRatio, est.doneCompactions,
    p.rentDone, p.rentSummary, p.rentMixed, p.justCompacted, ...est.deltas];
  p.rentActive = 1000;
  p.rentDone = 800;
  p.rentSummary = 600;
  p.rentMixed = 500;
  const prior = unchanged();
  const hook = c.onLocalPrune.bind(c);
  let expectedActive = p.rentActive;
  c.onLocalPrune = (info, session) => {
    hook(info, session);
    const remaining = x.meter.measure(session).nodes
      .filter(({ seq }) => ["assistant/message", "tool/result"].includes(session.eventAt(seq).type))
      .reduce((sum, n) => sum + n.tokens, 0);
    expectedActive *= remaining / (remaining + info.removedTokens);
  };
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  const card = x.session.snapshotEvents().find((e) => e.data.source?.kind === "spine-checkpoint");
  assert.ok(card);
  const rendered = card.data.content.map((part) => part.text).join("");
  assert.ok(card.data.content[0].text.endsWith("\n\nSpine extract."));
  assert.ok(!rendered.includes("Spine extract.Spine extract."));
  const delta = x.meter.measure(x.session).totalTokens - before;
  assert.ok(delta < 0);
  assert.equal(c.latest, 97000 + delta);
  assert.equal(c.latestFromUsage, true);
  assert.equal(c.latestSurfaceGen, x.session.surface.contentGeneration);
  assert.equal(est.prevLatest, c.latest);
  assert.equal(c.requestSeq, -1);
  assert.equal(c.grant, null);
  assert.deepEqual(unchanged(), prior);
  assert.ok(expectedActive > 0 && expectedActive < 1000);
  assert.equal(p.rentActive, expectedActive);
  assert.ok(!x.session.surface.nodes.includes(original.seq));
  const priorQ = p.getOffloadPrior(), misses = est.archiveMisses;
  const page = await bare("huge#L4200-L4201");
  assert.equal(page.totalLines, huge.split("\n").length);
  assert.deepEqual(page.lines.map((r) => r.text), huge.split("\n").slice(4199, 4201));
  assert.ok(p.getOffloadPrior() > priorQ);
  assert.equal(est.archiveMisses, misses);
  const target = "cut:" + card.data.source.compactionId;
  assert.ok(card.data.content.some((b) => b.text.includes("[shadow:" + target + "]")));
  assert.ok((await x.context({ action: "read", target })).totalLines > 1);
  const id = card.sourceEventSeqs
    .map((n) => x.session.eventAt(n))
    .find((e) => e.type === "tool/result" && e.data.message.toolCallId.startsWith("local")).data
    .message.toolCallId;
  assert.equal((await x.context({ action: "read", target: id })).lines[0].text, "INFO healthy response");
  if (x.engine.answeredRoute != null) {
    const child = await forkFixture(t, x, "inherited-cut");
    const args = { action: "read", target, offset: 2, limit: 5 };
    assert.deepEqual(await child.context(args), await x.context(args));
    assert.equal((await child.context({ action: "read", target: "huge#L6301" })).lines[0].text, "Error: first diagnostic");
  }
});

test("a rewind can refold inherited summaries without opening parent archives", async (t) => {
  const x = await setup(t, { localCut: false });
  if (x.engine.answeredRoute == null) return t.skip("requires a V4 session-data host");
  const { buildForkCreation } = await import("@deepseek-ai/dsh-session-data");
  x.begin();
  for (let i = 0; i < 12; i++) x.round("work" + i, "seed evidence " + i + "\n" + "ok evidence\n".repeat(1700));
  x.end();
  x.begin("next phase");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "protected");
  x.notice({ contextWindow: 40000 });
  const { matches } = await x.context({ action: "find", queries: ["seed evidence"] });
  const outer = outerCall(x);
  const { folded } = await x.context({ action: "fold", changes: [
    { start_id: matches[0].id, end_id: matches[5].id, text: "Decision: keep CSV. " + "evidence ".repeat(650) },
    { start_id: matches[6].id, end_id: matches[11].id, text: "Decision: use UTC. " + "details ".repeat(650) },
  ] }, outer.exec);
  outer.finish();
  const preview = (await ingress(x, "archived", huge)).content[0].text;
  x.round("archived", preview);
  x.end();
  const fork = buildForkCreation(x.session, "rewind-test", {
    at: x.session.seq - 1, meta: { origin: "rewind", parentSession: x.session.id },
  });
  const child = await setup(t, { localCut: false }, {
    header: fork.header, events: fork.options.seed, inheritedEventCount: fork.options.inheritedEventCount,
  }, shadowDirectory());
  child.begin("continue");
  for (let i = 0; i < 3; i++) child.round("new" + i, "protected");
  child.notice({ contextWindow: 1500 });
  const read = (target) => child.context({ action: "read", target });
  await assert.rejects(read(folded[0]), /Inherited.*summary/);
  await assert.rejects(read("ingress:archived"), /Inherited.*preview/);
  const { matches: [a, b] } = await child.context({ action: "find", queries: ["Decision: keep", "Decision: use"] });
  const next = outerCall(child);
  const result = await child.context({ action: "replace", changes: [
    { start_id: a.id, end_id: b.id, text: "Phase complete." },
  ] }, next.exec);
  next.finish();
  const catalog = await read(result.folded[0] + ":catalog");
  const pointers = catalog.lines.filter((l) => l.text.includes("Inherited summary only"));
  assert.equal(pointers.length, 2);
  const prior = await read(pointers[0].text.split(" → ").at(-1));
  assert.ok(prior.lines.some((l) => l.text.includes("Decision: keep CSV")));
  assert.ok(!prior.lines.some((l) => l.text.includes("Decision: use UTC")));
  assert.ok(!prior.lines.some((l) => l.text === "ok evidence"));
  child.end();
  const reopened = await setup(t, { localCut: false }, {
    header: child.session.header, events: [...child.session.snapshotEvents()],
    inheritedEventCount: child.session.inheritedEventCount,
  }, shadowDirectory());
  assert.deepEqual(await reopened.context({ action: "read", target: prior.target }), prior);
});

function assertTiming(x, folds) {
  const events = x.session.snapshotEvents();
  const decisions = readDecisionRows();
  const committed = decisions.filter((d) => d.phase === "cut" && d.result === "committed");
  const starts = events.filter((e) => e.type === "compaction/start");
  const ends = events.filter((e) => e.type === "compaction/end");
  const cards = (kind) => events.filter((e) => e.type === "user/message" && e.data.source?.kind === kind);
  assert.equal(cards("spine-fold").length, folds);
  assert.equal(decisions.filter((d) => d.kind === "stage-fold").length, folds);
  assert.equal(starts.length, committed.length);
  assert.equal(ends.length, committed.length);
  assert.equal(cards("spine-checkpoint").length, committed.length);
  for (const [i, start] of starts.entries()) {
    const card = cards("spine-checkpoint")[i];
    assert.ok(start.seq < card.seq && card.seq < ends[i].seq);
    assert.equal(start.data.compactionId, ends[i].data.compactionId);
    assert.equal(start.data.compactionId, card.data.source.compactionId);
  }
  for (const card of cards("spine-fold")) {
    const price = x.session.eventAt(card.seq - 1);
    assert.equal(price.type, "compaction/prune");
    const { start, end } = price.data.shadowedRange;
    assert.deepEqual(card.surfaceOp, { op: "replace", startSeq: start, endSeq: end });
    assert.deepEqual(card.sourceEventSeqs, [price.seq, ...price.data.shadowedSeqs]);
    assert.ok(card.data.source.foldId);
    assert.equal(card.data.source.foldId, card.data.source.compactionId);
  }
  return committed.length;
}

test("hybrid: single group fold, checkpoint floor and separate lifecycle accounting", async (t) => {
  const x = await setup(t, { bigGate: 150000 });
  x.begin();
  const tool = x.tool();
  assert.deepEqual(tool.parameters.properties.changes.items.required, ["start_id", "text"]);
  assert.match(tool.description, /ONLY when a <live_compact_notice> is present/);
  x.notice();
  x.round("solo", "solo evidence\n".repeat(20000));
  x.end();
  x.begin("continue");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "ok");
  const c = x.controller();
  const before = x.meter.measure(x.session).totalTokens;
  observeUsage(x, { inputTokens: before + 9000, outputTokens: 1500 });
  const req = x.notice({ contextWindow: 30000 });
  const {
    matches: [{ id }],
  } = await x.context({ action: "find", queries: ["solo evidence"] });
  const text = req.messages.at(-1).content[0].text;
  assert.ok(text.includes(id + " ("));
  assert.match(text, /tokens, work: shell pwd/);
  assert.match(text, /Low headroom .*Fold now/);
  assert.ok(!text.includes(id + ".." + id));
  const args = { action: "fold", changes: [{ start_id: id, text: "Single stage complete." }] };
  const outer = outerCall(x);
  const n = x.session.seq;
  const activeTokens = x.meter.measure(x.session).totalTokens - before;
  const result = await x.context(args, { callId: outer.exec.callId });
  assert.equal(c.lastOutputTokens, undefined);
  assert.equal(c.policy.est.ewmaCompactOut, 1150);
  assert.equal(c.latest, x.meter.measure(x.session).totalTokens + 9000 - activeTokens);
  assert.equal(c.policy.est.prevLatest, c.latest);
  assert.equal(c.latestSurfaceGen, x.session.surface.contentGeneration);
  assert.equal(c.grant, null);
  assert.equal(c.requestSeq, -1);
  assert.equal(x.session.seq, n + 2);
  const card = x.session.eventAt(n + 1);
  assert.equal(result.folded[0], "fold:" + card.data.source.foldId);
  assert.ok(isCheckpoint(x.session, card.seq));
  outer.finish();
  const retry = outerCall(x);
  await assert.rejects(x.context(args, retry.exec), /No current fold notice/);
  retry.finish();
  await assert.rejects(
    x.engine.commitSelectedSpan(
      x.agent,
      {
        start: card.seq,
        end: card.seq,
        card: { ok: true, text: "do not overwrite" },
      },
      x.signal,
    ),
    /checkpoint or user boundary/,
  );
  x.engine.pressureContexts.set(x.signal, {});
  try {
    await assert.rejects(
      x.engine.compactRegion(card.seq, card.seq, x.agent, x.signal),
      /only an existing checkpoint/,
    );
  } finally {
    x.engine.pressureContexts.delete(x.signal);
  }
  assert.equal(assertTiming(x, 1), 0);
  for (let n = 0; n < 14; n++) x.round("more" + n);
  x.end();
  x.capture();
  // Exercise the paired lifecycle on both hosts. 0.3's local-only extract
  // uses a separate prune protocol checked by #98 and #104.
  const original = x.engine.summarize.bind(x.engine);
  x.engine.summarize = async (...args) => ({
    ...(await original(...args)),
    provider: "fixture",
    model: "fixture-summary",
  });
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.ok(x.session.surface.nodes.includes(card.seq));
  assert.ok(assertTiming(x, 1) > 0);
  assert.equal(c.latestFromUsage, false);
  assert.equal(c.policy.est.prevLatest, undefined);
});

test("hybrid: all ranges advertised by a long notice fit one fold (#110)", async (t) => {
  const x = await setup(t);
  for (let i = 0; i < 12; i++) {
    x.begin("phase " + i);
    x.round("work" + i);
    x.end();
  }
  x.begin("next phase");
  const req = x.notice({ contextWindow: 12000 });
  const text = req.messages.at(-1).content[0].text;
  const { matches } = await x.context({ action: "find", queries: ["INFO healthy response"] });
  const eligible = matches.map((m) => m.id);
  assert.ok(eligible.length > 8, "fixture must exercise more than eight disjoint ranges");
  const ids = [...text.split("\n")[0].matchAll(/(r\d+) \(\d+ tokens/g)].map((m) => m[1]);
  assert.deepEqual(ids, eligible.slice(0, 8));
  assert.deepEqual([...x.controller().grant.spans.keys()], ids);
  assert.match(text, /1–8 changes/);
  assert.equal(x.tool().parameters.properties.changes.maxItems, 8);
  const outer = outerCall(x);
  const fold = (list) => x.context({
    action: "fold", changes: list.map((start_id) => ({ start_id, text: "Completed " + start_id })),
  }, outer.exec);
  await assert.rejects(fold(eligible.slice(0, 9)), /Expected 1–8 changes/);
  const { folded } = await fold(ids);
  outer.finish();
  assert.equal(folded.length, 8);
});

for (const mode of ["hybrid", "pure"]) test(`${mode}: reject backwards and overlapping folds without changing the surface`, async (t) => {
  const x = await setup(t, { ...(mode === "pure" && { localCut: false }) });
  x.begin();
  for (let i = 0; i < 9; i++) x.round("work" + i);
  x.end();
  x.begin("next phase");
  x.notice({ contextWindow: 3000 });
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 9);
  const change = (a, b, text) => ({ start_id: ids[a], end_id: ids[b], text });
  const outer = outerCall(x);
  const fold = (changes) => x.context({ action: "fold", changes }, outer.exec);
  const pendingSeq = x.session.seq;
  await assert.rejects(fold([change(4, 1, "backwards")]), /end_id precedes start_id/);
  await assert.rejects(fold([change(0, 5, "first"), change(5, 8, "overlap")]), /Protected or stale range/);
  assert.equal(x.session.seq, pendingSeq);
  outer.finish();
});

for (const dual of [false, true]) test("L3 follows the agent loop ESM instance with " +
  (dual ? "both logical and physical peers" : "only the physical peer"), async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "lc-request-brand-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const loop = join(root, "host", "agent-loop");
  const peer = join(root, "host", "node_modules", "@deepseek-ai", "dsh-llm");
  fs.mkdirSync(loop, { recursive: true });
  fs.mkdirSync(peer, { recursive: true });
  fs.writeFileSync(join(loop, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-agent-loop", type: "module" }));
  fs.writeFileSync(join(peer, "package.json"), JSON.stringify({
    name: "@deepseek-ai/dsh-llm", type: "module", exports: { import: "./brand.js", require: "./wrong.cjs" },
  }));
  fs.writeFileSync(join(peer, "brand.js"), [
    "const requests = new WeakSet();",
    "export function markAgentLoopRequest(request) { requests.add(request); return request; }",
    "export function isAgentLoopRequest(request) { return requests.has(request); }",
  ].join("\n"));
  fs.writeFileSync(join(peer, "wrong.cjs"), 'throw Error("the loop uses the import condition");');
  fs.writeFileSync(join(loop, "main.js"), 'export * from "@deepseek-ai/dsh-llm";');
  const logical = join(root, "node_modules", "@deepseek-ai", "dsh-llm");
  if (dual) fs.cpSync(peer, logical, { recursive: true });
  const linked = join(root, "linked-loop");
  fs.symlinkSync(loop, linked, process.platform === "win32" ? "junction" : "dir");
  const manifestPath = join(linked, "package.json");
  const host = await import(pathToFileURL(join(linked, "main.js")).href);
  const profileDir = join(root, "profile");
  const packages = {
    resolution: { profileDir },
    packageOf(name, from) {
      if (name === "@deepseek-ai/dsh-agent-loop" && from === pathToFileURL(join(profileDir, "cordis.yml")).href)
        return { manifestPath };
    },
  };
  const x = await setup(t, {}, undefined, undefined, undefined, packages);
  x.begin();
  for (let i = 0; i < 3; i++) x.round("work" + i, "evidence record\n".repeat(600));
  x.end();
  x.begin("next phase");
  const options = { ...x.agent.options, model: "deepseek-v4-pro", contextWindow: 3000,
    sessionId: x.session.id, messages: Object.freeze([]) };
  const skipped = overrides => {
    const request = host.markAgentLoopRequest(Object.freeze({ ...options, ...overrides }));
    assert.equal(x.llm.stream(request), request);
    assert.equal(x.controller().grant, null);
  };
  skipped({ provider: "magpie-responses", model: "gpt-6.3", api: "magpie-responses" });
  x.engine.liveConfig = { stageFold: false };
  skipped();
  x.engine.liveConfig = {};
  const state = x.engine.stateFor(x.agent);
  state.enabled = false;
  skipped();
  state.enabled = true;
  state.frozen = true;
  skipped();
  state.frozen = false;
  const request = host.markAgentLoopRequest(Object.freeze(options));
  assert.equal(isAgentLoopRequest(request), false, "the two peer instances must actually differ");
  const seq = x.session.seq;
  const delivered = x.llm.stream(request);
  assert.match(delivered.messages.at(-1)?.content[0].text ?? "", /<live_compact_notice>/);
  assert.ok(host.isAgentLoopRequest(delivered), "the host must recognize the replacement too");
  if (dual) {
    const other = await import(pathToFileURL(join(logical, "brand.js")).href);
    assert.ok(!other.isAgentLoopRequest(delivered));
    const alternate = x.llm.stream(other.markAgentLoopRequest(Object.freeze({ ...options })));
    assert.match(alternate.messages.at(-1)?.content[0].text ?? "", /<live_compact_notice>/);
    assert.ok(other.isAgentLoopRequest(alternate));
    assert.ok(!host.isAgentLoopRequest(alternate));
  }
  assert.equal(request.messages.length, 0);
  assert.equal(x.session.seq, seq, "the notice itself is transient");
  assert.equal(x.llm.stream({ ...request }).messages.length, 0, "no identity by shape");
  assert.equal(x.notice(options).messages.length, 0, "the plugin peer cannot brand host requests");
  const ids = [...x.controller().grant.spans.keys()];
  const call = outerCall(x);
  const { folded } = await x.context({ action: "fold", changes: [
    { start_id: ids[0], end_id: ids.at(-1), text: "Finished checking the evidence." },
  ] }, call.exec);
  call.finish();
  assert.equal(x.controller().state.stageFoldCount, 1);
  const page = await x.context({ action: "read", target: folded[0], query: "evidence record", limit: 1 });
  assert.ok(page.lines[0].text.includes("evidence record"));
});

for (const mode of ["hybrid", "pure"]) test(`${mode}: branded transient notice, protected ranges and multi-level fold`, async (t) => {
  const x = await setup(t, { ...(mode === "pure" && { localCut: false }) });
  x.begin();
  for (let i = 0; i < 12; i++)
    x.round("work" + i, "alpha marker " + i + "\n" + "INFO ordinary record\n".repeat(1600));
  x.end();
  x.begin("next phase");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "protected");
  const seq = x.session.seq;
  const req = x.notice({ contextWindow: 80000 });
  assert.equal(x.session.seq, seq);
  assert.ok(isAgentLoopRequest(req));
  assert.match(req.messages.at(-1)?.content[0].text ?? "", /<live_compact_notice>/);
  assert.equal(x.llm.stream({ messages: [], sessionId: x.session.id }).messages.length, 0);
  const { matches } = await x.context({ action: "find", queries: ["alpha marker"] });
  assert.equal(matches.length, 12);
  const change = (a, b, text) => ({ start_id: matches[a].id, end_id: matches[b].id, text });
  const outer = outerCall(x);
  const fold = (changes) => x.context({ action: "fold", changes }, outer.exec);
  const pendingSeq = x.session.seq;
  await assert.rejects(fold([change(0, 2, "first"), change(4, 8, "gap")]), /non-contiguous fold boundary/);
  assert.equal(x.session.seq, pendingSeq);
  const c = x.controller();
  observeUsage(x, { outputTokens: 2800 });
  const before = x.meter.measure(x.session).totalTokens;
  const result = await fold([change(0, 5, "first milestone"), change(6, 11, "second milestone with evidence and follow-up")]);
  outer.finish();
  assert.ok(x.meter.measure(x.session).totalTokens < before);
  assert.equal(result.folded.length, 2);
  const aTokens = c.estimate("first milestone"), bTokens = c.estimate("second milestone with evidence and follow-up");
  const first = Math.round(2800 * aTokens / (aTokens + bTokens));
  const second = Math.round(2800 * bTokens / (aTokens + bTokens));
  assert.equal(c.policy.est.ewmaCompactOut, 0.7 * (0.7 * 1000 + 0.3 * first) + 0.3 * second);
  assert.equal(c.lastOutputTokens, undefined);
  const raw = await x.context({ action: "read", target: result.folded[0], query: "alpha marker 0" });
  assert.equal(raw.lines[0].text, "alpha marker 0");
  x.round("trigger", "active work");
  const notice = x.notice({ contextWindow: 1500 });
  assert.match(notice.messages.at(-1)?.content[0].text ?? "", /x\d+/);
  assert.match(notice.messages.at(-1).content[0].text, /summary: first milestone/);
  assert.ok(c.grant.decision.piggybackFold);
  const summaries = await x.context({ action: "find", queries: ["milestone"] });
  const [a, b] = summaries.matches;
  assert.ok(a.id.startsWith("x") && b.id.startsWith("x"));
  const originalCatalog = await x.context({ action: "read", target: result.folded[0] + ":catalog" });
  const index = (options) => x.context({ action: "read", target: "fold:index", ...options });
  const misses = c.policy.est.archiveMisses;
  const page = await index({ limit: 1 });
  assert.equal(c.policy.est.archiveMisses, misses, "navigation is not a failed reuse prediction");
  assert.equal(page.totalLines, 2);
  assert.match(page.lines[0].text, /first milestone/);
  assert.ok(page.lines[0].text.endsWith(result.folded[0] + ":catalog"));
  assert.ok((await index({ offset: page.nextOffset })).lines[0].text.endsWith(result.folded[1] + ":catalog"));
  const replacement = outerCall(x);
  const nested = await x.context({
    action: "replace",
    changes: [{ start_id: a.id, end_id: b.id, text: "Combined milestones" }],
  }, replacement.exec);
  replacement.finish();
  const catalog = await x.context({ action: "read", target: nested.folded[0] + ":catalog" });
  assert.ok(catalog.lines.some((row) => row.text.includes(result.folded[0])));
  assert.ok(catalog.lines.some((row) => row.text === originalCatalog.lines[0].text));
  const visible = await index({ query: "Combined milestones" });
  assert.equal(visible.totalLines, 1, "replaced cards are not top-level results");
  assert.ok(visible.lines[0].text.endsWith(nested.folded[0] + ":catalog"));
  const children = catalog.lines.filter((row) => row.text.endsWith(":catalog"));
  assert.deepEqual(children.map((row) => row.text.split(" → ").at(-1)), result.folded.map((id) => id + ":catalog"));
  assert.ok(originalCatalog.lines.length > 1);
  assert.ok(!catalog.lines.some((row) => row.text === originalCatalog.lines[1].text), "no flattened child catalog");
  assert.deepEqual(await x.context({ action: "read", target: children[0].text.split(" → ").at(-1) }), originalCatalog);
  const links = catalog.lines.filter((row) => row.text.startsWith("- Prior summary"));
  assert.equal(links.length, 2);
  const evidence = await x.context({ action: "read", target: links[0].text.split(" → ").at(-1) });
  assert.ok(evidence.lines.some((row) => row.text.includes("first milestone")));
  assert.ok(!evidence.lines.some((row) => row.text.includes("second milestone")));
  const combined = x.session.snapshotEvents().find((e) => e.data.source?.foldId === nested.folded[0].slice(5));
  const directory = combined.data.content
    .map((b) => b.text)
    .join("\n")
    .split("<penro_directory>")[1];
  assert.ok(directory.includes(originalCatalog.lines[0].text));
  assert.equal(assertTiming(x, 3), 0);
  x.end();
  if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
});

test("hybrid: fold guidance explains independent work and summary order (#116)", async (t) => {
  const x = await setup(t);
  for (let i = 0; i < 3; i++) {
    x.begin("task " + i);
    x.round("task" + i);
    x.end();
  }
  x.begin("next");
  const notice = x.notice({ contextWindow: 3000 }).messages.at(-1).content[0].text;
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 3);
  assert.match(notice, /r=work.*x=summary/);
  assert.match(notice, /contiguous.*per (kind|type)/);
  assert.match(notice, /not (by )?(numeric|numerical)/);
  assert.match(notice, /Each listed entry .* separate surface block/);
  assert.match(notice, /Never span across entries/);
  assert.match(notice, /listed order without skipping/);
  assert.match(notice, /1–8 changes/);
  const outer = outerCall(x);
  const go = (items, exec) => x.context({ action: "fold", changes: items.map((id) => ({
    start_id: id, text: "Complete " + id,
  })) }, exec);
  const before = x.session.seq;
  const user = x.session.snapshotEvents().find((e) => e.type === "user/message" && e.data.content[0].text === "task 1");
  const crossed = "r" + String(user.seq).padStart(6, "0");
  await assert.rejects(x.context({ action: "fold", changes: [{
    start_id: ids[0], end_id: ids[1], text: "wrong",
  }] }, outer.exec), new RegExp(`Protected or stale range: ${ids[0]}\\.\\.${ids[1]} crosses unlisted user group ${crossed}; submit separate changes`));
  assert.equal(x.controller().grant.retryStep, outer.event.seq);
  await assert.rejects(go([ids[2], ids[0]], outer.exec), (e) => /non-contiguous fold boundary.*work/.test(e.message) && e.message.includes(ids[1]));
  assert.equal(x.session.seq, before);
  outer.finish();
  assert.equal(x.notice({ contextWindow: 3000 }).messages.length, 0);
  x.end();
  x.begin("continue");
  x.controller().observe({ type: "turn/start" }, x.session);
  x.notice({ contextWindow: 3000 });
  const next = outerCall(x);
  assert.equal((await go(ids.slice(0, 2), next.exec)).folded.length, 2);
  next.finish();
});

test("hybrid: active service, stand-down, disabled settings and teardown", async (t) => {
  const x = await setup(t);
  x.begin();
  const inactive = { ...x.agent, ctx: { get: () => ({}) } };
  assert.equal((await ingress(x, "inactive", huge, "bash", { exec: { agent: inactive } })).content, undefined);
  await assert.rejects(x.context({ action: "find", queries: ["test"] }, { agent: inactive }), /active/);
  x.engine.standDown = () => true;
  assert.equal((await ingress(x, "peer", huge)).content, undefined);
  x.engine.standDown = () => false;
  x.engine.liveConfig = { ingressOffload: false, stageFold: false };
  assert.equal((await ingress(x, "off", huge)).content, undefined);
  assert.equal(x.notice().messages.length, 0);
  x.engine.liveConfig = {};
  assert.equal(
    (
      await ingress(x, "vault", huge, "read", {
        exec: { arguments: { file_path: join(shadowDirectory(), "secret") } },
      })
    ).content,
    undefined,
  );
  assert.equal((await ingress(x, "source", "x".repeat(44000), "read")).content, undefined);
  x.engine.clearSessionTables();
  assert.equal(x.tool(), null);
  assert.equal((await ingress(x, "retired", huge)).content, undefined);
});

test("quality: disjoint fold changes cannot jointly revive an open todo (#114)", async (t) => {
  for (const [action, order] of [["fold", [1, 2]], ["replace", [2, 1]]]) {
    const x = await setup(t);
    x.begin();
    for (const [i, status] of ["pending", "completed", "completed"].entries()) {
      x.round("list-" + i, "record\n".repeat(2500), "todo_write", {
        todos: [{ content: "task", status }],
      });
    }
    x.end();
    x.begin("continue");
    x.notice({ contextWindow: 3000 });
    const ids = [...x.controller().grant.spans.keys()];
    assert.equal(ids.length, 3);
    const outer = outerCall(x);
    const before = x.session.seq;
    const nodes = [...x.session.surface.nodes];
    const fold = (items) => x.context({ action, changes: items.map((i) => ({
      start_id: ids[i], text: "Completed tasks",
    })) }, outer.exec);
    await assert.rejects(fold(order), /Combined fold would remove or revive an open todo list/);
    assert.equal(x.controller().grant.retryStep, outer.event.seq);
    assert.equal(x.session.seq, before);
    assert.deepEqual(x.session.surface.nodes, nodes);
    const dir = sessionDir(shadowDirectory(), x.session.id);
    assert.ok(!fs.existsSync(dir) || !fs.readdirSync(dir).some((name) => name.startsWith("fold-")));
    // Removing the older two updates keeps the newest completed list visible.
    assert.equal((await fold([0, 1])).folded.length, 2);
    outer.finish();
    x.end();
    if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
  }
});

test("quality: keep genuine user constraints despite echoes; compact only exact repeated highlights", async () => {
  const { buildCard, pointerOnlyText } = await import("../plan.js");
  const line = "必须保留原始版本。";
  const edit = "改为保留第二版。";
  const user = (seq, text) => ({ seq, text, role: "user", source: { kind: "user" } });
  const users = [user(1, line), user(2, line), user(3, edit), user(4, line)];
  const card = buildCard("", line, users);
  assert.equal(card.ok, true);
  const highlights = card.text.split("Kept lines:\n").at(-1).split("\n工具证据:")[0];
  assert.deepEqual(highlights.split("\n"), [line, edit, line].map((s) => "- [user] " + s));
  for (const text of [card.text, pointerOnlyText(users)]) {
    const quoted = text.split("\n").filter((s) => s.startsWith("seq "));
    assert.deepEqual(quoted, users.map((u) => `seq ${u.seq}: ${JSON.stringify(u.text)}`));
  }
  const mixed = buildCard("", "", [user(5, line), { role: "tool", text: line, seq: 7, toolCallId: "cmd" }]);
  assert.ok(mixed.text.includes("- [user] " + line));
  assert.ok(mixed.text.includes("- [tool] " + line));
  const distinct = buildCard("", "", [user(6, "first\n" + line), user(7, line + "\nsecond")]);
  assert.equal(distinct.text.split("- [user] " + line).length - 1, 2);
  const notice = { role: "user", pluginNotice: true, text: line, seq: 8 };
  assert.ok(!buildCard("", "", [notice]).text.includes("- [user] " + line));
});

test("hybrid: archive failure, active todo and sibling calls cannot change a surface", async (t) => {
  const x = await setup(t);
  x.begin();
  x.round("todo", "count: 1", "todo_write", { todos: [{ content: "unfinished", status: "in_progress" }] });
  for (let i = 0; i < 12; i++) x.round("huge" + i, "marker\n" + "tool execution ok\n".repeat(1300));
  x.end();
  x.begin();
  x.notice({ contextWindow: 50000 });
  const { matches } = await x.context({ action: "find", queries: ["marker", "unfinished"] });
  assert.ok(matches.length && matches.every((m) => !m.cue.includes("unfinished")));
  const change = { start_id: matches[0].id, end_id: matches.at(-1).id, text: "Complete." };
  const outer = outerCall(x);
  const before = [...x.session.surface.nodes];
  const args = { action: "fold", changes: [change] };
  await assert.rejects(x.context(args, { ...outer.exec, parent: {}, rootCallId: "unmatched" }), /alone/);
  const root = shadowDirectory();
  const bad = join(x.root, "plain");
  fs.writeFileSync(bad, "file");
  process.env.SPINE_SHADOW_DIR = bad;
  try {
    await assert.rejects(x.context(args, outer.exec));
  } finally {
    process.env.SPINE_SHADOW_DIR = root;
  }
  assert.deepEqual(x.session.surface.nodes, before);
  outer.finish();
});

test("hybrid: preflight refuses an oversized second archive before writing the first", async (t) => {
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });
  const x = await setup(t);
  process.env.SPINE_SHADOW_MAX_BYTES = "100000";
  x.begin();
  x.round("first", "first archive evidence\n".repeat(400));
  x.round("oversized", "oversized archive evidence\n".repeat(6000));
  x.end();
  x.begin("next phase");
  x.notice({ contextWindow: 12000 });
  const c = x.controller(), ids = [...c.grant.spans.keys()];
  assert.equal(ids.length, 2);
  const outer = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [] }, outer.exec), /Expected 1–8 changes/);
  assert.equal(c.grant.retryStep, outer.event.seq);
  const dir = sessionDir(shadowDirectory(), x.session.id);
  const nodes = [...x.session.surface.nodes], seq = x.session.seq;
  const foldCount = x.engine.stateFor(x.agent).stageFoldCount;
  const files = () => fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const before = files();
  const unlink = t.mock.method(fs, "unlinkSync");
  const grant = c.grant;
  await assert.rejects(x.context({ action: "fold", changes: ids.map((start_id) => ({
    start_id, text: "Completed " + start_id,
  })) }, outer.exec), /Unknown or unavailable session archive/);
  assert.ok(!unlink.mock.calls.some((c) => String(c.arguments[0]).startsWith(join(dir, "fold-"))));
  unlink.mock.restore();
  assert.deepEqual(files(), before);
  assert.deepEqual(x.session.surface.nodes, nodes);
  assert.equal(x.session.seq, seq);
  assert.equal(grant.retryStep, undefined, "archive admission must consume any validation retry");
  assert.equal(c.grant, null);
  assert.equal(x.engine.stateFor(x.agent).stageFoldCount, foldCount);
  outer.finish();
});

async function foldFixture(t) {
  const x = await setup(t);
  x.begin();
  x.round("ptc-source", "PTC evidence\n".repeat(8000));
  x.end();
  x.begin("next phase");
  x.notice({ contextWindow: 12000 });
  const c = x.controller();
  assert.ok(c.grant);
  const [id] = c.grant.spans.keys();
  return { x, c, changes: [{ start_id: id, text: "Completed stage and evidence." }] };
}

function ptcEvent(x, type, outerId, subCallId, name = "live_compact_context") {
  return x.append(type, { rootCallId: outerId, parentCallId: outerId, subCallId, name, arguments: {},
    ...(type === "tool/ptc-dispatch" && { isError: false, content: [block("done")] }),
  });
}

function guardReason(x, extra) {
  const exec = { agent: x.agent, name: "bash", arguments: {}, signal: x.signal, ...extra };
  const denial = typeof x.tools.guardReason === "function" ? x.tools.guardReason(exec)
    : x.tools.checkGuards(exec);
  // 0.2.2 returns a reason string, 0.3+ wraps it in a denial object.
  return typeof denial === "string" ? denial : denial?.reason;
}

for (const action of ["fold", "replace"]) {
  test(`hybrid PTC: solo ${action} retains its outer call and seals every later context action`, async (t) => {
    const { x, c, changes } = await foldFixture(t);
    const outer = outerCall(x, { name: "run_code" });
    const exec = { parent: {}, rootCallId: outer.exec.callId, callId: outer.exec.callId + ":ptc:1" };
    ptcEvent(x, "tool/ptc-dispatch-start", exec.rootCallId, exec.callId);
    const result = await x.context({ action, changes }, exec);
    assert.equal(result.folded.length, 1);
    assert.ok(x.session.surface.nodes.includes(outer.event.seq), "pending outer assistant remains on the surface");
    const nodes = [...x.session.surface.nodes], seq = x.session.seq;
    const metrics = [x.engine.stateFor(x.agent).stageFoldCount, x.engine.stateFor(x.agent).recallCount,
      x.engine.stateFor(x.agent).ingressOffloadCount, c.policy.est.archiveMisses, c.pending.size];
    for (const suffix of ["", ":next"]) for (const action of ["read", "find", "fold", "replace"]) {
      await assert.rejects(x.context({ action, target: result.folded[0], queries: ["PTC"], changes },
        { ...exec, callId: exec.callId + suffix }), /Fold must be called alone/);
    }
    const sibling = { parent: {}, rootCallId: exec.rootCallId, callId: exec.rootCallId + ":ptc:2" };
    assert.equal(guardReason(x, sibling), "Fold must be called alone");
    assert.equal(guardReason(x, { callId: "unrelated", rootCallId: "unrelated" }), undefined);
    assert.equal((await ingress(x, sibling.callId, huge, "bash", { exec: sibling })).content, undefined);
    assert.deepEqual(x.session.surface.nodes, nodes);
    assert.equal(x.session.seq, seq);
    assert.deepEqual([x.engine.stateFor(x.agent).stageFoldCount, x.engine.stateFor(x.agent).recallCount,
      x.engine.stateFor(x.agent).ingressOffloadCount, c.policy.est.archiveMisses, c.pending.size], metrics);
    ptcEvent(x, "tool/ptc-dispatch", exec.rootCallId, exec.callId);
    outer.finish();
    if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
  });

  test(`hybrid PTC: ${action} rejects stale, multiple, and prior sibling calls without a replacement`, async (t) => {
    for (const scenario of ["missing", "stale", "multi", "unfinished-multi", "non-ptc-parent", "same-id-parent", "sibling-start", "sibling-result"]) {
      await t.test(scenario, async (t) => {
        const { x, c, changes } = await foldFixture(t);
        let unfinished;
        if (scenario === "unfinished-multi") unfinished = outerCall(x, { name: "bash",
          siblings: [{ id: "unfinished-sibling", name: "read", arguments: "{}" }],
        });
        let outer;
        if (unfinished) {
          const id = "pending-compact";
          const data = unfinished.event.data;
          const event = x.append("assistant/message", { ...data, message: { ...data.message,
            content: [{ type: "tool-call", id, name: "run_code", arguments: "{}" }],
          } }, { surfaceOp: "append" });
          outer = { event, exec: { callId: id, rootCallId: id } };
        } else if (scenario !== "missing") outer = outerCall(x, { name: scenario === "non-ptc-parent" ? "live_compact_context" : "run_code",
          ...(scenario === "multi" && { siblings: [{ id: "parallel-outer", name: "run_code", arguments: "{}" }] }),
        });
        const rootCallId = scenario === "stale" ? "older-root" : outer?.exec.callId ?? "absent-root";
        const exec = { parent: {}, rootCallId, callId: scenario === "same-id-parent" ? rootCallId : rootCallId + ":ptc:1" };
        if (scenario.startsWith("sibling-")) ptcEvent(x,
          scenario === "sibling-start" ? "tool/ptc-dispatch-start" : "tool/ptc-dispatch",
          rootCallId, rootCallId + ":ptc:0", "bash");
        const nodes = [...x.session.surface.nodes], seq = x.session.seq;
        await assert.rejects(x.context({ action, changes }, exec), /Fold must be called alone/);
        assert.deepEqual(x.session.surface.nodes, nodes);
        assert.equal(x.session.seq, seq);
        assert.ok(!c.sealed(exec));
        assert.equal(x.session.snapshotEvents().some((e) => e.data.source?.kind === "spine-fold"), false);
        outer?.finish?.();
        unfinished?.finish();
      });
    }
  });
}

test("hybrid PTC: seal is installed before append callbacks and remains while durable flush is pending", async (t) => {
  const { x, c, changes } = await foldFixture(t);
  const outer = outerCall(x, { name: "run_code" });
  const exec = { parent: {}, rootCallId: outer.exec.callId, callId: outer.exec.callId + ":ptc:1" };
  ptcEvent(x, "tool/ptc-dispatch-start", exec.rootCallId, exec.callId);
  const sibling = { ...exec, callId: exec.rootCallId + ":ptc:2" };
  let release, atAppend;
  x.ctx.sessions.flush = () => new Promise((resolve) => { release = resolve; });
  const append = x.session.append.bind(x.session);
  x.session.append = (type, ...rest) => {
    if (type === "compaction/prune") atAppend = guardReason(x, sibling);
    return append(type, ...rest);
  };
  const fold = x.context({ action: "fold", changes }, exec);
  assert.equal(atAppend, "Fold must be called alone");
  assert.equal(typeof release, "function");
  assert.equal(c.busy, true);
  assert.equal(guardReason(x, sibling), "Fold must be called alone");
  await assert.rejects(x.context({ action: "find", queries: ["PTC"] }, sibling), /Fold must be called alone/);
  release();
  await fold;
  assert.equal(c.busy, false);
  ptcEvent(x, "tool/ptc-dispatch", exec.rootCallId, exec.callId);
  outer.finish();
});

test("hybrid PTC: notices use the exact transport guidance only for a sole run_code surface", async (t) => {
  const { x, c } = await foldFixture(t);
  const native = "Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.";
  const ptc = "Call run_code alone with only await tools.live_compact_context({action:'fold',changes:[{start_id,end_id,text}]}). Use tools.live_compact_context({action:'find',queries:[...]}) to inspect groups.";
  const service = x.engine.hostService.bind(x.engine);
  for (const api of ["getAll", "wireSchemas"]) for (const names of [["run_code"], ["run_code", "read"], ["read"]]) {
    const tools = {
      get(name, agent) { assert.equal(agent, x.agent); return names.includes(name) ? { name } : undefined; },
      [api](agent) { assert.equal(agent, x.agent); const entries = names.map((name) => ({ name }));
        return api === "wireSchemas" ? { schemas: entries } : entries; },
    };
    x.engine.hostService = (name) => name === "tools" ? tools : service(name);
    c.invalidateGrant();
    const text = x.notice({ contextWindow: 12000 }).messages.at(-1).content[0].text;
    assert.ok(text.includes(names.length === 1 && names[0] === "run_code" ? ptc : native));
    assert.equal(text.includes(ptc), names.length === 1 && names[0] === "run_code");
  }
});

test("hybrid: a fresh reader can read a pre-existing raw result on its first call", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const x = await setup(t);
  x.begin();
  x.round("earlier", "synthetic first line\nmore", "run_code");
  x.end();
  x.capture();
  const code = [
    'import { readArchive } from "./penro-vault.js";',
    'import assert from "node:assert/strict";',
    'const message = { toolCallId: "earlier", content: [{ type: "text", text: "synthetic first line\\nmore" }] };',
    'const session = { id: process.argv[1], snapshotEvents: () => [{ type: "tool/result", data: { message } }] };',
    'const read = () => readArchive(session, { target: "earlier", limit: 1 }, (s) => s.length);',
    'assert.equal(read().lines[0].text, "synthetic first line");',
    'assert.equal(read().lines[0].text, "synthetic first line");',
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "-e", code, x.session.id], {
    cwd: new URL("../", import.meta.url), stdio: "pipe",
  });
});

test("hybrid: exact long-line pagination, SHA tampering and bounded stats", async (t) => {
  const x = await setup(t);
  x.begin();
  const line = "0123456789".repeat(13000);
  const target = "ingress:long";
  assert.ok((await ingress(x, "long", line)).content);
  const page = await x.context({ action: "read", target });
  assert.equal(page.nextOffset, 1);
  assert.ok(page.nextColumn > 0);
  assert.ok(x.controller().estimate(JSON.stringify(page)) <= 4000);
  const next = await x.context({ action: "read", target, offset: page.nextOffset, column: page.nextColumn });
  assert.equal(next.lines[0].text, line.slice(page.nextColumn, page.nextColumn + next.lines[0].text.length));
  const dir = sessionDir(shadowDirectory(), x.session.id);
  const file = archiveNames(dir).find((n) => n.endsWith(".raw"));
  corruptArchive(dir, file);
  await assert.rejects(x.context({ action: "read", target }));
  const { execFileSync } = await import("node:child_process");
  const stats = (...flags) =>
    execFileSync(process.execPath, ["bin/dsh-live-compact.js", "stats", ...flags], { encoding: "utf8" });
  const measured = JSON.parse(stats("--json"));
  assert.equal(measured.ingressOffloadCount, 1);
  assert.equal(measured.recallCount, 2);
  assert.match(stats(), /^cuts 0\nsaved 0\nrewrite 0\ningress 1 /);
});

test("hybrid: ingress keeps the actual shell exit status at the preview boundary", async (t) => {
  const { buildCard, exitCodeOf, isToolFailure, toolEvidenceLine } = await import("../plan.js");
  const x = await setup(t);
  x.begin();
  const log = "ordinary output\n".repeat(2100);
  const foreground = (exitCode) => ({ value: { kind: "foreground", exitCode } });
  for (const [id, tool, original, result, expected] of [
    ["legacy", "bash", log + "[exit code: 1]", {}, 1],
    ["win", "pwsh", log.trimEnd() + "\r\n[exit code: -1]\r\n", foreground(-1), -1],
    ["value", "bash", log, foreground(7), 7],
    ["zero", "pwsh", log + "[exit code: 9]", foreground(0), 0],
    ["old-style", "shell", log + "[Command finished with exit code 3]", {}, 3],
    ["json", "pwsh", JSON.stringify({ kind: "foreground", stdout: { text: log }, exitCode: 2 }), {}, 2],
    ["quoted", "bash", log + "[exit code: 1]\nmore output", {}, null],
    ["file", "read", log.repeat(3) + "[exit code: 1]", {}, null],
    ["explicit", "bash", log, { isError: true }, null],
    ["cancelled", "pwsh", log, { value: { kind: "foreground", exitCode: 0, timedOut: true } }, null],
    ["background", "bash", log + "[exit code: 9]", { value: { kind: "promoted" } }, null],
  ]) {
    const saved = x.controller()?.state.ingressSavedTokens ?? 0;
    const out = await ingress(x, id, original, tool, { result });
    assert.ok(out.content, id);
    const text = out.content[0].text;
    const c = x.controller();
    assert.equal(c.state.ingressSavedTokens - saved, c.estimate(original) - c.estimate(text), id);
    assert.ok(text.includes(`[shadow:ingress:${id}]`));
    if (expected !== null) assert.ok(text.endsWith(`\n[exit code: ${expected}]`), id);
    if (id === "win") {
      assert.equal(text.split("[exit code: -1]").length, 2);
      assert.ok(!text.includes("\r\n[shadow:"));
    }
    assert.equal(exitCodeOf(text), expected, id);
    const failed = !!result.isError || (expected !== null && expected !== 0);
    assert.equal(isToolFailure(text, result.isError), failed, id);
    const span = { role: "tool", toolCallId: id, name: tool, text, turn: 1, isError: !!result.isError };
    const evidence = toolEvidenceLine(span);
    assert.equal(evidence.includes("失败"), failed, id);
    if (expected === 0) assert.match(evidence, /退出 0/);
    const card = buildCard(text, "", [span]);
    assert.ok(card.text.includes(evidence), id);
    if (failed) assert.ok(!card.text.includes(`完成 [${id}]`));
    if (id === "legacy") {
      assert.equal(text.split("[exit code: 1]").length, 2);
      const tail = await x.context({ action: "read", target: "ingress:legacy#L2101" });
      assert.equal(tail.lines[0].text, "[exit code: 1]");
      assert.equal(tail.totalLines, 2101);
    }
  }
});

async function revisionResult(x, id, raw, table, name = "table_source", opts = {}) {
  const { createAssistantMessage, createToolResultMessage } = await import("@deepseek-ai/dsh-llm");
  const pair = x.nextStep();
  const meta = opts.meta ?? (table ? { liveCompact: { table } } : {});
  const args = opts.args ?? {};
  const call = { name, arguments: JSON.stringify(args) };
  x.append("step/start", pair);
  x.append("assistant/message", { ...pair, stream: [], message: createAssistantMessage({
    source: x.agent.options, content: [{ type: "tool-call", id, ...call }],
  }) }, { surfaceOp: "append" });
  const start = x.append("tool/call", { ...pair, callId: id, ...call });
  for (const [i, child] of (opts.children ?? []).entries()) {
    const dispatch = { rootCallId: id, parentCallId: id, subCallId: id + ":ptc:" + i, ...child };
    x.append("tool/ptc-dispatch-start", dispatch);
    x.append("tool/ptc-dispatch", { ...dispatch, isError: false, content: [block(raw)] });
  }
  const response = await ingress(x, id, raw, name, { exec: { arguments: args }, result: { meta, value: opts.value } });
  const content = response.content ?? [block(raw)];
  const result = x.append("tool/result", { ...pair, meta, message: createToolResultMessage({
    callId: id, content, isError: false,
  }) }, { surfaceOp: "append", sourceEventSeqs: [start.seq] });
  x.append("step/end", pair);
  return { seq: result.seq, view: content.map(b => b.text).join("\n") };
}

const revisionRows = value => Array.from({ length: 1600 }, (_, i) =>
  `{"k":"row-${i}","n":${i === 731 ? value : i / 7},"id":9007199254740993}`);
const tableV = (revision, extra) => ({ version: 1, id: "assembly", revision, ...extra });
const encodeRows = rows => "[" + rows.join(",") + "]";

test("table revisions: only a proven predecessor can supply an exact edit, full originals remain independent", async t => {
  const x = await setup(t);
  x.begin("Continue");
  x.notice({ contextWindow: 32000 });
  const first = revisionRows("-12.875"), second = revisionRows("240.500");
  const old = await revisionResult(x, "old", encodeRows(first), tableV(1));
  const next = await revisionResult(x, "next", encodeRows(second), tableV(2, { base: { callId: "old", revision: 1 } }));
  assert.ok(next.view.includes("assembly@2"));
  assert.ok(next.view.includes("assembly@1"));
  assert.ok(next.view.includes(second[731]));
  assert.ok(!next.view.includes("-12.875"));
  assert.ok(x.controller().estimate(next.view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
  for (const [id, rows] of [["old", first], ["next", second]]) {
    const column = encodeRows(rows).indexOf(rows[731]);
    const read = await x.context({ action: "read", target: id, column, limit: 1 });
    assert.ok(read.lines[0].text.startsWith(rows[731]));
  }
  const wrong = await revisionResult(x, "stale", encodeRows(first), tableV(3, { base: { callId: "old", revision: 1 } }));
  assert.doesNotMatch(wrong.view, /Table delta/);
  assert.match(wrong.view, /unverified/i);
  assert.ok(old.seq < next.seq);
});

test("table revisions: stale dependencies invalidate the comparison and another producer is not a base", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const data = encodeRows(revisionRows("0"));
  const dep = { id: "foundation", revision: 1, callId: "floor1" };
  await revisionResult(x, "floor1", "[0]", { version: 1, id: "foundation", revision: 1 });
  await revisionResult(x, "a", data, tableV(1, { dependsOn: [dep] }));
  await revisionResult(x, "floor2", "[1]", { version: 1, id: "foundation", revision: 2 });
  const stale = await revisionResult(x, "b", data, tableV(2, { base: { callId: "a", revision: 1 }, dependsOn: [dep] }));
  assert.match(stale.view, /dependency.*unverified/i);
  assert.doesNotMatch(stale.view, /Table delta/);
  const other = await revisionResult(x, "c", data, tableV(3, { base: { callId: "b", revision: 2 } }), "other_source");
  assert.doesNotMatch(other.view, /Table delta/);
});

test("table revisions: follow a bounded dependency chain and reject a superseded grandparent", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const parent = { version: 1, id: "ground", revision: 1 };
  await revisionResult(x, "g1", "[0]", parent);
  const ref = { id: "joint", revision: 1, callId: "j1" };
  await revisionResult(x, "j1", "[1]", { version: 1, id: ref.id, revision: 1,
    dependsOn: [{ id: parent.id, revision: 1, callId: "g1" }] });
  const a = encodeRows(revisionRows("-0")), b = encodeRows(revisionRows("-1.25"));
  await revisionResult(x, "v1", a, tableV(1, { dependsOn: [ref] }));
  const current = await revisionResult(x, "v2", b, tableV(2, { base: { revision: 1, callId: "v1" }, dependsOn: [ref] }));
  assert.match(current.view, /Table delta/);
  await revisionResult(x, "g2", "[1]", { ...parent, revision: 2 });
  const changed = await revisionResult(x, "v3", a, tableV(3, { base: { revision: 2, callId: "v2" }, dependsOn: [ref] }));
  assert.match(changed.view, /dependency.*unverified/i);
  assert.doesNotMatch(changed.view, /Table delta/);
});

test("table revisions: missing archive or a racing edit cannot publish a stale delta", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const full = encodeRows(revisionRows("240.500"));
  await revisionResult(x, "base", encodeRows(revisionRows("-0")), tableV(1));
  const dir = sessionDir(shadowDirectory(), x.session.id);
  const raw = archiveNames(dir).find(n => n.startsWith("ingress-") && n.endsWith(".raw"));
  corruptArchive(dir, raw);
  const second = await revisionResult(x, "second", full, tableV(2, { base: { revision: 1, callId: "base" } }));
  assert.match(second.view, /unverified/i);
  assert.doesNotMatch(second.view, /Table delta/);
  assert.ok((await x.context({ action: "read", target: "second", column: full.indexOf("240.500"), limit: 1 })).lines[0].text.startsWith("240.500"));
  const change = x.engine.tableChange.bind(x.engine);
  t.mock.method(x.engine, "tableChange", async (...args) => {
    const notice = await change(...args);
    x.append("request/header", { header: { config: x.agent.options }, reason: "series" });
    return notice;
  });
  const third = await revisionResult(x, "third", full, tableV(3, { base: { revision: 2, callId: "second" } }));
  assert.equal(third.view, full);
});

test("table revisions: ambiguous IDs, unsupported metadata and missing bases never imply an update", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const raw = encodeRows(revisionRows("-0"));
  await revisionResult(x, "one", raw, tableV(1));
  const plain = await revisionResult(x, "same-shape", raw, undefined);
  assert.doesNotMatch(plain.view, /Table delta|predecessor unverified/);
  const base = { callId: "one", revision: 1 };
  for (const [i, decl] of [tableV(2, { base, version: 9 }), tableV(2, { base: { ...base, callId: "missing" } }),
    tableV(3, { base, dependsOn: [{ ...base, id: "assembly" }] })].entries()) {
    const result = await revisionResult(x, "bad-" + i, raw, decl);
    assert.doesNotMatch(result.view, /Table delta/);
  }
});

test("table revisions: separated edits retain both current rows with or without declarations", async t => {
  const first = revisionRows("-12.875"), second = revisionRows("240.5000");
  second[1400] = second[1400].replace("200,", "209.50,");
  for (const declared of [false, true]) {
    const x = await setup(t);
    x.begin("继续建塔");
    x.notice({ contextWindow: 32000 });
    await revisionResult(x, "old", encodeRows(first), declared ? tableV(1) : undefined);
    const meta = declared ? tableV(2, { base: { callId: "old", revision: 1 } }) : undefined;
    const { view } = await revisionResult(x, "new", encodeRows(second), meta);
    for (const i of [731, 1400]) {
      assert.ok(view.includes(second[i]), `missing row ${i}, declared=${declared}`);
      assert.ok(!view.includes(first[i]));
    }
    assert.equal(view.includes("Table delta"), declared);
    if (!declared) assert.match(view, /observation.*not a version/i);
    assert.ok(x.controller().estimate(view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
    const page = await x.context({ action: "read", target: "new", column: encodeRows(second).indexOf(second[1400]), limit: 1 });
    assert.ok(page.lines[0].text.startsWith(second[1400]));
  }
});

test("table revisions: ordinary calls never borrow a different source, scope, or invalid declaration", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const old = encodeRows(revisionRows("0")), next = encodeRows(revisionRows("42.5000"));
  const send = (id, body, name, args, table) => revisionResult(x, id, body, table, name, { args });
  await send("first", old, "mcp__cad__list", { file: "a", offset: 0 });
  const other = await send("other", next, "mcp__cad__other", { file: "a", offset: 0 });
  const page = await send("page", next, "mcp__cad__list", { file: "a", offset: 1 });
  const file = await send("file", next, "mcp__cad__list", { file: "b", offset: 0 });
  const invalid = await send("invalid", next, "mcp__cad__list", { file: "b", offset: 0 }, { version: 2 });
  for (const { view } of [other, page, file, invalid]) assert.doesNotMatch(view, /Table delta|observation|42[.]5000/);
  const same = await send("another", old, "plain_table", { file: "c", offset: 0 });
  const comparable = await send("matching", next, "plain_table", { offset: 0, file: "c" });
  assert.doesNotMatch(same.view, /observation/i);
  assert.match(comparable.view, /42[.]5000/);
  assert.doesNotMatch(comparable.view, /Table delta|assembly@|"file":"c"/);
});

test("table revisions: multiple insertions and deletions reconstruct in base coordinates", async () => {
  const { tableDelta, applyDelta } = await import("../penro-revisions.js");
  const before = revisionRows("-0");
  const after = before.slice();
  after.splice(1411, 2);
  after.splice(721, 1, '{"z":1.20e-5,"z":-0}');
  after.splice(102, 0, '[1,2,3]', '"quoted, ]"');
  const changes = tableDelta(encodeRows(before), encodeRows(after));
  assert.equal(changes.length, 3);
  assert.equal(applyDelta(encodeRows(before), changes), encodeRows(after));
  assert.ok(changes.every(edit => edit.insert.length <= 2));
});

test("table revisions: nested arrays use exact paths and preserve both distant current values", async t => {
  const x = await setup(t);
  x.begin("Next step");
  x.notice({ contextWindow: 32000 });
  const emit = (id, a, b) => {
    const raw = `{"a.b":{"组":${encodeRows(a)}},"a":{"b":{"组":${encodeRows(b)}}}}`;
    assert.equal(JSON.parse(raw)["a.b"]["组"].length, a.length);
    return revisionResult(x, id, raw);
  };
  const before = revisionRows("-12.875"), first = revisionRows("240.5000"), second = revisionRows("-8.050e+2");
  await emit("base", before, before);
  const { view } = await emit("edited", first, second);
  assert.ok(view.includes('$["a.b"]["组"][731] ' + first[731]));
  assert.ok(view.includes('$["a"]["b"]["组"][731] ' + second[731]));
  assert.doesNotMatch(view, /-12[.]875|Table delta/);
  assert.ok(x.controller().estimate(view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
  const skip = await revisionResult(x, "renamed", `{"other":${encodeRows(before)}}`);
  assert.doesNotMatch(skip.view, /observation|-12[.]875/);
});

test("table revisions: outer scalars stay with the row, including changed units and exact numeric context", async t => {
  const x = await setup(t);
  x.begin("继续建塔");
  x.notice({ contextWindow: 32000 });
  const make = (n, unit, origin) => `{"a.b":{"basis":${origin}},"a":{"b":{"basis":-0}},` +
    `"measure":"${unit}","snapshot":9007199254740993,"parts":${encodeRows(revisionRows(n))}}`;
  await revisionResult(x, "old", make("-12.875", "mm", "-300.1250"));
  const raw = make("240.5000", "cm", "317.1250");
  const { view } = await revisionResult(x, "now", raw);
  for (const literal of ['$["measure"] "cm"', '$["a.b"]["basis"] 317.1250', '$["a"]["b"]["basis"] -0',
    '$["snapshot"] 9007199254740993', '$["parts"][731] ' + revisionRows("240.5000")[731]])
    assert.ok(view.includes(literal), literal);
  assert.doesNotMatch(view, /"mm"|-300[.]1250|-12[.]875|9007199254740992|Table delta/);
  const read = await x.context({ action: "read", target: "now", column: raw.indexOf("317.1250"), limit: 1 });
  assert.ok(read.lines[0].text.startsWith("317.1250"));
  const scalar = await revisionResult(x, "scalar", make("240.5000", "m", "3.171250e+2"));
  assert.ok(scalar.view.includes('$["measure"] "m"') && scalar.view.includes('$["a.b"]["basis"] 3.171250e+2'));
  assert.doesNotMatch(scalar.view, /"cm"|317[.]1250|Table delta/);
});

test("table revisions: outer scalars cannot revive absent values or manufacture ambiguous paths", async () => {
  const { revisionText, priceNotice } = await import("../penro-revisions.js");
  const before = '{"label":"previous","rows":[1,2,3,4,5]}';
  const hint = raw => priceNotice(revisionText("test", { inline: before, observation: true }, raw), s => Math.ceil(s.length / 4));
  const fresh = hint('{"u":null,"flag":false,"rows":[1,2,3,4,6]}');
  assert.ok(fresh.includes('$["u"] null') && fresh.includes('$["flag"] false'));
  assert.doesNotMatch(fresh, /previous"/);
  assert.match(fresh, /partial|absent|missing/i);
  assert.equal(hint('{"unit":"m","\\u0075nit":"mm","rows":[1,2,3,4,6]}'), undefined);
  assert.equal(hint('{"unit":"m","renamed":[1,2,3,4,6]}'), undefined);
  const big = hint(`{"label":"unfit-${"z".repeat(3000)}","rows":[1,2,3,4,6]}`);
  assert.match(big, /partial/i);
  assert.ok(big.includes('$["rows"] [1,2,3,4,6]'));
  assert.doesNotMatch(big, /unfit-|"previous"/);
});

test("table revisions: fair coverage is independent of key order before worker and host limits", async () => {
  const { revisionText, priceNotice } = await import("../penro-revisions.js");
  const source = (reverse, updated) => {
    const marks = Array.from({ length: 500 }, (_, i) => `{"k":${i},"m":${updated && i >= 212 && i < 242 ? i + ".2500" : i}}`);
    const entries = [`"marks":${encodeRows(marks)}`, `"parts":${encodeRows(revisionRows(updated ? "240.5000" : "-12.875"))}`];
    return `{"unit":"${updated ? "cm" : "mm"}",${(reverse ? entries.reverse() : entries).join(",")}}`;
  };
  for (const meter of [s => Math.ceil(s.length / 4), s => Math.ceil(s.length / 2)]) {
    const hints = [false, true].map(reverse => {
      const request = { inline: source(reverse, false), observation: true };
      const result = priceNotice(revisionText("test", request, source(reverse, true)), meter);
      assert.ok(result.includes('$["parts"][731] ' + revisionRows("240.5000")[731]));
      assert.ok(result.includes('$["marks"][212]') && result.includes('$["unit"] "cm"'));
      assert.match(result, /partial/i);
      assert.doesNotMatch(result, /"mm"|-12[.]875|Table delta/);
      assert.ok(meter(result) <= 256);
      return result;
    });
    assert.equal(hints[0], hints[1]);
  }
});

test("table revisions: long rows share field slots across paths and point to the first actual gap", async () => {
  const { revisionText, priceNotice } = await import("../penro-revisions.js");
  const price = s => Math.ceil(s.length / 3);
  const compare = make => priceNotice(revisionText("test", { observation: true, inline: make(false) }, make(true)), price);
  const wide = (changed, edits) => {
    const values = Array.from({ length: 480 }, (_, i) => changed && i < edits ? i + ".7500" : i);
    return `[0,1,2,3,{"x":[${values}],"h":${changed ? "240.5000" : "-12.875"}},5,6,7,8]`;
  };
  const hint = compare(now => `{"a":${wide(now, 32)},"z":${wide(now, 0)}}`);
  assert.ok(hint.includes('$["a"][4]["x"][0] 0.7500') && hint.includes('$["z"][4]["h"] 240.5000'));
  assert.ok(price(hint) <= 256);
  const crowded = compare(now => JSON.stringify({
    x: Array.from({ length: 150 }, (_, i) => ({ key: i, n: now && i < 30 ? i + 0.25 : i })), u: now ? "cm" : "mm",
  }));
  const last = [...crowded.matchAll(/\$\["x"\]\[(\d+)\] \{/g)].at(-1);
  assert.ok(crowded.includes(`omitted row: $["x"][${Number(last[1]) + 1}]`));
  assert.ok(price(crowded) <= 256);
});

test("table revisions: UTF-8 archives compare through the character limit, never beyond it", async t => {
  const x = await setup(t);
  x.begin("继续");
  x.notice({ contextWindow: 32000 });
  const make = (value, char, length) => {
    const rows = revisionRows(value);
    rows[0] = '"' + char.repeat(length - encodeRows(rows).length + rows[0].length - 2) + '"';
    const text = encodeRows(rows);
    assert.equal(text.length, length);
    return text;
  };
  const big = make("-12.875", "零", 200000);
  assert.ok(Buffer.byteLength(big) > 256 * 1024);
  await revisionResult(x, "big", big);
  const now = make("240.5000", "零", 200000);
  const { view } = await revisionResult(x, "now", now);
  assert.match(view, /previous observation/);
  assert.ok(view.includes(revisionRows("240.5000")[731]));
  const page = await x.context({ action: "read", target: "now", column: now.indexOf("240.5000"), limit: 1 });
  assert.ok(page.lines[0].text.startsWith("240.5000"));
  await revisionResult(x, "over", make("-12.875", "x", 200001));
  const after = await revisionResult(x, "after", make("406.2500", "x", 200000));
  assert.doesNotMatch(after.view, /previous observation|406[.]2500/);
});

test("table revisions: changes to sibling arrays do not hide an independently matched path", async t => {
  const x = await setup(t);
  x.begin("继续");
  x.notice({ contextWindow: 32000 });
  const make = (value, extra) => `{${extra}"data":{"parts":${encodeRows(revisionRows(value))}}}`;
  const origin = '"origin":[0,0,1],';
  await revisionResult(x, "first", make("-12.875", origin));
  const oversized = `"wide":[${"0,".repeat(8192)}0],`;
  const variants = ['"origin":[0,0,2],', "", origin, '"unrelated":[7],', oversized, oversized];
  for (const [i, extra] of variants.entries()) {
    const value = `${240 + i}.5000`;
    const raw = make(value, extra);
    const { view } = await revisionResult(x, "change" + i, raw);
    assert.ok(view.includes('$["data"]["parts"][731] ' + revisionRows(value)[731]), `lost row on change ${i}`);
    if (i === 0) assert.ok(view.includes('Field $["origin"] [0,0,2]'));
    else assert.match(view, /partial/i);
    if (i === 1) assert.ok(view.includes('Not in current result: $["origin"]'));
    assert.doesNotMatch(view, /-12[.]875|Table delta/);
    if (i !== 2) assert.doesNotMatch(view, /\[0,0,1\]/);
    assert.ok(x.controller().estimate(view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
  }
  const next = await revisionResult(x, "other", make("-80.875", origin), undefined, "another_source");
  assert.doesNotMatch(next.view, /observation|-80[.]875/);
});

test("table revisions: small numeric vectors keep all components even above the edit ratio", async t => {
  const x = await setup(t);
  x.begin("继续");
  x.notice({ contextWindow: 32000 });
  const body = (v, n) => `{"axes.x":{"local":${v}},"parts":${encodeRows(revisionRows(n))}}`;
  await revisionResult(x, "base", body("[0,-300.1250,0]", "-12.875"));
  const raw = body("[-0,317.1250,9.007e+42]", "240.5000");
  const { view } = await revisionResult(x, "now", raw);
  assert.ok(view.includes('$["axes.x"]["local"] [-0,317.1250,9.007e+42]'));
  assert.ok(view.includes('$["parts"][731] ' + revisionRows("240.5000")[731]));
  assert.doesNotMatch(view, /-300[.]1250|-12[.]875|Table delta/);
  const changed = await revisionResult(x, "only", body("[0,9007199254740993,0]", "240.5000"));
  assert.ok(changed.view.includes('$["axes.x"]["local"] [0,9007199254740993,0]'));
  const read = await x.context({ action: "read", target: "now", column: raw.indexOf("317.1250"), limit: 1 });
  assert.ok(read.lines[0].text.startsWith("317.1250"));
});

test("table revisions: long records keep local context, including units, states and short vectors", async t => {
  const x = await setup(t);
  x.begin("Next step");
  x.notice({ contextWindow: 32000 });
  const make = (value, unit, enabled, axis) => {
    const data = revisionRows("0");
    const points = Array.from({ length: 380 }, (_, i) => i);
    data[731] = `{"points":[${points}],"scale":{"y":${value},"u":${unit},"on":${enabled},"axis":[0,${axis},-0]}}`;
    return encodeRows(data);
  };
  await revisionResult(x, "prev", make("-12.875", '"mm"', false, 3));
  const raw = make("240.5000", '"cm"', true, 9);
  const { view } = await revisionResult(x, "fresh", raw);
  for (const part of ['["y"] 240.5000', '["u"] "cm"', '["on"] true', '["axis"] [0,9,-0]'])
    assert.ok(view.includes('[731]["scale"]' + part), part);
  assert.match(view, /partial/i);
  assert.doesNotMatch(view, /-12[.]875|"mm"|Table delta/);
  const same = await revisionResult(x, "unchanged-unit", make("250.000", '"cm"', true, 9));
  assert.ok(same.view.includes('[731]["scale"]["u"] "cm"'));
  const state = await revisionResult(x, "only-state", make("250.000", "null", false, 9));
  assert.ok(state.view.includes('[731]["scale"]["u"] null'));
  assert.ok(state.view.includes('[731]["scale"]["on"] false'));
  assert.doesNotMatch(state.view, /"cm"|Table delta/);
});

test("table revisions: a missing field is named without reviving it or claiming deletion", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const parts = encodeRows(revisionRows("-0"));
  const make = extra => `{"params":{${extra}},"parts":${parts}}`;
  const old = make('"u.v":"mm","other":"legacy"');
  await revisionResult(x, "first", old);
  const { view } = await revisionResult(x, "absent", make('"other":"legacy"'));
  assert.ok(view.includes('Not in current result: $["params"]["u.v"]'));
  assert.doesNotMatch(view, /"mm"|\bdeleted\b|Table delta/i);
  const repeated = await revisionResult(x, "repeat", make('"other":"legacy"'));
  assert.doesNotMatch(repeated.view, /Not in current result|previous observation/);
  for (const [i, next] of ["null", "{}", "[]", '{"scale":1}'].entries()) {
    await revisionResult(x, `prev${i}`, old);
    const fresh = await revisionResult(x, `next${i}`, make(`"u.v":${next},"other":"fresh"`));
    assert.doesNotMatch(fresh.view, /Not in current result|"mm"/);
  }
  const unrelated = await revisionResult(x, "other-source", make(""), undefined, "elsewhere");
  assert.doesNotMatch(unrelated.view, /Not in current result|previous observation/);
});

test("table revisions: missing keys in matched rows are explicit at either length", async () => {
  const { revisionText, priceNotice } = await import("../penro-revisions.js");
  for (const length of [3, 380]) {
    const row = extra => `{"points":[${Array.from({ length }, (_, i) => i)}],"p":{"v":-0${extra}}}`;
    const wrap = extra => `[0,1,2,3,${row(extra)},5,6,7,8]`;
    const before = wrap(',"u.v":"mm"');
    const hint = priceNotice(revisionText("test", { inline: before, observation: true }, wrap("")), s => Math.ceil(s.length / 4));
    assert.ok(hint.includes('Not in current result: [4]["p"]["u.v"]'));
    assert.doesNotMatch(hint, /"mm"|deleted/i);
  }
});

test("table revisions: compact vectors preserve dimensions, not arbitrary dissimilar lists", async () => {
  const { revisionText, priceNotice } = await import("../penro-revisions.js");
  const wrap = cells => `{"local":[${cells}],"parts":[{"n":1},{"n":2},{"n":3},{"n":4}]}`;
  const compare = (a, b) => priceNotice(revisionText("test", { observation: true, inline: wrap(a) }, wrap(b)), s => Math.ceil(s.length / 4));
  for (const n of [2, 3, 4, 8, 16]) {
    const old = Array(n).fill("0").join(","), fresh = Array(n).fill("-1.20e-3").join(", ");
    const hint = compare(old, fresh);
    assert.ok(hint.includes(`$["local"] [${fresh}]`));
    assert.equal(compare(fresh, fresh), undefined);
  }
  assert.equal(compare('1,"2",3', '1,"4",3'), undefined);
  assert.equal(compare(Array(80).fill(1).join(","), Array(80).fill(2).join(",")), undefined);
});

test("table revisions: long rows show exact current numeric fields and never a fabricated patch", async t => {
  for (const declared of [false, true]) {
    const x = await setup(t);
    x.begin("继续建塔");
    x.notice({ contextWindow: 32000 });
    const make = (value, other) => {
      const data = revisionRows("0");
      const points = Array.from({ length: 380 }, (_, i) => i === 357 ? other : i);
      data[731] = `{"points":[${points}],"t":{"p.y":${value},"u":"mm"}}`;
      return encodeRows(data);
    };
    const raw = make("240.5000", "9007199254740993");
    await revisionResult(x, "base", make("-12.875", "9007199254740992"), declared ? tableV(1) : undefined);
    const { view } = await revisionResult(x, "edited", raw, declared ? tableV(2, { base: { callId: "base", revision: 1 } }) : undefined);
    assert.ok(view.includes('[731]["t"]["p.y"] 240.5000'));
    assert.ok(view.includes('[731]["points"][357] 9007199254740993'));
    assert.match(view, /partial/i);
    assert.doesNotMatch(view, /-12[.]875|9007199254740992|Table delta/);
    const page = await x.context({ action: "read", target: "edited", column: raw.indexOf("240.5000"), limit: 1 });
    assert.ok(page.lines[0].text.startsWith("240.5000"));
  }
});

test("table revisions: adjacent inserts and deletes retain a unique long row at its current position", async () => {
  const { revisionText, priceNotice, tableDelta, applyDelta } = await import("../penro-revisions.js");
  const points = Array.from({ length: 380 }, (_, i) => i);
  const row = value => `{"points":[${points}],"transform":{"height":${value}},"unit":"mm"}`;
  const make = (value, at) => {
    const rows = revisionRows("0");
    rows[731] = row(value);
    if (at != null) rows.splice(at, 0, '{"added":1.7500}');
    return encodeRows(rows);
  };
  for (const [from, to] of [[null, 731], [null, 732], [731, null], [732, null]]) {
    const before = make("-12.875", from), after = make("240.5000", to);
    assert.equal(applyDelta(before, tableDelta(before, after)), after);
    for (const observation of [true, false]) {
      const request = { observation, inline: before, base: { id: "part", revision: 1 }, label: "part@2" };
      const result = priceNotice(revisionText("test", request, after), s => Math.ceil(s.length / 4));
      assert.ok(result.includes(`[${to === 731 ? 732 : 731}]["transform"]["height"] 240.5000`));
      assert.equal(result.includes("1.7500"), to != null);
      assert.match(result, /partial/i);
      assert.doesNotMatch(result, /-12[.]875|Table delta/);
    }
  }
});

test("table revisions: ambiguous long rows in an unequal edit stay partial without guessing a pairing", async () => {
  const { revisionText, priceNotice } = await import("../penro-revisions.js");
  const row = (v, s = "mm") => `{"u":"${s}","p":[${"0,".repeat(550)}${v}]}`;
  const wrap = rows => encodeRows(["0", "1", "2", "3", ...rows, "4", "5", "6", "7", "8"]);
  const old = row("-12.875"), next = row("240.5000"), peer = row("777.3750");
  const allChanged = (n, value) => `[${(n + ",").repeat(550)}${value}]`;
  for (const [a, b] of [
    [[old, peer], [next]], [[old], [peer, next]], [[old], ["11", row("240.5000", "cm")]],
    [[allChanged("0", "-12.875")], ["11", allChanged("1", "240.5000")]],
  ]) {
    const candidate = revisionText("test", { observation: true, inline: wrap(a) }, wrap(b));
    const hint = priceNotice(candidate, s => Math.ceil(s.length / 4));
    assert.match(hint, /partial/i);
    assert.match(hint, /omitted row:/i);
    assert.doesNotMatch(hint, /-12[.]875|240[.]5000|777[.]3750/);
  }
});

test("table revisions: whole file growth and shrink preserve current line numbers, cropped reads do not cross sizes", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const path = "/test/parts.ndjson";
  const emit = (id, data, extra = 0, tweak = () => {}) => {
    const lines = data.map((text, i) => ({ number: i + 1, text }));
    const meta = { path, offset: 1, totalLines: lines.length + extra, lines };
    const end = extra ? `(Showing lines 1-${lines.length} of ${meta.totalLines}. Use offset=${lines.length + 1} to continue.)`
      : `(End of file - total ${lines.length} lines)`;
    const body = lines.map(l => l.number + ": " + l.text).join("\n");
    const raw = `<path>${path}</path>\n<type>file</type>\n<content>\n${body}\n\n${end}\n</content>`;
    tweak(lines);
    return revisionResult(x, id, raw, undefined, "read", { args: { file_path: path }, meta });
  };
  const data = Array.from({ length: 1950 }, (_, i) => `{"n":${i},"eval":${i === 731 ? "-12.875" : (i * 539) % 6203}}`);
  await emit("one", data);
  const current = data.slice();
  current.splice(100, 0, '{"new":1.2500}');
  current[732] = current[732].replace("-12.875", "240.5000");
  assert.ok(current.length < 2000 && Buffer.byteLength(current.join("\n")) < 50 * 1024);
  const up = await emit("two", current);
  assert.ok(up.view.includes("line 733 " + current[732]));
  assert.ok(up.view.includes("line 101 " + current[100]));
  const down = await emit("three", data);
  assert.ok(down.view.includes("line 732 " + data[731]));
  assert.doesNotMatch(down.view, /240[.]5000|1[.]2500/);
  assert.doesNotMatch((await emit("four", current, 2)).view, /observation|240[.]5000/);
  assert.doesNotMatch((await emit("five", data, 2)).view, /observation|-12[.]875/);
  const mismatch = await emit("six", data.map(s => s.replace("-12.875", "99.090")), 2, lines => { lines[731].number++; });
  assert.doesNotMatch(mismatch.view, /observation|99[.]090/);
  await emit("seven", data);
  const wrongBody = await emit("eight", current, 0, lines => { lines[732].text = "unrelated"; });
  assert.doesNotMatch(wrongBody.view, /observation|240[.]5000/);
  await emit("nine", data);
  const clipped = current.slice();
  clipped[32] += "... (line truncated to 2000 chars)";
  assert.doesNotMatch((await emit("ten", clipped)).view, /observation|240[.]5000/);
});

test("table revisions: an insertion before repeated rows cannot hide a distant replacement", async () => {
  const { tableDelta, applyDelta, revisionText, priceNotice } = await import("../penro-revisions.js");
  const data = Array.from({ length: 1600 }, (_, i) => `{"z":${i % 2},"x":-0,"y":1e-5,"u":"mm"}`);
  const old = encodeRows(data);
  data.splice(103, 0, '{"added":1}');
  data[1202] = '{"z":240.5000}';
  for (const swap of [false, true]) {
    if (swap) data.splice(1399, 1);
    const raw = encodeRows(data);
    const changes = tableDelta(old, raw);
    assert.equal(applyDelta(old, changes), raw);
    const candidate = revisionText("fake", { inline: old, observation: true }, raw);
    const hint = priceNotice(candidate, s => Math.ceil(s.length / 4));
    assert.ok(hint?.includes("[1202] " + data[1202]));
    assert.ok(hint.includes("[103] " + data[103]));
  }
});

test("table revisions: unsafe or unpriceable fields yield a location, never a clipped value", async () => {
  const { revisionText, priceNotice } = await import("../penro-revisions.js");
  const wrap = inner => encodeRows(["0", "1", "2", `{"padding":"${"a".repeat(1200)}",${inner}}`, "4", "5"]);
  const old = wrap('"n":-1');
  for (const inner of ['"n":240.5000,"\\u006e":1', `"n":240.5000${"2".repeat(1100)}`]) {
    const candidate = revisionText("fake", { inline: old, observation: true }, wrap(inner));
    const hint = priceNotice(candidate, s => Math.ceil(s.length / 4));
    assert.match(hint, /partial/i);
    assert.match(hint, /omitted row: \[3\]/i);
    assert.doesNotMatch(hint, /240[.]5000|-1/);
  }
});

test("table revisions: a file observation requires the same canonical path and read window", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const send = (id, path, changed, offset = 1) => {
    const rows = revisionRows(changed ? "240.5000" : "-12.875");
    const lines = rows.map((text, i) => ({ number: offset + i, text }));
    const meta = { path, offset, totalLines: lines.length + offset - 1, lines };
    const body = lines.map(line => line.number + ": " + line.text).join("\n");
    const raw = `<path>${path}</path>\n<type>file</type>\n<content>\n${body}\n\n(End of file - total ${meta.totalLines} lines)\n</content>`;
    return revisionResult(x, id, raw, undefined, "read", { args: { file_path: "table.jsonl", offset }, meta });
  };
  await send("one", "/one/table.jsonl", false);
  const ok = await send("two", "/one/table.jsonl", true);
  assert.match(ok.view, /240[.]5000/);
  assert.match(ok.view, /line 732/);
  assert.doesNotMatch(ok.view, /Table delta/);
  assert.doesNotMatch((await send("three", "/other/table.jsonl", false)).view, /observation|-12[.]875/i);
  assert.doesNotMatch((await send("four", "/other/table.jsonl", true, 2)).view, /observation|240[.]5000/i);
});

test("table revisions: ordinary output never revives a deleted value or invents a new copy on repetition", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const data = revisionRows("-12.875");
  await revisionResult(x, "src", encodeRows(data));
  data.splice(731, 1);
  const deleted = await revisionResult(x, "deleted", encodeRows(data));
  assert.match(deleted.view, /previous observation/i);
  assert.match(deleted.view, /fewer|shorter/i);
  assert.doesNotMatch(deleted.view, /-12[.]875|Table delta/);
  const repeated = await revisionResult(x, "repeat", encodeRows(data));
  assert.doesNotMatch(repeated.view, /observation|Table delta/);
});

test("table revisions: trim by whole changed rows and never call a subset a complete delta", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const rows = revisionRows("0");
  await revisionResult(x, "many-base", encodeRows(rows), tableV(1));
  for (let i = 100; i <= 1100; i += 50) rows[i] = `{"n":${i}.5000,"pos":[0,-0,9007199254740993]}`;
  const current = await revisionResult(x, "many-now", encodeRows(rows), tableV(2, { base: { revision: 1, callId: "many-base" } }));
  assert.match(current.view, /partial/i);
  assert.ok(current.view.includes(rows[100]));
  assert.doesNotMatch(current.view, /predecessor unverified|Table delta /);
  assert.ok(x.controller().estimate(current.view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
  const page = await x.context({ action: "read", target: "many-now", column: encodeRows(rows).indexOf(rows[1100]), limit: 1 });
  assert.ok(page.lines[0].text.startsWith(rows[1100]));
});

test("table revisions: successful terminal and NDJSON observations retain new rows and terminal status", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const send = (id, value, exitCode = 0) => revisionResult(x, id, revisionRows(value).join("\n") + "\n",
    undefined, "pwsh", { args: { command: "export-table" }, value: { kind: "foreground", exitCode } });
  await send("shell-before", "-0");
  const current = await send("shell-after", "1.2500");
  assert.match(current.view, /previous observation/i);
  assert.ok(current.view.includes(revisionRows("1.2500")[731]));
  assert.ok(current.view.endsWith("[exit code: 0]"));
  const failed = await send("shell-failed", "-1.00", 1);
  assert.doesNotMatch(failed.view, /observation/);
  assert.ok(failed.view.endsWith("[exit code: 1]"));
});

test("table revisions: PTC compares one matching source only; mixed dispatches and changed inputs fail closed", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const call = (id, count, path, value) => revisionResult(x, id, encodeRows(revisionRows(value)), undefined,
    "run_code", { args: { code: "inspect(await tools.table(...))" }, children: Array.from({ length: count }, () => ({ name: "table", arguments: { path } })) });
  await call("one-ptc", 1, "a", "0");
  assert.match((await call("two-ptc", 1, "a", "1.7500")).view, /1[.]7500/);
  assert.doesNotMatch((await call("changed-ptc", 1, "b", "2.5000")).view, /observation/);
  assert.doesNotMatch((await call("mixed-ptc", 2, "b", "4.5000")).view, /observation/);
  assert.doesNotMatch((await call("after-ptc", 1, "b", "6.5000")).view, /observation/);
});

test("table revisions: invalid provenance, hidden prior, ambiguous numbers and cross-session data cannot compare", async t => {
  const { revisionPlan } = await import("../penro-revisions.js");
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const name = "inspection", query = { path: "stable" };
  const original = encodeRows(revisionRows("-1.125"));
  await revisionResult(x, "obs", original, undefined, name, { args: query });
  const callId = "reading", args = JSON.stringify(query);
  const call = x.append("tool/call", { turn: 1, step: 2, name, callId, arguments: args });
  const exec = { name, callId, arguments: query, agent: x.agent, signal: x.signal };
  const result = { content: [block(encodeRows(revisionRows("2.375")))], isError: false };
  assert.ok(revisionPlan(exec, result)?.request.observation);
  for (const patch of [{ host: { id: "remote" } }, { parent: {} }, { rootCallId: "other" }, { signal: AbortSignal.abort() }])
    assert.equal(revisionPlan({ ...exec, ...patch }, result), undefined);
  const at = x.session.eventAt.bind(x.session);
  const hide = t.mock.method(x.session, "eventAt", seq => {
    const event = at(seq);
    if (event.type === "tool/result") return { ...event, sourceEventSeqs: [call.seq] };
    return event;
  });
  assert.equal(revisionPlan(exec, result), undefined);
  hide.mock.restore();
  const boundary = t.mock.method(x.session, "eventAt", seq => {
    const e = at(seq);
    return e.type === "tool/call" ? { ...e, data: { ...e.data, arguments: seq === call.seq
      ? '{"key":9007199254740992}' : '{"key":9007199254740993}' } } : e;
  });
  assert.equal(revisionPlan(exec, result), undefined);
  boundary.mock.restore();
  for (const session of [{ inheritedEventCount: 1 }, { header: { origin: "subagent" } }])
    assert.equal(revisionPlan({ ...exec, agent: { session } }, result), undefined);
});

test("table revisions: a failed or changed source must not roll back to an older suitable result", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const raw = value => encodeRows(revisionRows(value));
  await revisionResult(x, "old", raw("0"), undefined, "bash", { value: { kind: "foreground", exitCode: 0 } });
  await revisionResult(x, "failed", raw("10"), undefined, "bash", { value: { kind: "foreground", exitCode: 1 } });
  const ok = await revisionResult(x, "after", raw("20.00"), undefined, "bash", { value: { kind: "foreground", exitCode: 0 } });
  assert.doesNotMatch(ok.view, /previous observation|20[.]00/);
});

test("table revisions: literal insert, replace and delete round-trip without changing numeric spelling", async () => {
  const { tableDelta, applyDelta } = await import("../penro-revisions.js");
  const before = '[{"id":9007199254740993,"key":"a,]"}, {"v":-0,"u":"mm"}, [1,2]]';
  for (const after of [before, before.replace("-0", "1.500e-3"), before.replace("[1,2]", "[1,2],3"),
    before.replace(' {"v":-0,"u":"mm"},', ""), "[]", "[1,2,3]", '[1, {"k":1,"k":2}, 3]']) {
    const delta = tableDelta(before, after);
    assert.equal(applyDelta(before, delta), after);
  }
  assert.equal(tableDelta("not JSON", before), undefined);
  assert.equal(tableDelta(before, "[1,]"), undefined);
});

test("hybrid: a promoted shell still has a terminal receipt after ingress without job events", async (t) => {
  const { collectJobs, toolEvidenceLine } = await import("../plan.js");
  const x = await setup(t);
  x.begin();
  const marker = "[still running after 500ms; moved to background job pwsh-2]";
  const receipt = marker + "\r\n[hint: description omitted; include a short summary next time]";
  const original = "working\r\n".repeat(5000) + receipt + "\r\n";
  const out = await ingress(x, "promote", original, "pwsh", { result: { value: { kind: "promoted" } } });
  const text = out.content[0].text;
  assert.ok(text.endsWith(receipt));
  assert.equal(text.split(marker).length, 2);
  const jobs = collectJobs([
    { type: "tool/call", data: { name: "pwsh", callId: "promote" } },
    { type: "tool/result", data: { message: { toolCallId: "promote", content: out.content } } },
  ]);
  assert.deepEqual(jobs.map(j => [j.jobId, j.open]), [["pwsh-2", true]]);
  assert.equal(toolEvidenceLine({ name: "pwsh", text, toolCallId: "promote" }), "");
});

test("ingress includes a single uncommon numeric record and its exact source position", async t => {
  const x = await setup(t);
  x.begin();
  const rail = '{"part":"rail","y":1.25,"units":"mm"}';
  const anchor = '{"part":"base","y":-12.875,"units":"mm","id":9007199254740993,"repeat":false}';
  for (const [id, joiner] of [["flat", ","], ["rows", ",\n  "]]) {
    const parts = Array(1200).fill(rail);
    parts[600] = anchor;
    const raw = "[" + parts.join(joiner) + "]";
    const head = raw.slice(0, raw.indexOf(anchor)).split("\n");
    const preview = (await ingress(x, id, raw)).content[0].text;
    const line = head.length, column = head.at(-1).length;
    assert.ok(preview.includes(`Different keys [600] (line ${line}, column ${column}): ${anchor}`));
    assert.ok(preview.includes("First: " + rail) && preview.includes("Last: " + rail));
    const page = await x.context({ action: "read", target: "ingress:" + id, offset: line, column, limit: 1 });
    assert.ok(page.lines[0].text.startsWith(anchor));
    assert.ok(x.controller().estimate(preview) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
  }
});

test("ingress samples a unique matrix width but never guesses which ordinary row matters", async t => {
  const x = await setup(t);
  x.begin();
  const matrix = Array(1600).fill("[0,1,2,3]");
  matrix[729] = "[1,-0,3.40e-12]";
  const view = (await ingress(x, "matrix", "[" + matrix.join(",") + "]")).content[0].text;
  assert.match(view, /Different width \[729\].*\[1,-0,3[.]40e-12\]/);
  const common = { id: 1, value: 2 };
  for (const [id, variants] of [
    ["same", [{ value: 3, id: 90 }]], ["multiple", [{ y: 2 }, { z: 3 }]],
    ["log", [{ warning: "done" }]], ["oversize", [{ height: 4, text: "a".repeat(2000) }]],
  ]) {
    const rows = Array(1600).fill(common);
    rows.splice(787, variants.length, ...variants);
    const text = (await ingress(x, id, JSON.stringify(rows))).content[0].text;
    assert.ok(text.startsWith('JSON array (1600)\nFirst: {"id":1,"value":2}\nLast: {"id":1,"value":2}\n[shadow:'), id);
  }
});

test("hybrid: dynamic tool ingress, exact read/error boundaries and request pricing", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ cost: { input: 2, cacheWrite: 3, cacheRead: 0.5, output: 8 } });
  const c = x.controller();
  const medium = "ok more\n".repeat(1800);
  assert.ok(c.estimate(medium) >= 2500 && c.estimate(medium) <= 5000);
  for (const name of ["bash", "job_output", "mcp__test__search", "grep", "glob", "fs_search", "ls", "web"]) {
    const out = await ingress(x, name, medium, name);
    assert.ok(out.content?.[0].text.includes("[shadow:ingress:" + name + "]"), name);
  }
  assert.equal(c.cacheWriteMultiplier, 1.5);
  assert.equal(c.policy.cfg.cacheWriteMultiplier, 1.5);
  assert.deepEqual(c.rates, [2, 0.5, 8]);
  assert.equal(c.policy.cfg.readHardCapTokens, undefined);
  for (const [cw, expected] of [[1.75, 1.75], [0, 1], [-1, 1], [Infinity, 1]]) {
    c.configure(x.agent, { cacheWriteMultiplier: cw, cost: { input: 1, cacheWrite: 2 } });
    assert.equal(c.policy.cfg.cacheWriteMultiplier, expected);
  }
  const exact = (n) => {
    const text = "x".repeat(4 * (n - c.estimate("xxxx") + 1));
    assert.equal(c.estimate(text), n);
    return text;
  };
  const cap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP, floor = POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS;
  for (const name of ["read", "read_file", "view", "fs_read", "str_replace_editor"]) {
    const opts = { exec: { arguments: { command: "view", path: "docs.md" } } };
    assert.equal((await ingress(x, name, exact(cap), name, opts)).content, undefined);
    assert.ok((await ingress(x, name, exact(cap + 1), name, opts)).content);
  }
  const error = { result: { isError: true } };
  assert.equal((await ingress(x, "err", exact(floor), "bash", error)).content, undefined);
  assert.ok((await ingress(x, "err", exact(floor + 1), "bash", error)).content);
  const vault = { exec: { arguments: { command: "cat " + JSON.stringify(join(shadowDirectory(), "a.raw")) } } };
  assert.equal((await ingress(x, "recursion", huge, "bash", vault)).content, undefined);
  x.engine.liveConfig = { ingressMinTokens: 5000 };
  assert.equal((await ingress(x, "override", medium)).content, undefined);
  x.engine.liveConfig = { ingressMinTokens: 100000 };
  assert.ok((await ingress(x, "longer", "x".repeat(200001))).content);
});

test("job evidence: examples cannot start jobs or hide completed tool evidence", async () => {
  const { backgroundJobId, buildCard, collectJobs, jobCardLines, toolEvidenceLine } = await import("../plan.js");
  const started = "started background job bash-9";
  const promoted = "[still running after 1000ms; moved to background job pwsh-91]";
  const hint = "[hint: description omitted; include a short summary next time]";
  const pair = (name, text, isError = false) => [
    { type: "tool/call", data: { callId: "id", name, turn: 3, arguments: "{}" } },
    { type: "tool/result", data: { message: { role: "tool", toolCallId: "id", content: [block(text)], isError } } },
  ];
  for (const [name, text, isError = false] of [
    ["run_code", `Example from unit test: "${started}"`],
    ["bash", `notes:\n${started}\nmore notes`],
    ["pwsh", `Example: ${promoted}`],
    ["bash", `${promoted}\n[exit code: 1]`],
    ["bash", `${started} (example)`],
    ["read", started],
    ["grep", promoted],
    ["bash", started, true],
  ]) {
    const records = collectJobs(pair(name, text, isError));
    assert.deepEqual(records, [], text);
    assert.deepEqual(jobCardLines(records, { startTurn: 4, endTurn: 4 }), []);
    const span = { role: "tool", name, text, isError, turn: 3, toolCallId: "id" };
    const evidence = toolEvidenceLine(span);
    assert.ok(evidence.includes("[id]"));
    assert.ok(buildCard(text, "", [span], { jobs: records }).text.includes(evidence));
  }
  assert.equal(backgroundJobId(`Example from unit test: "${started}"`), "");
  assert.equal(backgroundJobId(started + "\n"), "bash-9");
  assert.equal(backgroundJobId(promoted), "pwsh-91");
  for (const [name, text, id] of [
    ["bash", started, "bash-9"],
    ["terminal_send", started, "bash-9"],
    ["pwsh", `${started}\r\n${hint}\r\n`, "bash-9"],
    ["pwsh", `partial output\n${promoted}\n${hint}`, "pwsh-91"],
  ]) {
    const jobs = collectJobs(pair(name, text));
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].jobId, id);
    assert.equal(jobs[0].open, true);
    assert.equal(toolEvidenceLine({ name, text, toolCallId: "id" }), "");
  }
  const registered = { type: "job/registered", data: { jobId: "real", toolCall: { callId: "id" }, turn: 3 } };
  const settled = { type: "job/settled", data: { ...registered.data, turn: 4, status: "failed" } };
  // Old logs may contain a start result and a settlement but no registration.
  const legacy = collectJobs([...pair("bash", started), { ...settled, data: { ...settled.data, jobId: "bash-9" } }]);
  assert.deepEqual(legacy.map((j) => [j.startTurn, j.endTurn, j.status]), [[3, 4, "failed"]]);
  for (const input of [[registered, ...pair("bash", started), settled], [...pair("bash", started), registered, settled]]) {
    const jobs = collectJobs(input);
    assert.deepEqual(jobs.map((j) => [j.jobId, j.open, j.status]), [["real", false, "failed"]]);
  }
  const reused = collectJobs([...pair("read", started), ...pair("shell", promoted), ...pair("grep", started)]);
  assert.deepEqual(reused.map(j => j.jobId), ["pwsh-91"]);
  assert.match(toolEvidenceLine({ name: "bash", text: started, backgroundStart: true, isError: true, toolCallId: "id" }), /失败/);
});

test("job evidence: late registration and settlement-only logs preserve the cut containing the start", async () => {
  const { buildCard, collectJobs } = await import("../plan.js");
  const data = { turn: 3, jobId: "bash-9", toolCall: { callId: "id" }, label: "build" };
  const text = "started background job bash-9";
  const registered = { seq: 5, type: "job/registered", data };
  const settled = { seq: 8, type: "job/settled", data: { ...data, status: "failed" } };
  for (const lifecycle of [[registered, settled], [settled]]) {
    const jobs = collectJobs([
      { seq: 1, type: "tool/call", data: { turn: 3, name: "bash", callId: "id" } },
      { seq: 2, type: "tool/result", data: { message: { toolCallId: "id", content: text } } },
      ...lifecycle,
    ]);
    assert.deepEqual(jobs.map(j => [j.jobId, j.startSeq, j.endSeq, j.status]), [["bash-9", 2, 8, "failed"]]);
    const card = (seq) => buildCard("", "", [
      { role: "tool", name: "bash", turn: 3, callSeq: seq - 1, seq, toolCallId: "id", text: seq === 2 ? text : "ok" },
    ], { jobs, midTurn: true }).text;
    assert.match(card(2), /后台任务 bash-9.*failed/);
    assert.match(card(8), /后台任务 bash-9.*failed/);
    assert.doesNotMatch(card(12), /后台任务 bash-9/);
  }
});

test("hybrid: turn expiration, per-step path reuse, and vault isolation", async (t) => {
  const x = await setup(t);
  x.begin();
  await ingress(x, "expired", huge);
  const c = x.controller(), policy = c.policy;
  const initial = policy.getOffloadPrior();
  const step = (...tools) => c.observe({ type: "assistant/message", data: { message: {
    content: tools.map(([name, args]) => ({ type: "tool-call", name, arguments: JSON.stringify(args) })),
  } } }, x.session);
  step(["bash", { command: "cat src/a.ts src/a.ts x.jsonl util.cpp" }], ["read", { path: "Makefile" }]);
  assert.deepEqual([...c.lastRead.keys()], ["src/a.ts", "x.jsonl", "util.cpp", "Makefile"]);
  step(["grep", { path: "src/a.ts" }], ["edit", { file_path: "src/a.ts" }]);
  assert.equal(policy.getReuseTau(), 7.5 + 0.25 / Math.LN2);
  const tau = policy.getReuseTau();
  step(["edit", { file_path: "src/a.ts" }], ["live_compact_context", { query: "ignored.md" }],
    ["bash", { command: "cat " + shadowDirectory() + "/secret.txt visible.go" }],
    ["grep", { path: "compaction-spine/a.ts" }], ["read", { path: "spine-shadow/b.ts" }]);
  assert.ok(policy.getReuseTau() < tau);
  assert.deepEqual([...c.lastRead.keys()], ["x.jsonl", "util.cpp", "Makefile", "src/a.ts", "visible.go"]);
  c.observe({ type: "turn/start" }, x.session);
  assert.equal(c.lastRead.size, 0);
  assert.equal(c.pending.size, 0);
  assert.ok(policy.getOffloadPrior() < initial);
  assert.equal(policy.est.offloadBeta, 10);
  step(["bash", { command: "cat src/a.ts" }]);
  assert.equal(policy.est.archiveMisses, 0);
});

test("hybrid: reuse keeps complete paths and excludes custom shadow roots (#115)", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const c = x.controller();
  const root = process.env.SPINE_SHADOW_DIR;
  t.after(() => { process.env.SPINE_SHADOW_DIR = root; });
  const step = (args, name = "read") => c.observe({ type: "assistant/message", data: { message: {
    content: [{ type: "tool-call", name, arguments: JSON.stringify(args) }],
  } } }, x.session);
  const tau = c.policy.getReuseTau();
  step({ path: "C:/项目甲/src/example.ts".replaceAll("/", "\\") });
  step({ file_path: "C:/项目乙/src/example.ts" }, "edit");
  assert.equal(c.policy.getReuseTau(), tau);
  step({ path: "甲/含 空格(1)/几何.cpp" });
  step({ path: "src/config (old)/Makefile" });
  assert.deepEqual([...c.lastRead.keys()], [
    "C:/项目甲/src/example.ts", "C:/项目乙/src/example.ts", "甲/含 空格(1)/几何.cpp", "src/config (old)/Makefile",
  ]);
  step({ file_path: "C:/项目甲/src/example.ts" });
  assert.notEqual(c.policy.getReuseTau(), tau);
  for (const folder of ["cache area", "项目甲", "cache(v1)"]) {
    c.lastRead.clear();
    const vault = process.env.SPINE_SHADOW_DIR = `C:/demo/${folder}/shadow`;
    step({ path: vault + "/secret.txt" });
    step({ command: `cat "${vault}/secret.txt" visible.go` }, "bash");
    step({ command: `cat ${vault}/secret.txt unquoted.ts` }, "bash");
    step({ command: `cat 'src/中文 (a)/test.py' "other path.js"` }, "bash");
    assert.deepEqual([...c.lastRead.keys()], ["visible.go", "unquoted.ts", "src/中文 (a)/test.py", "other path.js"]);
  }
});

test("hybrid: Windows drive and 8.3 names preserve vault boundaries in reuse samples", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const controller = x.controller();
  const previous = process.env.SPINE_SHADOW_DIR;
  try {
    const root = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hybrid\\shadow";
    process.env.SPINE_SHADOW_DIR = root;
    const args = { command: "cat " + root + "\\secret.txt C:\\src\\RUNNER~1\\visible.go" };
    const call = { type: "tool-call", name: "bash", arguments: JSON.stringify(args) };
    controller.observe({ type: "assistant/message", data: { message: { content: [call] } } }, x.session);
    assert.deepEqual([...controller.lastRead.keys()], ["C:/src/RUNNER~1/visible.go"]);
  } finally {
    process.env.SPINE_SHADOW_DIR = previous;
  }
});

test("hybrid: step zero and heuristic-to-provider transition add no artificial burst", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const c = x.controller(), est = c.policy.est;
  assert.equal(est.stageCalls, 0);
  assert.equal(est.prevLatest, undefined);
  const old = [...est.deltas];
  x.round("first", "ok");
  x.notice();
  assert.equal(est.prevLatest, x.meter.measure(x.session).totalTokens);
  x.round("second", "ok");
  observeUsage(x, { inputTokens: 10700 });
  assert.equal(est.prevLatest, undefined);
  x.notice();
  assert.deepEqual(est.deltas, old);
  x.round("third", "ok");
  observeUsage(x, { inputTokens: 10990 });
  x.notice();
  x.notice();
  assert.deepEqual(est.deltas, [...old, 290]);
});

test("hybrid: both prior steps and the entire priced active tail reach policy", async (t) => {
  const x = await setup(t);
  x.begin();
  x.round("prev1", "one");
  x.round("prev2", "two");
  x.end();
  x.begin();
  x.notice();
  const p = x.controller().policy;
  assert.equal(p.est.stageCalls, 1);
  const decide = p.decide.bind(p);
  let decision, seen;
  p.decide = (groups, tokens) => {
    seen = groups;
    return (decision = decide(groups, tokens));
  };
  for (let i = 1; i <= 3; i++) {
    x.round("tail" + i, "recent evidence");
    x.notice();
    assert.ok(seen.every((g) => g.complete));
    assert.equal(seen.filter((g) => g.kind === "user").length, 2);
    assert.equal(decision.inventory.completedNodes.length, 2);
    assert.equal(decision.inventory.activeWorkNodes.length, i);
    assert.equal(decision.protectedCount, i);
    assert.equal(decision.protectedTokens, decision.inventory.activeTotalTokens);
    assert.ok(decision.protectedTokens > 0);
  }
});

test("hybrid: one fresh fold notice after find or invalid arguments (#106)", async (t) => {
  for (const scenario of ["find", "invalid", "limit", "ignored", "later-work", "new-user",
    "new-model", "new-provider", "new-window", "changed", "withdrawn", "again"]) {
    await t.test(scenario, async (t) => {
      const x = await setup(t);
      const opts = { model: "glm-5.3-flash", priceRates: [1, 1, 1] };
      x.begin();
      x.notice(opts);
      x.round("brief", "information\n".repeat(5500));
      x.end();
      x.begin();
      observeUsage(x, { inputTokens: 42000 });
      for (let i = 0; i < 30 && !x.notice(opts).messages.length; i++) x.round("carry" + i, "ok");
      const c = x.controller(), original = c.grant;
      assert.equal(original.decision.mode, "done");
      const [id] = original.spans.keys();
      const valid = { start_id: id, text: "Completed stage." };
      const outer = outerCall(x, { name: "run_code" });
      const nested = ({ exec }) => ({ parent: {}, rootCallId: exec.callId, callId: exec.callId + ":ptc:1" });
      if (scenario === "invalid" || scenario === "limit") {
        const changes = scenario === "limit" ? Array(9).fill(valid) : [{ ...valid, text: " " }];
        await assert.rejects(x.context({ action: "fold", changes }, nested(outer)), /Expected 1|Fold summary must be non-empty/);
      } else if (scenario !== "ignored") {
        const { matches } = await x.context({ action: "find", queries: ["information"] }, nested(outer));
        assert.equal(matches[0].id, id);
      }
      outer.finish();
      if (scenario === "later-work") x.round("another", "ok");
      if (scenario === "new-user") { x.end(); x.begin("different task"); }
      if (scenario === "new-model") opts.model = "different-flash";
      if (scenario === "new-provider") opts.provider = "different-provider";
      if (scenario === "new-window") opts.contextWindow = 250000;
      if (scenario === "changed") c.onSurfaceChanged();
      if (scenario === "withdrawn") {
        const decide = c.policy.decide.bind(c.policy);
        c.policy.decide = (...args) => ({ ...decide(...args), authorizedIds: [] });
      }
      const before = x.session.seq;
      const sent = x.notice(opts);
      assert.equal(x.session.seq, before);
      if (!["find", "invalid", "limit", "again"].includes(scenario)) {
        assert.equal(sent.messages.length, 0);
        assert.equal(c.grant, null);
        return;
      }
      assert.equal(sent.messages.length, 1);
      assert.ok(sent.messages[0].content[0].text.includes(id));
      assert.notEqual(c.grant, original);
      assert.deepEqual(c.grant.spans, original.spans);
      const retry = outerCall(x, { name: "run_code" });
      if (scenario === "again") {
        await x.context({ action: "find", queries: ["information"] }, nested(retry));
        retry.finish();
        assert.equal(x.notice(opts).messages.length, 0);
        assert.equal(c.grant, null);
      } else {
        const result = await x.context({ action: "fold", changes: [valid] }, nested(retry));
        assert.equal(result.folded.length, 1);
        retry.finish();
        assert.equal(c.grant, null);
        if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
      }
    });
  }
});

test("hybrid: skipped-group validation earns only one immediate retry (#113, #121)", async (t) => {
  for (const contextWindow of [undefined, 3000, 12000]) for (const scenario of ["contiguous fold", "second invalid fold"]) {
    await t.test(`${contextWindow ?? "earned"}: ${scenario}`, async (t) => {
      const x = await setup(t);
      const opts = { model: "glm-5.3-flash", priceRates: [1, 1, 1], ...(contextWindow && { contextWindow }) };
      x.begin();
      x.notice(opts);
      for (let i = 0; i < 3; i++) x.round("brief" + i, "information\n".repeat(contextWindow ? 500 : 1900));
      x.end();
      x.begin();
      observeUsage(x, { inputTokens: 42000 });
      for (let i = 0; i < 30 && !x.notice(opts).messages.length; i++) x.round("carry" + i, "ok");
      const c = x.controller(), original = c.grant;
      assert.ok(original);
      assert.equal(original.decision.mode, contextWindow ? "urgent" : "done");
      assert.equal(original.retry, false);
      if (contextWindow) assert.equal(original.decision.urgent, true);
      const ids = [...original.spans.keys()];
      assert.equal(ids.length, 3);
      const skipped = { action: "fold", changes: [ids[0], ids[2]].map((start_id) => ({
        start_id, text: "Completed " + start_id,
      })) };
      const expected = new Error(`Invalid non-contiguous fold boundary: work skips ${ids[1]} after ${ids[0]}`);
      const nested = ({ exec }) => ({ parent: {}, rootCallId: exec.callId, callId: exec.callId + ":ptc:1" });
      const outer = outerCall(x, { name: "run_code" });
      const nodes = [...x.session.surface.nodes], seq = x.session.seq;
      await assert.rejects(x.context(skipped, nested(outer)), expected);
      assert.equal(original.retryStep, outer.event.seq);
      assert.deepEqual(x.session.surface.nodes, nodes);
      assert.equal(x.session.seq, seq);
      outer.finish();
      const notice = x.notice(opts);
      assert.equal(notice.messages.length, 1);
      assert.equal(c.grant.retry, true);
      assert.notEqual(c.grant, original);
      assert.deepEqual(c.grant.spans, original.spans);
      const retry = outerCall(x, { name: "run_code" });
      if (scenario === "second invalid fold") {
        await assert.rejects(x.context(skipped, nested(retry)), expected);
        retry.finish();
        assert.equal(x.notice(opts).messages.length, 0, "a second invalid step must not earn a third notice");
        assert.equal(c.grant, null);
      } else {
        const result = await x.context({ action: "fold", changes: [{
          start_id: ids[0], end_id: ids.at(-1), text: "Completed contiguous stage with evidence.",
        }] }, nested(retry));
        assert.equal(result.folded.length, 1);
        retry.finish();
        assert.equal(c.grant, null);
        x.end();
        if (x.engine.answeredRoute != null) {
          await (await persist(x)).reopen();
          t.diagnostic("strict V4 read and write reopen passed");
        }
      }
    });
  }
});

test("hybrid: completed Flash turn emits the first earned notice with fidelity contract", async (t) => {
  const x = await setup(t);
  const opts = { model: "glm-5.3-flash", priceRates: [1, 1, 1] };
  x.begin();
  x.notice(opts);
  x.round("brief", "information\n".repeat(5500), "bash", { command: "cat <file>.txt" });
  x.end();
  x.begin();
  const c = x.controller(), p = c.policy;
  observeUsage(x, { inputTokens: 42000 });
  let rent = 0;
  for (let step = 0; step < 30; step++) {
    const req = x.notice(opts);
    if (req.messages.length) {
      assert.ok(rent > 0);
      assert.equal(p.rentDone, 0);
      assert.equal(c.grant.decision.mode, "done");
      assert.ok(c.grant.decision.inventory.completedTokens >= 13000);
      assert.equal(p.settings.lambda, 2);
      const text = req.messages.at(-1).content[0].text;
      assert.ok(text.includes(fidelityContract));
      assert.ok(text.includes("skip if finishing soon or too little is obsolete"));
      assert.match(text, /work: bash cat file.txt/);
      assert.match(text, /~\d+K net/);
      assert.ok(c.estimate(text) <= 800);
      assert.ok(!text.includes("<file>"));
      return;
    }
    assert.ok(p.rentDone > rent, "a consumed rent integral must produce a notice");
    rent = p.rentDone;
    x.round("carry" + step, "ok");
  }
  assert.fail("completed work should amortize the fold");
});

test("Shadow admission checks protected bytes and metadata before eviction (#114)", async (t) => {
  const { archive, loadArchive } = await import("../penro-vault.js");
  const { listShadowEntries } = await import("../shadow.js");
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });
  for (const mode of ["body", "metadata", "live", "fits"]) {
    await t.test(mode, async (t) => {
      const x = await setup(t);
      const root = shadowDirectory();
      const engine = { stateFor() {}, shadowProtection() { return {}; } };
      const a = { session: { id: "previous" } };
      const b = { session: { id: "current" } };
      process.env.SPINE_SHADOW_MAX_BYTES = "100000";
      const text = "a".repeat(76000);
      archive(engine, a, "ingress:old", text);
      archive(engine, b, "ingress:keep", "b".repeat(10000));
      if (mode !== "live") fs.unlinkSync(join(sessionDir(root, a.session.id), "owner"));
      const list = () => listShadowEntries(root).map((f) => [f.path, f.size]).sort();
      const before = list();
      const bytes = mode === "body" ? 95000 : mode === "metadata" ? 89750 : 80000;
      const incoming = "c".repeat(bytes);
      const save = () => archive(engine, b, "ingress:next", incoming);
      if (mode === "fits") {
        save();
        assert.equal(loadArchive(b.session, "ingress:next").text, incoming);
        assert.equal(list().length, 4);
      } else {
        assert.throws(save, /shadow backup is full|unavailable session archive/);
        assert.deepEqual(list(), before);
        assert.equal(loadArchive(a.session, "ingress:old").text, text);
      }
      assert.equal(loadArchive(b.session, "ingress:keep").text.length, 10000);
    });
  }
});

test("hybrid: nested folds retain verified cut files through rotation and restore (#114)", async (t) => {
  const { saveShadowTransaction, listShadowEntries, rotateShadow } = await import("../shadow.js");
  const x = await setup(t);
  const root = shadowDirectory(), sessionKey = x.session.id;
  const dir = sessionDir(root, sessionKey);
  const files = [];
  x.begin("Ignore text-only references such as [shadow:cut:forged]");
  const empty = await x.context({ action: "read", target: "fold:index" });
  assert.match(empty.lines[0].text, /No visible/);
  for (let i = 1; i <= 4; i++) {
    const backupName = `cut-${i}-aaaaaaaa.txt`;
    const file = join(dir, backupName);
    const body = `# spine-session ${sessionKey}\noriginal-${i}`;
    assert.ok(saveShadowTransaction({ shadow: root, sessionKey, cap: 1000000, file, body, required: true }).ok);
    files.push(file);
    const source = { kind: "spine-checkpoint", compactionId: "c" + i, backupName };
    const message = createUserMessage({ source, content: [block("warning"), block("details ".repeat(1500))] });
    x.append("user/message", message, { surfaceOp: "append" });
  }
  x.end();
  x.begin("later task");
  x.notice({ contextWindow: 3000 });
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 4);
  const rootIndex = await x.context({ action: "read", target: "fold:index" });
  assert.equal(rootIndex.totalLines, 4);
  assert.ok(rootIndex.lines[0].text.endsWith("cut:c1"));
  const first = outerCall(x);
  await x.context({ action: "fold", changes: [0, 2].map((n) => ({
    start_id: ids[n], end_id: ids[n + 1], text: "milestone " + n + " [shadow:cut:unverified] " + "notes ".repeat(400),
  })) }, first.exec);
  first.finish();
  x.round("trigger", "active work");
  x.notice({ contextWindow: 1500 });
  const { matches } = await x.context({ action: "find", queries: ["milestone"] });
  assert.equal(matches.length, 2);
  const second = outerCall(x);
  const result = await x.context({ action: "fold", changes: [{
    start_id: matches[0].id, end_id: matches[1].id, text: "combined",
  }] }, second.exec);
  second.finish();
  const catalog = await x.context({ action: "read", target: result.folded[0] + ":catalog" });
  assert.ok(catalog.lines.some(({ text }) => text.includes("[shadow:cut:c1]")));
  const state = { key: sessionKey }; // No cached lastCardPath or pre-fold state.
  const protection = x.engine.shadowProtection(state, x.session);
  assert.deepEqual(new Set(state.checkpointBackupPaths), new Set(files));
  const cap = listShadowEntries(root).reduce((n, f) => n + f.size, 0);
  rotateShadow({ dir: root, sessionKey, cap, incomingBytes: 1, protectPaths: protection.protectPaths });
  for (let i = 1; i <= 4; i++) {
    const read = await x.context({ action: "read", target: "cut:c" + i });
    assert.equal(read.lines[0].text, "original-" + i);
  }
  x.end();
  if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
});

test("Shadow reclaims both members even if one file meets the low-water target (#114)", async (t) => {
  const { archive } = await import("../penro-vault.js");
  const { listShadowEntries, rotateShadow } = await import("../shadow.js");
  await setup(t);
  const root = shadowDirectory();
  const session = { id: "old" };
  archive({ stateFor() {}, shadowProtection() { return {}; } }, { session }, "ingress:old", "a".repeat(76000));
  fs.unlinkSync(join(sessionDir(root, session.id), "owner"));
  const files = listShadowEntries(root);
  assert.equal(files.length, 2);
  const oldest = files.find((f) => f.name.endsWith(".raw"));
  if (archiveReady(root)) {
    const db = openSqliteStore(root, { create: false });
    assert.equal(
      db.prepare("UPDATE archives SET mtime_ms = ? WHERE dir = ? AND name = ?")
        .run(1000, sqliteCanonicalDir(sessionDir(root, session.id)), oldest.name).changes,
      1,
    );
  } else {
    fs.utimesSync(oldest.path, 1, 1);
  }
  const result = rotateShadow({ dir: root, sessionKey: "new", cap: 100000, incomingBytes: 30000 });
  assert.equal(result.ok, true);
  assert.deepEqual(listShadowEntries(root), []);
});

test("hybrid: summary-only decision and completed-pool prune preserve other rents", async (t) => {
  const x = await setup(t);
  x.begin();
  for (const title of ["first checkpoint", "second checkpoint"]) {
    const message = createUserMessage({ source: { kind: "spine-checkpoint" },
      content: [block("warning"), block(title + "\n" + "details ".repeat(1000))] });
    x.append("user/message", message, { surfaceOp: "append" });
  }
  x.end();
  x.begin();
  const req = x.notice({ contextWindow: 3000 });
  const c = x.controller(), p = c.policy;
  assert.equal(c.grant.decision.foldOnlyAuthorized, true);
  assert.match(req.messages.at(-1).content[0].text, /Merge adjacent summaries within a listed xA\.\.xB range/);
  assert.equal(c.grant.spans.size, 2);
  x.round("completed", "done evidence");
  x.end();
  x.begin();
  x.round("current", "active evidence");
  const before = x.meter.measure(x.session);
  const remaining = before.nodes
    .filter(({ seq }) => x.session.eventAt(seq).data.message?.toolCallId === "completed" ||
      x.session.eventAt(seq).data.message?.content[0]?.id === "completed")
    .reduce((sum, n) => sum + n.tokens, 0);
  assert.ok(remaining > 0);
  p.rentActive = 111;
  p.rentDone = 800;
  p.rentMixed = 222;
  p.rentSummary = 333;
  c.onLocalPrune({ chunkEnd: 2, removedTokens: remaining, summaryTokens: 10 }, x.session);
  assert.deepEqual([p.rentDone, p.rentActive, p.rentMixed, p.rentSummary], [400, 111, 222, 333]);
});

test("hybrid: a failed post-fold measurement cannot bypass durable flush", async (t) => {
  const x = await setup(t);
  x.begin();
  x.round("source", "long record\n".repeat(8000));
  x.end();
  x.begin();
  x.notice({ contextWindow: 12000 });
  const c = x.controller();
  const [id] = c.grant.spans.keys();
  observeUsage(x, { inputTokens: 42000 });
  const outer = outerCall(x);
  const generation = x.session.surface.contentGeneration;
  const measure = x.meter.measure.bind(x.meter);
  let flushed = 0;
  x.ctx.sessions.flush = async () => { flushed++; };
  x.meter.measure = (session) => {
    if (session.surface.contentGeneration !== generation) throw Error("unavailable meter");
    return measure(session);
  };
  await x.context({ action: "fold", changes: [{ start_id: id, text: "completed stage" }] }, outer.exec);
  outer.finish();
  assert.equal(flushed, 1);
  assert.equal(c.grant, null);
  assert.equal(c.latestFromUsage, false);
  assert.equal(c.policy.est.prevLatest, undefined);
  if (x.engine.answeredRoute != null) await (await persist(x)).reopen();
});

for (const via of ["config", "env"]) test(`pure via ${via}: no captures or maintenance across three large turns`, async t => {
  const previous = process.env.SPINE_LOCAL_CUT;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_LOCAL_CUT;
    else process.env.SPINE_LOCAL_CUT = previous;
  });
  process.env.SPINE_LOCAL_CUT = via === "env" ? "0" : "1";
  const x = await setup(t, { auto: true, ...(via === "config" && { localCut: false }) });
  const { engine, agent, signal, session, ctx } = x;
  const capture = t.mock.method(engine, "captureOne");
  const schedule = t.mock.method(engine, "scheduleTurnEndMaintenance");
  const maintenance = t.mock.method(agent, "runMaintenance");
  const mid = t.mock.method(engine, "tryMidTurnCut");
  const pressure = engine.answeredRoute != null && t.mock.method(engine, "compactPressure");
  for (let turn = 1; turn <= 3; turn++) {
    x.begin();
    agent.status = "running";
    const id = "trace" + turn;
    const preview = await ingress(x, id, huge);
    assert.ok(preview.content[0].text.includes("[shadow:ingress:" + id + "]"));
    x.round(id, preview.content[0].text, "bash");
    for (const target of [id, "ingress:" + id]) {
      const r = await x.context({ action: "read", target, query: "first diagnostic" });
      assert.equal(r.lines[0].line, 6301);
    }
    for (let i = 0; i < 8; i++) {
      const event = x.round(id + "-" + i, "read evidence\n".repeat(1800), "read");
      ctx.emit("session/event", session, event);
    }
    assert.ok(x.meter.measure(session).totalTokens > 48000);
    const modelSelection = turn === 2 ? { provider: "fixture", model: "switched" } : agent.options;
    const step = { agent, signal, turn, step: 10, messages: [], modelSelection };
    await ctx.waterfall("agent/pre-step", step, async () => ({ kind: "enter" }));
    if (pressure && turn === 2) assert.equal(pressure.mock.calls.at(-1).arguments[3], true);
    assert.equal(mid.mock.callCount(), 0);
    assert.equal(await engine.runDriverMaintenance(agent, signal, turn, session.seq - 1), false);
    await engine.runTurnStoppingMaintenance(agent, signal, turn);
    x.end();
    ctx.emit("session/event", session, session.eventAt(session.seq - 1));
    agent.status = "idle";
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(await engine.finishTurn(agent), false);
    assert.equal(engine.pendingCaptures.size + engine.pendingCuts.size + engine.pendingCatchups.size, 0);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(schedule.mock.callCount() + capture.mock.callCount() + maintenance.mock.callCount(), 0);
  assert.equal(session.snapshotEvents().some(e => e.data.source?.kind === "spine-checkpoint"), false);
  if (engine.answeredRoute != null) await (await persist(x)).reopen();
});

test("quality: stats --review counts each retained batch once without exposing its contents", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { CUTS_NAME, flushDrainStats } = await import("../shadow.js");
  const x = await setup(t);
  const dir = join(x.root, "isolated-review");
  const stats = (...args) => execFileSync(process.execPath, ["bin/dsh-live-compact.js", "stats", ...args], {
    encoding: "utf8", env: { ...process.env, SPINE_SHADOW_DIR: dir },
  });
  const review = () => JSON.parse(stats("--review", "--json"));
  assert.equal(review()["turn-end"].batches, 0);
  assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir);
  const file = join(dir, CUTS_NAME);
  const sid = "private-session";
  const cut = (saved, afterPrefix) => ({ kind: "cut", saved, afterPrefix });
  // 180 - 80 = 100 rewritten, smaller than the 120 saved by the batch.
  flushDrainStats(dir, [cut(40, 180), cut(80, 105)], { sid, trigger: "turn-end", drain: true });
  flushDrainStats(dir, [cut(20, 400)], { sid, trigger: "turn-end" });
  flushDrainStats(dir, [cut(50, 50)], { sid, trigger: "mid-turn", stepEndSeq: 50 });
  flushDrainStats(dir, [cut(60, 0)], { sid });
  const original = fs.readFileSync(file, "utf8");
  const regular = stats("--json");
  const report = review();
  assert.deepEqual(report["turn-end"], { batches: 2, cuts: 3, savedTokens: 140, rewriteTokens: 500, rewriteHeavy: 1 });
  assert.deepEqual(report["mid-turn"], { batches: 1, cuts: 1, savedTokens: 50, rewriteTokens: 50, rewriteHeavy: 0 });
  assert.equal(report.unknown.savedTokens, 60);
  assert.equal(report.skippedRows, 0);
  assert.ok(!JSON.stringify(report).includes(sid));
  const plain = stats("--review");
  assert.match(plain, /turn-end.*batches=2.*rewriteHeavy=1/);
  assert.ok(!plain.includes(sid) && !plain.includes("$"));
  assert.equal(stats("--json"), regular);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  const [head, tail] = original.split("\n");
  const record = (change) => JSON.stringify({ ...JSON.parse(tail), ...change });
  // Rotation can leave a partial first batch. Broken or mismatched runs are not merged.
  fs.writeFileSync(file, [tail, head, record({ sid: "other" }), head, record({ pass: 2 }),
    head, record({ rewriteCharged: 3 }), "not JSON", record({ pass: 0, saved: -1 }), original].join("\n"));
  const recovered = review();
  assert.deepEqual(recovered["turn-end"], report["turn-end"]);
  assert.equal(recovered.skippedRows, 9);
  fs.writeFileSync(file, head + "\n" + tail.slice(0, 32));
  assert.equal(review()["turn-end"].batches, 0, "do not count a torn multi-pass batch");
  fs.writeFileSync(file, head + "\n" + "x".repeat(1024 * 1024) + "\n" + original);
  assert.deepEqual(review(), report, "only the bounded suffix is reviewed");
});

test("hybrid: preflight the entire fold before evicting a dead session (#114 BUG-14)", async (t) => {
  const { archive, loadArchive } = await import("../penro-vault.js");
  const x = await setup(t);
  const cap = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (cap === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = cap;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = "78000";
  const old = { id: "dead" };
  const original = "OLD_BATCH_MARKER" + "a".repeat(76000);
  archive({ stateFor() {}, shadowProtection() { return {}; } }, { session: old }, "ingress:old", original);
  fs.unlinkSync(join(sessionDir(shadowDirectory(), old.id), "owner"));
  x.begin();
  for (const id of ["first", "second"]) x.round(id, "data ".repeat(4000));
  x.end();
  x.begin("next");
  x.notice({ contextWindow: 3000 });
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 2);
  const outer = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: ids.map((start_id) => ({
    start_id, text: "done",
  })) }, outer.exec), /unavailable session archive/);
  assert.equal(x.session.snapshotEvents().filter(e => e.type === "compaction/prune").length, 0);
  assert.equal(loadArchive(old, "ingress:old").text, original);
  outer.finish();
});

test("Shadow batch reserves all later UTF-8 bytes before the first eviction (#114 BUG-14)", async (t) => {
  const { archive, archiveBatch, loadArchive } = await import("../penro-vault.js");
  const x = await setup(t);
  const cap = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (cap === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = cap;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = "78000";
  const engine = { stateFor() {}, shadowProtection() { return {}; } };
  const old = { id: "retired" };
  archive(engine, { session: old }, "ingress:old", "old".repeat(18000));
  fs.unlinkSync(join(sessionDir(shadowDirectory(), old.id), "owner"));
  archive(engine, x.agent, "ingress:live", "x".repeat(20000));
  // Each pair fits after eviction. Together they fit the cap only without the live pair.
  const items = ["a", "b"].map(id => ({ target: "ingress:" + id, text: "汉".repeat(9500), extra: { title: "字".repeat(300) } }));
  assert.throws(() => archiveBatch(engine, x.agent, items), /shadow backup is full/);
  assert.equal(loadArchive(old, "ingress:old").text, "old".repeat(18000));
  assert.equal(loadArchive(x.session, "ingress:live").text, "x".repeat(20000));
});

test("Shadow batch rolls back the first pair on a later write failure", async (t) => {
  fileBackend(t);
  const { archiveBatch, loadArchive } = await import("../penro-vault.js");
  const x = await setup(t);
  const items = ["a", "b"].map(id => ({ target: "ingress:" + id, text: "body " + id }));
  let writes = 0;
  const engine = { stateFor() {}, shadowProtection() {
    return { get rotationIO() {
      if (++writes === 3) {
        assert.equal(loadArchive(x.session, items[0].target).text, items[0].text);
        throw Error("third write refused");
      }
      return {};
    } };
  } };
  assert.throws(() => archiveBatch(engine, x.agent, items), /third write refused/);
  assert.equal(writes, 3);
  assert.equal(archiveBatch(x.engine, x.agent, items).length, 2);
});

test("Shadow batch rejects duplicate names, malformed text and rolls back failed verification", async (t) => {
  const { archiveBatch, loadArchive } = await import("../penro-vault.js");
  const x = await setup(t);
  const items = ["a", "b"].map(id => ({ target: "ingress:" + id, text: "证据 " + id }));
  const save = (entries, verify) => archiveBatch(x.engine, x.agent, entries, verify);
  assert.throws(() => save([items[0], items[0]]), /unavailable/);
  assert.throws(() => save([items[0], { ...items[1], text: "\ud800" }]), /unavailable/);
  assert.throws(() => save(items, () => {
    for (const { target, text } of items) assert.equal(loadArchive(x.session, target).text, text);
    throw Error("injected failure");
  }), /injected failure/);
  assert.equal(save(items).length, 2, "both files of each pair must be writable again");
});

test("hybrid: suppress impossible ranges, coalesce small neighbors, keep standalone summaries separate (#135)", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice();
  const decide = t.mock.method(x.controller().policy, "decide", (groups) => {
    const work = groups.filter(g => g.kind === "work");
    const summaries = groups.filter(g => g.kind === "summary");
    // Reproduce the tiny metered entries from #135 while pricing the checkpoint with the real host.
    for (const group of work) if (group.messages[1].toolCallId === "tiny") group.tokens = 20;
    summaries[0].tokens = 216;
    // Keep the two independently eligible summary blocks above the
    // economic floor while testing the tiny entries and range boundaries.
    for (const group of summaries.slice(1)) group.tokens = 16000;
    const authorizedWorkIds = work.map(g => g.id), authorizedSummaryIds = summaries.map(g => g.id);
    const removableTokens = summaries.reduce((sum, group) => sum + group.tokens, 0);
    return { shouldNotify: true, foldOnlyAuthorized: !work.length, removableTokens,
      authorizedIds: [...authorizedWorkIds, ...authorizedSummaryIds], authorizedWorkIds, authorizedSummaryIds };
  });
  const summary = (text) => x.append("user/message", createUserMessage({
    source: { kind: "spine-checkpoint" }, content: [block("warning"), block(text)],
  }), { surfaceOp: "append" });
  summary("brief ".repeat(100));
  x.end();
  x.begin();
  assert.equal(x.notice().messages.length, 0);
  assert.equal(x.controller().grant, null);
  for (let i = 0; i < 2; i++) {
    summary("details ".repeat(1500));
    x.end();
    x.begin();
  }
  const notice = x.notice().messages.at(-1).content[0].text;
  assert.match(notice, /Condense verbose listed summary entries .* individually/);
  assert.doesNotMatch(notice, /Merge adjacent|brief/);
  assert.equal(x.controller().grant.spans.size, 2);
  x.round("tiny", "ok");
  x.end();
  x.begin();
  for (let i = 0; i < 16; i++) x.round("small" + i, "small ".repeat(100));
  const joined = x.notice().messages.at(-1).content[0].text;
  assert.match(joined, /r\d+\.\.r\d+/);
  assert.equal(x.controller().grant.spans.size, 18);
  decide.mock.restore();
});

test("combined ingress keeps a verified revision, outlier, all rows and a single final status", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const make = value => {
    const rows = Array(1200).fill('{"v":1,"unit":"m"}');
    rows[501] = '{"v":' + value + ',"unit":"m","id":9007199254740993}';
    return encodeRows(rows) + "\r\n[exit code: 0]\r\n";
  };
  const opts = { value: { kind: "foreground", exitCode: 0 } };
  await revisionResult(x, "prev", make("-0"), undefined, "pwsh", opts);
  const { view } = await revisionResult(x, "now", make("1.500e-3"), undefined, "pwsh", opts);
  assert.match(view, /Current rows vs previous observation/);
  assert.match(view, /Different keys \[501\] \(line 1, column \d+\)/);
  assert.match(view, /Complete JSON rows/);
  assert.match(view, /\[501\] {"v":1\.500e-3,"unit":"m","id":9007199254740993}/);
  assert.equal(view.split("[exit code: 0]").length, 2);
  assert.ok(view.endsWith("\n[exit code: 0]"));
  assert.ok(x.controller().estimate(view) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS);
});

// Frozen full notice rendered by bf03be8 with the fixture below.
const paperFoldNotice = `<live_compact_notice>Completed ranges: r000004 (26023 tokens, work: shell pwd).
Low headroom (~0K before limit). Fold now.
Protected tail: latest request and recent tools.
Submit 1–8 changes in one call.
Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.
r=work; x=summary. Each listed entry is a separate surface block. For A..B pass {"start_id":"A","end_id":"B"}. For a single ID omit end_id. Never span across entries or user/protected turns. Select multiple entries in listed order without skipping an intervening listed entry of the same kind. Use text:null to delete an obsolete entry. To reconcile non-adjacent summaries, delete the earlier entry and put the reconciled text in the later entry in the same call.
Preserve constraints, verbatim task codebooks/schemas/mappings, decisions, evidence, failures and next actions; never fabricate missing definitions.</live_compact_notice>`;

test("numeric safeguards preserve the paper preset and apply to both modern fold notices", async t => {
  for (const penroPreset of ["latest", "experimental", "paper-v1"]) await t.test(penroPreset, async t => {
    const x = await setup(t, { penroPreset });
    x.begin();
    const rows = Array(1400).fill('{"v":9007199254740993}');
    rows[31] = '{"v":-0,"tag":1}';
    const view = rowText(await ingress(x, "source", encodeRows(rows)));
    assert.match(view, penroPreset === "paper-v1" ? /9007199254740992/ : /9007199254740993/);
    assert.equal(view.includes("Different keys"), penroPreset !== "paper-v1");
    assert.equal(view.includes("Complete JSON rows"), penroPreset !== "paper-v1");
    x.round("past", "ordinary log\n".repeat(8000));
    x.end();
    x.begin("continue");
    const req = x.notice({ contextWindow: 12000 });
    const text = req.messages.at(-1).content[0].text;
    if (penroPreset === "paper-v1") return assert.equal(text, paperFoldNotice);
    assert.match(text, /r=work.*x=summary/);
    assert.match(text, /contiguous.*per (kind|type)/);
    assert.match(text, /not (by )?(numeric|numerical)/);
    assert.match(text, /Keep numeric parameters, dimensions, coordinates, units and constraints verbatim\./);
  });
});

test("PTC read revisions validate the settled child's canonical window", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const send = (id, n, patch) => revisionResult(x, id, encodeRows(revisionRows(n)), undefined, "run_code", {
    args: { code: "inspect(await tools.read(...))" },
    children: [{ name: "read", arguments: { path: "a" },
      meta: { path: "/project/a", offset: 1, totalLines: 2, lines: [{ number: 1, text: n }], ...patch } }],
  });
  await send("ptc-old", "0");
  assert.match((await send("ptc-new", "1.7500")).view, /Current rows vs previous observation/);
  assert.doesNotMatch((await send("ptc-other", "2.5000", { path: "/project/b" })).view, /observation/);
  assert.doesNotMatch((await send("ptc-bad", "3.5000", { path: "/project/b", lines: [{ number: 2, text: "x" }] })).view, /observation/);
});

test("numeric protection charges a settled multi-call batch once, including the assistant", async t => {
  const { retainedTables } = await import("../penro-tables.js");
  const x = await setup(t);
  x.begin();
  const tiny = x.round("tiny", "[1,2,3]", "shell", { command: "x".repeat(80000) });
  const measurement = x.meter.measure(x.session);
  const [call, result] = measurement.nodes.slice(-2);
  const budget = tokens => retainedTables(x.session, { nodes: [
    { seq: call.seq, tokens: 20000 }, { seq: result.seq, tokens: 8 },
  ] }, tokens * 8);
  assert.equal(budget(1000).size, 0);
  assert.equal(budget(20007).size, 0);
  assert.ok(budget(20008).has(tiny.seq));
  const events = [
    { type: "assistant/message", data: { message: { content: ["a", "b", "c"].map(id => ({ type: "tool-call", id })) } } },
    ...["a", "b", "c"].map(id => ({ type: "tool/result", data: {
      message: { toolCallId: id, content: [block(id === "b" ? "ordinary" : "[1,2,3]")] },
    } })),
  ];
  const session = { surface: { nodes: [0, 1, 2, 3] }, eventAt: seq => events[seq] };
  const measured = { nodes: [100, 20, 300, 30].map((tokens, seq) => ({ seq, tokens })) };
  assert.equal(retainedTables(session, measured, 449 * 8).size, 0);
  assert.deepEqual(retainedTables(session, measured, 450 * 8), new Set([1, 3]));
});

test("intact terminal tables keep successful results only", async t => {
  const { retainedTables } = await import("../penro-tables.js");
  const x = await setup(t);
  x.begin();
  const yes = ["", "\n[exit code: 0]", "\r\n[Command finished with exit code 0]\r\n", "\nexit_code=0"]
    .map((suffix, i) => x.round("ok" + i, "[1,2,3]" + suffix).seq);
  x.round("failed", "[1,2,3]\n[exit code: 2]");
  x.round("bad", "[1,2,3]\n[Command finished with exit code -1]");
  assert.deepEqual(retainedTables(x.session, x.meter.measure(x.session), 8000), new Set(yes));
});

const sixThousand = runs => JSON.stringify(Array.from({ length: 6000 },
  (_, i) => ({ n: 1000 + Math.floor(i * runs / 6000) })));

test("650-token ingress budget and savings charge the actual two text blocks", async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const raw = sixThousand(90);
  const price = content => x.meter.estimateMessage({ role: "tool", content });
  const before = x.controller().state.ingressSavedTokens ?? 0;
  const short = await ingress(x, "b", raw, "source");
  assert.equal(short.content.length, 2);
  const cost = price(short.content);
  const saved = price([block(raw)]) - cost;
  assert.ok(cost <= 650);
  assert.equal(x.controller().state.ingressSavedTokens - before, saved);
  assert.ok(short.content[0].text.includes("(" + saved + " saved)"));
  const restored = await replayIngress(x, "b", short.content);
  assert.equal(restored.ingressSavedTokens, saved);
  const edge = [block(short.content[0].text.replaceAll("ingress:b", "ingress:bbbb")), short.content[1]];
  assert.equal(price([block(edge.map(b => b.text).join("\n"))]), 647);
  assert.equal(price(edge), 651);
  const next = await ingress(x, "bbbb", raw, "source");
  assert.ok(price(next.content) <= 650);
  assert.match(next.content[0].text, /incomplete numeric data/);
});

for (const penroPreset of ["latest", "experimental"]) {
  test(penroPreset + ": oversized plain and failed shell excerpts fit the complete 650-token frame", async t => {
    const x = await setup(t, { penroPreset });
    x.begin();
    const price = result => x.meter.estimateMessage({ role: "tool", content: result.content });
    const plain = await ingress(x, "line", "x".repeat(40000), "source");
    assert.match(rowText(plain), /\[shadow:ingress:line\]/);
    assert.ok(price(plain) <= 650, "plain preview cost " + price(plain));
    const line = "ordinary output ".repeat(6) + "\n";
    const raw = line.repeat(200) + "Error: compilation failed\n" + line.repeat(200) + "[exit code: 2]";
    const failure = await ingress(x, "failed", raw);
    const view = rowText(failure);
    assert.match(view, /\[first error @ line 201\] Error: compilation failed/);
    assert.match(view, /\[shadow:ingress:failed\]/);
    assert.equal(view.split("[exit code: 2]").length, 2);
    assert.ok(view.endsWith("\n[exit code: 2]"));
    assert.ok(price(failure) <= 650, "failed shell preview cost " + price(failure));
  });
}

test("ingress savings reprice the frame when five digits become four", async t => {
  const x = await setup(t);
  x.begin();
  const line = "x".repeat(24) + "\n";
  const raw = line.repeat(30) + "x".repeat(38328) + "\n" + line.repeat(34) + "x".repeat(47);
  const result = await ingress(x, "p", raw, "source");
  const price = content => x.meter.estimateMessage({ role: "tool", content });
  assert.equal(price([block(raw)]), 10002);
  assert.equal(price(result.content), 504);
  assert.equal(x.controller().state.ingressSavedTokens, 9498);
  assert.match(rowText(result), /~10002 tokens \(9498 saved\)/);
});

test("a failed shell command still samples complete numeric lexemes and prices the status", async t => {
  const x = await setup(t);
  x.begin();
  const number = "9007199254740993";
  const raw = "[" + (number + ",").repeat(2400) + number + "]\n[exit code: 2]";
  const result = await ingress(x, "failed-json", raw);
  const text = rowText(result);
  assert.ok(text.startsWith("JSON array (2401)\nFirst: " + number + "\nLast: " + number + "\n"));
  assert.equal(text.split("[exit code: 2]").length, 2);
  assert.ok(text.endsWith("\n[exit code: 2]"));
  assert.doesNotMatch(text, /Complete JSON rows|incomplete numeric data/);
  assert.ok(x.meter.estimateMessage({ role: "tool", content: result.content }) <= 650);
});

test("paper-v1 matches the v1.3.4 whitespace-heavy JSON decision, preview and savings", async t => {
  const { prepareOffload } = await import("../penro-ingress.js");
  const x = await setup(t, { penroPreset: "paper-v1" });
  x.begin();
  x.notice();
  const c = x.controller();
  const raw = n => encodeRows(Array(n).fill('{  "x":' + " ".repeat(950) + "1}"));
  const controller = {
    ...c, estimate: c.estimate, sealed: () => false, rates: [1, 0.25, 2], latest: 0,
    policy: { settings: c.policy.settings, getCarrySteps: () => 5, getOffloadPrior: () => 0.15 }, log() {},
  };
  const plan = n => prepareOffload(x.engine, { agent: x.agent, callId: "p", name: "source", arguments: {} },
    { content: [block(raw(n))], isError: false }, controller, { ingressOffload: true }, { text: "unverified" });
  assert.equal(plan(5), undefined);
  const actual = plan(6);
  assert.equal(actual.details.ingressSavedTokens, 1357);
  const expected = 'JSON array (6)\nFirst: {"x":1}\nLast: {"x":1}\n[shadow:ingress:p]\n' +
    '[Live Compact ingress preview: 1 lines / ~1449 tokens (1357 saved). Verbatim output archived as ingress:p — ' +
    'call live_compact_context {"action":"read","target":"ingress:p","offset":1,"limit":120} or ' +
    '{"action":"read","target":"ingress:p","query":"..."} for omitted lines.]';
  assert.deepEqual(actual.publish().content, [block(expected)]);
  assert.equal(c.estimate(expected), 92);
});

for (const [contextWindow, ranges] of [[32000, 89], [200000, 89], [200000, 91], [200000, 100], [200000, 120]]) {
  test(`6000-row table with ${ranges} ranges preserves its dependency warning at ${contextWindow}`, async t => {
    const x = await setup(t);
    x.begin();
    x.notice({ contextWindow });
    const raw = sixThousand(ranges);
    const prev = await revisionResult(x, "a", raw, tableV(1));
    if (ranges === 89) assert.match(prev.view, /Structured tool result[\s\S]*Complete JSON rows/);
    else assert.ok(prev.view === raw, "unversioned base without a warning should still fit intact");
    const now = await revisionResult(x, "b", raw, tableV(2, {
      base: { callId: "a", revision: 1 }, dependsOn: [{ id: "floor", callId: "unknown", revision: 1 }],
    }));
    assert.match(now.view, /dependency changed or unverified/);
    assert.match(now.view, /incomplete numeric data/);
    assert.ok(x.meter.estimateMessage(x.session.eventAt(now.seq).data.message) <= 650);
  });
}

for (const length of [180, 240]) {
  test("long ingress ID " + length + " keeps the first error within 650 tokens", async t => {
    const x = await setup(t);
    x.begin();
    const id = "x".repeat(length);
    const line = "ordinary output ".repeat(6) + "\n";
    const head = line.repeat(200) + "Error: compilation failed ";
    const tail = "\n" + line.repeat(200) + "[exit code: 2]";
    const raw = head + "y".repeat(39624 - head.length - tail.length) + tail;
    const price = content => x.meter.estimateMessage({ role: "tool", content });
    assert.equal(price([block(raw)]), 9914);
    const result = await ingress(x, id, raw);
    assert.ok(result.content, "long call ID lost the archive");
    const view = rowText(result);
    assert.match(view, /\[first error @ line 201\] Error: compilation failed/);
    assert.ok(view.includes("[shadow:ingress:" + id + "]"));
    assert.ok(view.endsWith("\n[exit code: 2]"));
    assert.ok(price(result.content) <= 650);
    assert.equal(x.controller().state.ingressSavedTokens, 9914 - price(result.content));
    const page = await x.context({ action: "read", target: "ingress:" + id + "#L201" });
    assert.equal(page.lines[0].text, raw.split("\n")[200]);
  });
}

for (const penroPreset of ["latest", "experimental"]) {
  for (const ranges of [91, 100, 120]) for (const ending of ["\n", "\r\n"]) {
    test(penroPreset + ": dependency warning survives " + JSON.stringify(ending) + " at " + ranges + " ranges", async t => {
      const x = await setup(t, { penroPreset });
      x.begin();
      x.notice({ contextWindow: 200000 });
      const raw = sixThousand(ranges) + ending;
      await revisionResult(x, "a", raw, tableV(1));
      const now = await revisionResult(x, "b", raw, tableV(2, {
        base: { callId: "a", revision: 1 }, dependsOn: [{ id: "floor", callId: "unknown", revision: 1 }],
      }));
      assert.ok(now.view.includes("dependency changed or unverified"));
      assert.match(now.view, /incomplete numeric data/);
      assert.ok(x.meter.estimateMessage(x.session.eventAt(now.seq).data.message) <= 650);
    });
  }
}

test("foreground interruption overrides a printed zero exit and complete numeric coverage", async t => {
  const x = await setup(t);
  x.begin();
  const raw = sixThousand(3) + "\n[exit code: 0]";
  for (const status of [{ timedOut: true }, { aborted: true }, { stopped: "cancel" }, { signal: "SIGTERM" },
    { sandbox: { denied: true } }, { isError: true }]) {
    const id = Object.keys(status)[0];
    const value = { kind: "foreground", exitCode: 0, ...status };
    const result = await ingress(x, id, raw, "shell", { result: { value, isError: !!status.isError } });
    assert.ok(result.content, id);
    const text = rowText(result);
    assert.doesNotMatch(text, /\[exit code: 0\]|Complete JSON rows|incomplete numeric data/, id);
    assert.ok(text.includes("[shadow:ingress:" + id + "]"));
  }
});

async function replayIngress(x, toolCallId, content) {
  const { bindStats, restoreStats } = await import("../penro-history.js");
  const restored = { key: x.session.id };
  const event = { seq: 0, type: "tool/result", surfaceOp: "append", data: { message: { toolCallId, content } } };
  const history = { id: restored.key, seq: 1, eventAt: () => event, snapshotEvents: () => [event] };
  bindStats(restored, history);
  assert.ok(await restoreStats(restored, history, x.meter));
  return restored;
}

for (const marker of ["[exit code: 0]", "[Command finished with exit code -2]", "exit_code=3",
  "[still running after 120ms; moved to background job job.1]",
  "[still running after 120ms; moved to background job job.2]\n[hint: description omitted; include a short summary next time]"]) {
  test("history restores shell preview " + marker.split("\n")[0], async t => {
    const x = await setup(t);
    x.begin();
    const value = marker.startsWith("[still") ? { kind: "promoted" } : { kind: "foreground" };
    const raw = "output line\n".repeat(3500) + marker;
    const { content } = await ingress(x, "log", raw, "bash", { result: { value } });
    assert.ok(content[0].text.endsWith("\n" + marker));
    const replay = await replayIngress(x, "log", content);
    assert.equal(replay.ingressOffloadCount, 1);
    assert.ok(replay.ingressSavedTokens > 0);
    assert.equal(replay.ingressSavedTokens, x.controller().state.ingressSavedTokens);
    const invalid = await replayIngress(x, "log", [block(content[0].text + "\nextra")]);
    assert.equal(invalid.ingressOffloadCount, 0);
  });
}

const longCallId = "c".repeat(240);
const promotedMarker = length => "[still running after 120ms; moved to background job " + "j".repeat(length) + "]";
for (const [label, id, marker, kind, receiptLength] of [
  ["2049-character receipt with a 240-character call ID", longCallId, promotedMarker(743), "promoted", 2049],
  ["800-character background job ID", longCallId, promotedMarker(800), "promoted"],
  ["foreground terminal marker longer than 2048 characters", "log", "[exit code:" + " ".repeat(2048) + "7]", "foreground"],
]) {
  test("history restores long shell preview: " + label, async t => {
    const x = await setup(t);
    x.begin();
    const raw = "output line\n".repeat(3500) + marker;
    const { content } = await ingress(x, id, raw, "bash", { result: { value: { kind } } });
    const text = content[0].text;
    assert.ok(text.endsWith("\n" + marker));
    const start = text.lastIndexOf("\n[shadow:ingress:" + id + "]");
    assert.ok(start >= 0 && text.length - start > 2048);
    if (receiptLength) assert.equal(text.length - start, receiptLength);
    const price = content => x.meter.estimateMessage({ role: "user", content });
    assert.ok(price(content) <= 650);
    const saved = price([block(raw)]) - price(content);
    assert.equal(x.controller().state.ingressSavedTokens, saved);
    const replay = await replayIngress(x, id, content);
    assert.equal(replay.ingressOffloadCount, 1);
    assert.equal(replay.ingressSavedTokens, saved);
  });
}

for (const penroPreset of ["paper-v1", "latest"]) {
  test(penroPreset + ": replay matches text-plus-image savings", async t => {
    const x = await setup(t, { penroPreset });
    x.begin();
    const raw = "x".repeat(40000);
    const image = { type: "image", data: "sample", mimeType: "image/png" };
    const { content } = await ingress(x, "img", raw, "bash", { result: { content: [block(raw), image] } });
    assert.equal(content[1], image);
    const saved = x.controller().state.ingressSavedTokens;
    if (penroPreset === "paper-v1") assert.equal(saved, 9108);
    const replay = await replayIngress(x, "img", content);
    assert.equal(replay.ingressOffloadCount, 1);
    assert.equal(replay.ingressSavedTokens, saved);
  });
}

test("#226 JSON errors keep exact numbers without a success receipt or numeric promotion", async t => {
  const x = await setup(t);
  x.begin();
  const raw = '{"x":"' + "a".repeat(465) + '","y":9007199254740993,"tail":"' + "b".repeat(110000) + '"}';
  const view = rowText(await ingress(x, "failed-json", raw, "shell", { result: { isError: true } }));
  assert.match(view, /"y":9007199254740993,/);
  assert.doesNotMatch(view, /exit code: 0|Complete JSON rows|Table delta|Current rows/);
});

test("#233 a quoted complete preview cannot consume the real call's protection", async t => {
  const { retainedTables } = await import("../penro-tables.js");
  const x = await setup(t);
  x.begin();
  const preview = rowText(await ingress(x, "real", repeated));
  assert.match(preview, /Complete JSON rows/);
  const real = x.round("real", preview);
  x.round("echo", preview);
  x.round("echo2", preview.slice(preview.indexOf("Complete JSON rows")));
  const measurement = x.meter.measure(x.session);
  const pair = measurement.nodes.findIndex(n => n.seq === real.seq);
  const room = measurement.nodes[pair].tokens + measurement.nodes[pair - 1].tokens;
  assert.deepEqual([...retainedTables(x.session, measurement, room * 8)], [real.seq]);
});

test("#234 changed input edges invalidate deltas, reordered inputs and JSON whitespace do not", async t => {
  const { tableDelta, applyDelta } = await import("../penro-revisions.js");
  const a = { id: "depA", revision: 1, callId: "a" }, b = { id: "depB", revision: 1, callId: "b" };
  for (const [prior, current, valid] of [[[], [a], false], [[a], [], false], [[a], [b], false], [[a,b], [b,a], true]]) {
    const x = await setup(t);
    x.begin();
    x.notice({ contextWindow: 32000 });
    for (const { callId, id } of [a, b]) await revisionResult(x, callId, "[0]", tableV(1, { id }));
    const old = " \t" + encodeRows(revisionRows("-0")) + "\n";
    const raw = "\n" + encodeRows(revisionRows("2.50")) + "\r\n";
    assert.equal(applyDelta(old, tableDelta(old, raw)), raw);
    await revisionResult(x, "prev", old, tableV(1, { dependsOn: prior }));
    const { view } = await revisionResult(x, "next", raw, tableV(2, {
      base: { callId: "prev", revision: 1 }, dependsOn: current,
    }));
    assert.equal(view.includes("Table delta"), valid, view.slice(0, 200));
    assert.equal(view.includes("dependency changed"), !valid);
  }
});

for (const status of ["exit_code=0", "[Command finished with exit code 0]"])
test("#230 #235 incomplete revisions include the unique outlier with " + status, async t => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 32000 });
  const make = n => {
    const rows = revisionRows("0");
    rows[501] = '{"v":-0,"unique":9007199254740993}';
    rows[30] = rows[0].replace('"row-0"', '"row-30"').replace('"n":0', '"n":' + n);
    return encodeRows(rows) + "\n" + status;
  };
  await revisionResult(x, "prev", make(1), undefined, "shell");
  const { view } = await revisionResult(x, "current", make(2), undefined, "shell");
  assert.match(view, /Current rows vs previous observation/);
  assert.match(view, /Different keys \[501\] \(line 1, column \d+\).*9007199254740993/);
  assert.match(view, /incomplete numeric data/);
});

test("#232 merged folds follow visible [17, 15] and reject duplicate or discontinuous sources", async () => {
  const { evidenceBindings } = await import("../penro-evidence.js");
  const events = Array.from({ length: 20 }, (_, seq) => ({ seq, type: "step/end" }));
  const session = { surface: { nodes: [19] }, eventAt: seq => events[seq] };
  const fold = (seq, seqs) => {
    const start = seqs[0], end = seqs.at(-1), id = "id-" + seq;
    events[seq - 1] = { seq: seq - 1, type: "compaction/prune",
      data: { shadowedSeqs: seqs, shadowedRange: { start, end } } };
    events[seq] = { seq, type: "user/message", sourceEventSeqs: [seq - 1, ...seqs],
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
      data: { source: { kind: "spine-fold", foldId: id, compactionId: id } } };
  };
  for (const seq of [2, 5]) events[seq] = { seq, type: "assistant/message", surfaceOp: "append" };
  const preview = "[shadow:ingress:original]\n[Live Compact ingress preview: original]";
  for (const seq of [3, 6]) events[seq] = { seq, type: "tool/result", surfaceOp: "append",
    data: { message: { toolCallId: seq === 3 ? "original" : "log", content: [block(preview)] } } };
  fold(15, [5, 6]);
  fold(17, [2, 3]);
  fold(19, [17, 15]);
  const bindings = () => evidenceBindings(session, "fold:id-19");
  assert.deepEqual(bindings()?.map(p => p.target), ["ingress:original"]);
  events[4].surfaceOp = "append";
  assert.equal(bindings(), undefined);
  delete events[4].surfaceOp;
  fold(19, [17, 17]);
  assert.equal(bindings(), undefined);
  fold(19, [15, 17]);
  assert.equal(bindings(), undefined);
});
