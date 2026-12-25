import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { captureOwnedToolResult, rawName, readRawToolResult } from "../raw.js";
import { recordSessionRawPin, rotateShadow, sessionDir } from "../shadow.js";
import { closeAllSqliteStores, isSqliteManagedDir, openSqliteStore, sqliteCaptureRaw, sqliteRawExists, sqliteReadRawByPath } from "../sqlite-store.js";
import { sqliteMigrationHold } from "../sqlite-migrate.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

function captured(t) {
  const h = runtime(t);
  const f = h.use(fixture());
  const { engine, ctx } = h.engine();
  h.capture(engine, f);
  const { session } = f;
  const dir = sessionDir(h.root, session.id);
  const row = engine.rawSeen.get(engine.rawKey(session, "long"));
  assert.ok(row?.ok);
  return { h, engine, ctx, session, dir, row };
}

for (const batch of [false, true]) {
  test(`restore owner with no new events (batch=${batch})`, (t) => {
    const { h, session, dir, row } = captured(t);
    const owner = join(dir, "owner");
    // Leave a genuine exited PID in the temporary session directory.
    execFileSync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid))", owner]);
    closeAllSqliteStores();
    const { engine } = h.engine();
    assert.ok(engine.readCaptureCursor(session.id) > 0);
    if (batch) engine.recoverVisibleRawBatch(session);
    else engine.captureSession(session);
    assert.equal(readFileSync(owner, "utf8").trim(), String(process.pid));
    rotateShadow({ dir: h.root, sessionKey: "other", cap: 1, incomingBytes: 2 });
    assert.ok(sqliteRawExists(row.path));
  });
}

test("sync recovery defers a busy session without pruning warm records and retries after release", (t) => {
  const { h, session, dir, engine, ctx } = captured(t);
  const owner = join(dir, "owner");
  writeFileSync(owner, String(process.ppid));
  const cold = h.engine().engine;
  assert.doesNotThrow(() => cold.captureSession(session));
  assert.equal(cold.rawVerifiedSet(session).size, 0);
  engine.ensurePruneGuard();
  const pruner = ctx.get("toolResultPruner");
  pruner.pruneSession(session);
  assert.equal(h.pruneCalls, 0);
  assert.equal(readFileSync(owner, "utf8"), String(process.ppid));
  unlinkSync(owner);
  cold.captureSession(session);
  assert.ok(cold.rawVerifiedSet(session).has("long"));
  pruner.pruneSession(session);
  assert.equal(h.pruneCalls, 1);
});

function failPins(root) {
  openSqliteStore(root).exec("CREATE TEMP TRIGGER fail_pin BEFORE INSERT ON pins BEGIN SELECT RAISE(ABORT, 'pin failed'); END");
}

test("cached pin failure is retryable", (t) => {
  const { h, engine, session, row } = captured(t);
  failPins(h.root);
  const result = engine.pinCachedRaw(session, row);
  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  openSqliteStore(h.root).exec("DROP TRIGGER fail_pin");
  assert.ok(engine.pinCachedRaw(session, row).ok);
});

test("failed final pin blocks the host pruner", (t) => {
  const { h, engine, ctx, session } = captured(t);
  engine.ensurePruneGuard();
  const pruner = ctx.get("toolResultPruner");
  failPins(h.root);
  pruner.pruneSession(session);
  assert.equal(h.pruneCalls, 0);
  openSqliteStore(h.root).exec("DROP TRIGGER fail_pin");
  pruner.pruneSession(session);
  assert.equal(h.pruneCalls, 1);
});

test("a failed first capture leaves no owner", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "failed");
  failPins(root);
  assert.equal(captureOwnedToolResult({ dir, toolCallId: "x", text: "hello" }).ok, false);
  assert.equal(existsSync(join(dir, "owner")), false);
});

