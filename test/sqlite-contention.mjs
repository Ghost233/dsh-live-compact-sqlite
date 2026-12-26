import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { BUSY_REASON, SQLITE_BUSY, sqliteRawName, contentSha256, isSqliteUnavailableDir, closeAllSqliteStores, markSqliteStoreReady, openSqliteStore, sqliteCaptureRaw,
  sqliteDbPath, sqliteDeleteRaw, sqliteReadCursor, sqliteReadPinSeq, sqliteReadRawByPath,
  sqliteRecordPin, sqliteStoreReady, sqliteWriteCursor, withSqliteTx } from "../sqlite-store.js";
import { migrateLegacyToSqlite, sqliteMigrationHold } from "../sqlite-migrate.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "spine-busy-"));
  const dir = join(root, "session");
  markSqliteStoreReady(root);
  const other = new DatabaseSync(sqliteDbPath(root));
  t.after(() => { other.close(); closeAllSqliteStores(); rmSync(root, { recursive: true }); });
  return { root, dir, other };
}

test("cold ready checks need no writer and busy writes preserve all state", t => {
  const { root, dir, other } = fixture(t);
  const data = { dir, toolCallId: "first", text: "original" };
  const raw = sqliteCaptureRaw(data);
  sqliteWriteCursor(root, "session", 1);
  const seq = sqliteReadPinSeq(dir);
  closeAllSqliteStores();
  other.exec("BEGIN IMMEDIATE");
  assert.equal(sqliteStoreReady(root), true);
  assert.equal(openSqliteStore(root).prepare("PRAGMA busy_timeout").get().timeout, 0);
  const next = { ...data, toolCallId: "next" };
  const failure = sqliteCaptureRaw(next);
  assert.equal(failure.ok, false);
  assert.equal(failure.retryable, true);
  assert.equal(failure.sqliteCode, SQLITE_BUSY);
  assert.throws(() => sqliteRecordPin(dir, basename(raw.path)), { errcode: SQLITE_BUSY });
  assert.throws(() => sqliteWriteCursor(root, "session", 2), { errcode: SQLITE_BUSY });
  assert.throws(() => sqliteDeleteRaw(raw.path), { errcode: SQLITE_BUSY });
  assert.equal(sqliteReadPinSeq(dir), seq);
  assert.equal(sqliteReadCursor(root, "session"), 1);
  assert.equal(sqliteReadRawByPath(raw.path, { includeText: true }).text, data.text);
  other.exec("ROLLBACK");
  assert.equal(sqliteCaptureRaw(next).ok, true);
  assert.equal(sqliteWriteCursor(root, "session", 2), true);
  assert.equal(sqliteDeleteRaw(raw.path), true);
  assert.equal(sqliteDeleteRaw(raw.path), false);
  closeAllSqliteStores();
  assert.equal(sqliteReadCursor(root, "session"), 2);
});

test("unchanged cursor produces no database change", t => {
  const { root, other } = fixture(t);
  sqliteWriteCursor(root, "key", 3);
  const version = () => other.prepare("PRAGMA data_version").get().data_version;
  const before = version();
  sqliteWriteCursor(root, "key", 3);
  assert.equal(version(), before);
});

test("failed rollback evicts the connection and does not publish the cursor", t => {
  const { root } = fixture(t);
  const db = openSqliteStore(root);
  const exec = db.exec.bind(db);
  t.mock.method(db, "exec", sql => {
    if (sql === "ROLLBACK" || sql === "COMMIT") throw new Error(sql);
    return exec(sql);
  });
  assert.throws(() => withSqliteTx(db, () => sqliteWriteCursor(root, "key", 4)), /COMMIT/);
  assert.equal(db.isOpen, false);
  assert.equal(isSqliteUnavailableDir(join(root, "session")), true);
  assert.equal(sqliteStoreReady(root), true);
  assert.equal(isSqliteUnavailableDir(join(root, "session")), false);
  assert.notEqual(openSqliteStore(root), db);
  assert.equal(sqliteReadCursor(root, "key"), null);
});