test("another process cannot displace a live writer or export its database", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "live");
  assert.ok(captureOwnedToolResult({ dir, toolCallId: "a", text: "first" }).ok);
  const script = `
    import { captureOwnedToolResult } from "./raw.js";
    import { exportSqliteToLegacyDir } from "./sqlite-export.js";
    import { saveShadowTransaction } from "./shadow.js";
    import assert from "node:assert/strict";
    const root = process.env.SPINE_SHADOW_DIR;
    const result = captureOwnedToolResult({ dir: root + "/live", toolCallId: "b", text: "second" });
    assert.throws(() => saveShadowTransaction({ shadow: root, sessionKey: "live", cap: 10000,
      file: root + "/live/cut-123-12345678.txt", body: "other" }), { code: "ESHADOWBUSY" });
    const exported = exportSqliteToLegacyDir({ root, outDir: root + "/out" });
    console.log(JSON.stringify([result, exported.reason]));
  `;
  const [result, reason] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }));
  assert.equal(readFileSync(join(dir, "owner"), "utf8").trim(), String(process.pid));
  assert.equal(reason, "active-writer");
  assert.equal(result.retryable, true);
});

test("raw reads reuse only the statement on the current connection", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "session");
  const input = { dir, toolCallId: "first", includeText: true };
  assert.ok(captureOwnedToolResult({ ...input, text: "original" }).ok);
  const db = openSqliteStore(root);
  const prepare = t.mock.method(db, "prepare");
  assert.equal(readRawToolResult(input).text, "original");
  assert.equal(readRawToolResult({ ...input, toolCallId: "later" }).reason, "missing-file");
  assert.ok(captureOwnedToolResult({ ...input, toolCallId: "later", text: "new" }).ok);
  assert.equal(readRawToolResult({ ...input, toolCallId: "later" }).text, "new");
  assert.equal(prepare.mock.calls.filter(call => /SELECT tool_call_id, body/.test(call.arguments[0])).length, 1);
  closeAllSqliteStores();
  assert.equal(readRawToolResult(input).text, "original");
  assert.notEqual(openSqliteStore(root), db);
});

test("raw reads follow a redirected root alias without mixing connections", { skip: process.platform === "win32" }, (t) => {
  const { root } = runtime(t);
  const alias = join(root, "alias");
  const toolCallId = "same";
  for (const text of ["one", "two", "one"]) {
    const target = join(root, text);
    const dir = join(target, "session");
    if (!existsSync(target)) {
      mkdirSync(target, { mode: 0o700 });
      assert.ok(sqliteCaptureRaw({ dir, toolCallId, text }).ok);
      if (text === "two") rmdirSync(dir);
    }
    if (existsSync(alias)) unlinkSync(alias);
    symlinkSync(target, alias, "dir");
    assert.equal(readRawToolResult({ dir: join(alias, "session"), toolCallId, includeText: true }).text, text);
  }
});

test("a confirmed ready database clears an earlier open failure", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "recover");
  const path = join(root, "spine.sqlite");
  mkdirSync(path);
  assert.equal(isSqliteManagedDir(dir), false);
  rmdirSync(path);
  assert.equal(sqliteMigrationHold(root), false);
  assert.ok(isSqliteManagedDir(dir));
  assert.ok(captureOwnedToolResult({ dir, toolCallId: "a", text: "ok" }).ok);
});

test("a failed readiness read pauses capture until the existing store is verified", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "ready");
  const saved = captureOwnedToolResult({ dir, toolCallId: "old", text: "保留" });
  assert.ok(saved.ok);
  const db = openSqliteStore(root);
  const fault = t.mock.method(db, "prepare", () => { throw new Error("read failed"); });
  assert.equal(sqliteMigrationHold(root), true);
  assert.equal(isSqliteManagedDir(dir), false);
  fault.mock.restore();
  assert.equal(sqliteMigrationHold(root), false);
  assert.ok(isSqliteManagedDir(dir));
  assert.equal(sqliteReadRawByPath(saved.path, { includeText: true }).text, "保留");
});

test("no file cursor or pin fallback on database failure", (t) => {
  const h = runtime(t);
  const { engine } = h.engine();
  closeAllSqliteStores();
  const root = join(h.root, "blocked");
  process.env.SPINE_SHADOW_DIR = root;
  mkdirSync(join(root, "spine.sqlite"), { recursive: true });
  const dir = sessionDir(root, "blocked");
  mkdirSync(dir);
  // Exercise the storage boundary even if standDown already gated the engine.
  engine.standDown = () => false;
  engine.writeCaptureCursor("blocked", 1);
  assert.equal(existsSync(engine.captureCursorFile("blocked")), false);
  assert.equal(recordSessionRawPin(dir, rawName("a")), false);
});