test("first initialization retries after writer release without a restart", t => {
  const { root, other } = fixture(t);
  closeAllSqliteStores();
  other.exec("DELETE FROM meta_kv WHERE key = 'ready'; BEGIN IMMEDIATE");
  assert.equal(sqliteMigrationHold(root), true);
  other.exec("ROLLBACK");
  assert.equal(sqliteMigrationHold(root), true);
  const later = Date.now() + 1100;
  t.mock.method(Date, "now", () => later);
  assert.equal(sqliteMigrationHold(root), false);
});

test("a separate writer does not stall the event loop or lose a pending capture", async t => {
  const { root, dir } = fixture(t);
  const child = spawn(process.execPath, ["-e", [
    'const { DatabaseSync } = require("node:sqlite");',
    'const db = new DatabaseSync(process.argv[1]);',
    'db.exec("BEGIN IMMEDIATE");',
    'process.send("locked");',
    'process.once("message", () => { db.exec("ROLLBACK"); db.close(); process.disconnect(); });',
  ].join("\n"), sqliteDbPath(root)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, "exit");
  const [message] = await Promise.race([once(child, "message"), exited]);
  assert.equal(message, "locked");
  const data = { dir, toolCallId: "pending", text: "original" };
  const start = performance.now();
  const tick = new Promise(resolve => setTimeout(() => resolve(performance.now() - start), 10));
  for (let i = 0; i < 3; i++) assert.equal(sqliteCaptureRaw(data).sqliteCode, SQLITE_BUSY);
  const elapsed = await tick;
  t.diagnostic(`10ms timer under contention: ${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed < 1000);
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(sqliteCaptureRaw(data).sqliteCode, SQLITE_BUSY);
  child.send("release");
  assert.equal((await exited)[0], 0);
  const saved = sqliteCaptureRaw(data);
  assert.equal(sqliteReadRawByPath(saved.path, { includeText: true }).text, data.text);
});

test("busy legacy migration can resume via the existing maintenance hook", async t => {
  const { root, other } = fixture(t);
  other.exec("DELETE FROM meta_kv WHERE key = 'ready'; BEGIN IMMEDIATE");
  const file = join(root, "spine-capture.json");
  writeFileSync(file, JSON.stringify({ sessions: { demo: 42 } }));
  assert.equal(sqliteMigrationHold(root), true);
  const failed = await migrateLegacyToSqlite(root);
  assert.equal(failed.reason, BUSY_REASON);
  assert.ok(existsSync(file));
  assert.equal(sqliteStoreReady(root), false);
  other.exec("ROLLBACK");
  const later = Date.now() + 1500;
  t.mock.method(Date, "now", () => later);
  const resumed = new Promise(resolve => {
    assert.equal(sqliteMigrationHold(root, { info: resolve }), true);
  });
  await resumed;
  assert.equal(sqliteMigrationHold(root), false);
  assert.equal(sqliteReadCursor(root, "demo"), 42);
});

test("ready database missing protection tables stays unavailable", t => {
  const { root, dir, other } = fixture(t);
  closeAllSqliteStores();
  other.exec("DROP TABLE pins");
  assert.throws(() => sqliteStoreReady(root), /missing pins/);
  assert.equal(isSqliteUnavailableDir(dir), true);
  assert.equal(other.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'pins'").get(), undefined);
});

test("busy direct migration and maintenance share backoff and warn once", async t => {
  const { root, other } = fixture(t);
  let now = Date.now(), warnings = 0;
  t.mock.method(Date, "now", () => now);
  const logger = { warn() { warnings++; } };
  other.exec("DELETE FROM meta_kv WHERE key = 'ready'; BEGIN IMMEDIATE");
  writeFileSync(join(root, "spine-capture.json"), JSON.stringify({ sessions: { demo: 42 } }));
  for (let i = 0; i < 3; i++) {
    assert.equal((await migrateLegacyToSqlite(root, { logger })).reason, BUSY_REASON);
    assert.equal(sqliteMigrationHold(root, logger), true);
    now += 1100;
  }
  assert.equal(warnings, 1);
  other.exec("ROLLBACK");
  now -= 500;
  assert.equal((await migrateLegacyToSqlite(root)).reason, BUSY_REASON);
  now += 500;
  assert.equal((await migrateLegacyToSqlite(root)).ok, true);
});

test("interrupted import rechecks stored body and metadata before cleanup", async t => {
  const { root, dir, other } = fixture(t);
  other.exec("DELETE FROM meta_kv WHERE key = 'ready'");
  mkdirSync(dir);
  for (let i = 0; i < 40; i++) {
    const id = `test-${i}`, file = join(dir, sqliteRawName(id));
    writeFileSync(file, "body");
    writeFileSync(file + ".meta.json", JSON.stringify({toolCallId:id, bytes:4, sha256:contentSha256("body")}));
  }
  other.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON raws WHEN (SELECT count(*) FROM raws) >= 32 BEGIN SELECT RAISE(ABORT, 'stop'); END`);
  assert.equal((await migrateLegacyToSqlite(root)).ok, false);
  assert.equal(other.prepare("SELECT count(*) AS n FROM raws").get().n, 32);
  other.exec("DROP TRIGGER interrupt");
  const { name, meta_json } = other.prepare("SELECT name, meta_json FROM raws LIMIT 1").get();
  for (const [body, meta] of [["oops",meta_json],["body","{}"]]) {
    other.prepare("UPDATE raws SET body=?, meta_json=? WHERE name=?").run(Buffer.from(body),meta,name);
    assert.equal((await migrateLegacyToSqlite(root)).reason, "verify-failed");
    assert.equal(sqliteStoreReady(root), false);
    assert.ok(existsSync(join(dir,name)));
  }
  other.prepare("UPDATE raws SET meta_json=? WHERE name=?").run(meta_json,name);
  assert.equal((await migrateLegacyToSqlite(root)).migrated,40);
  assert.equal(existsSync(join(dir,name)),false);
});

test("query-only errors do not update pins or persist cursors", t => {
  const { root, dir } = fixture(t);
  const db = openSqliteStore(root);
  const raw = sqliteCaptureRaw({ dir, toolCallId: "one", text: "abc" });
  const seq = sqliteReadPinSeq(dir);
  db.exec("PRAGMA query_only=ON");
  assert.throws(() => sqliteRecordPin(dir, basename(raw.path)), {errcode: 8});
  assert.throws(() => sqliteWriteCursor(root, "session", 12), {errcode: 8});
  assert.equal(sqliteReadPinSeq(dir), seq);
  assert.equal(sqliteReadCursor(root, "session"), null);
});

test("invalid database header holds compression and warns once", t => {
  const root = mkdtempSync(join(tmpdir(), "spine-invalid-"));
  t.after(() => { closeAllSqliteStores(); rmSync(root, {recursive:true}); });
  writeFileSync(sqliteDbPath(root), Buffer.alloc(4096, 42));
  const warnings = [];
  for (let i=0; i<3; i++) assert.equal(sqliteMigrationHold(root, {warn: msg => warnings.push(msg)}), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /primary=26 code=26/);
});

test("deferred constraint causes real commit failure and rolls back cursor", t => {
  const { root } = fixture(t);
  const db = openSqliteStore(root);
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED)");
  assert.throws(() => withSqliteTx(db, () => {
    sqliteWriteCursor(root, "session", 8);
    db.exec("INSERT INTO child VALUES (1)");
  }), /FOREIGN KEY/);
  assert.equal(db.isTransaction, false);
  assert.equal(sqliteReadCursor(root, "session"), null);
});

async function liveFixture(t) {
  const sessions = await import("@deepseek-ai/dsh-session");
  if (sessions.Session) {
    const {runtime, fixture} = await import("./helpers/runtime.mjs");
    const h = runtime(t);
    markSqliteStoreReady(h.root);
    const {ctx, engine} = h.engine();
    const f = h.use(fixture());
    return {ctx, engine, root:h.root, session:f.session, event:f.session.eventAt(f.longRound[1]), prunes:() => h.pruneCalls};
  }
  const {setup} = await import("./helpers/hybrid.mjs");
  const {ctx, engine, session, begin, round} = await setup(t);
  const root = process.env.SPINE_SHADOW_DIR;
  markSqliteStoreReady(root);
  const prune = t.mock.method(ctx.get("toolResultPruner"), "pruneSession");
  begin();
  return {ctx, engine, root, session, event:round("long"), prunes:() => prune.mock.callCount()};
}

test("live capture retries busy writes asynchronously before releasing the pending job", async t => {
  const {ctx, engine, session, event, root, prunes} = await liveFixture(t);
  const blocker = new DatabaseSync(sqliteDbPath(root));
  t.after(() => blocker.close());
  blocker.exec("BEGIN IMMEDIATE");
  ctx.emit("session/event", session, event);
  assert.equal(engine.pendingCaptures.size, 1);
  await new Promise(resolve => setImmediate(resolve));
  const key = engine.rawKey(session, "long");
  assert.equal(engine.rawSeen.get(key)?.sqliteCode, SQLITE_BUSY);
  assert.equal(prunes(), 0);
  blocker.exec("ROLLBACK");
  await Promise.all(engine.pendingCaptures);
  const record = engine.rawSeen.get(key);
  assert.equal(record?.ok, true);
  assert.equal(sqliteReadRawByPath(record.path, {includeText:true}).text, event.data.message.content[0].text);
  assert.equal(engine.pendingCaptureKeys.size, 0);
});

test("busy live capture stops on disposal without a cut, pin or unpublished original", async t => {
  const {ctx, engine, session, event, root, prunes} = await liveFixture(t);
  const blocker = new DatabaseSync(sqliteDbPath(root));
  t.after(() => blocker.close());
  blocker.exec("BEGIN IMMEDIATE");
  ctx.emit("session/event", session, event);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.rawSeen.get(engine.rawKey(session, "long"))?.retryable, true);
  engine.disposed = true;
  blocker.exec("ROLLBACK");
  await Promise.all(engine.pendingCaptures);
  assert.equal(engine.pendingCaptureKeys.size, 0);
  assert.equal(blocker.prepare("SELECT count(*) AS n FROM raws").get().n, 0);
  assert.equal(blocker.prepare("SELECT count(*) AS n FROM pins").get().n, 0);
  assert.equal(prunes(), 0);
});

test("first capture waits for a foreign rotation guard and does not publish early", async t => {
  const {ctx, engine, session, event, root} = await liveFixture(t);
  const child = spawn(process.execPath, ["--input-type=module", "-e", [
    'import { withShadowRoot } from "./shadow.js";',
    'import { readSync } from "node:fs";',
    'withShadowRoot(process.env.SPINE_SHADOW_DIR, () => {',
    '  process.stdout.write("locked"); readSync(0, Buffer.alloc(1));',
    '});',
  ].join("\n")], {stdio:["pipe","pipe","inherit"]});
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, "exit");
  const [locked] = await Promise.race([once(child.stdout,"data"), exited]);
  assert.equal(String(locked),"locked");
  ctx.emit("session/event", session, event);
  await new Promise(resolve => setImmediate(resolve));
  const key = engine.rawKey(session,"long");
  assert.equal(engine.rawSeen.get(key)?.coordinationBusy,true);
  assert.equal(openSqliteStore(root).prepare("SELECT count(*) n FROM raws").get().n,0);
  child.stdin.end("1");
  assert.equal((await exited)[0],0);
  await Promise.all(engine.pendingCaptures);
  assert.equal(engine.rawSeen.get(key)?.ok,true);
});
