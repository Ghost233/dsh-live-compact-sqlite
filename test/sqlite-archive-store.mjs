import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  activateArchives,
  archiveDelete,
  archiveDeleteMany,
  archiveEntries,
  archiveList,
  archiveName,
  archivePut,
  archiveRead,
  archiveReady,
  archiveStat,
  archiveUsage,
  decisionAppend,
} from "../sqlite-archive.js";
import {
  closeAllSqliteStores,
  contentSha256,
  markSqliteStoreReady,
  openSqliteStore,
  sqliteCaptureRaw,
  sqliteDbPath,
  sqliteDeleteRaw,
  sqliteRawName,
  sqliteStoreReady,
  canonicalSessionDir,
  sqliteCanonicalDir,
} from "../sqlite-store.js";

const DECISIONS = "spine-decisions.jsonl";
const INGRESS = "ingress-" + "a".repeat(64);
const FOLD = "fold-123e4567-e89b-12d3-a456-426614174000";

function tempRoot(t, { ready = true } = {}) {
  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "1";
  const root = mkdtempSync(join(tmpdir(), "spine-archive-"));
  if (ready) markSqliteStoreReady(root);
  t.after(() => {
    closeAllSqliteStores();
    if (prev === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prev;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function makeLegacyV1(root, { rawBytes = 0 } = {}) {
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(sqliteDbPath(root));
  db.exec(`
    CREATE TABLE meta_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE raws (
      dir TEXT NOT NULL, name TEXT NOT NULL, tool_call_id TEXT NOT NULL,
      body BLOB NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
      meta_json TEXT NOT NULL, mtime_ms INTEGER NOT NULL, pin_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (dir, name)
    );
    CREATE TABLE pin_state (dir TEXT PRIMARY KEY, seq INTEGER NOT NULL, floor_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE pins (dir TEXT NOT NULL, name TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (dir, name));
    CREATE TABLE cursors (key TEXT PRIMARY KEY, cursor INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
    CREATE INDEX idx_raws_tool ON raws(dir, tool_call_id);
    CREATE INDEX idx_raws_mtime ON raws(mtime_ms);
    CREATE INDEX idx_raws_usage ON raws(dir, bytes);
    INSERT INTO meta_kv(key, value) VALUES ('schema_version', '1');
    INSERT INTO meta_kv(key, value) VALUES ('ready', '1');
  `);
  if (rawBytes > 0) {
    const body = Buffer.alloc(rawBytes, 0x61);
    db.prepare("INSERT INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(join(root, "old"), sqliteRawName("old"), "old", body, contentSha256(body), body.length, JSON.stringify({ toolCallId: "old", bytes: body.length, sha256: contentSha256(body) }), 1600000000000);
  }
  db.close();
}

function archiveObjects(root) {
  const db = new DatabaseSync(sqliteDbPath(root), { readOnly: true });
  try {
    return db.prepare("SELECT type, name FROM sqlite_schema WHERE type IN ('table', 'trigger') ORDER BY type, name").all();
  } finally { db.close(); }
}

function spawnLocked(dbPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", [
      'const { DatabaseSync } = require("node:sqlite");',
      'const db = new DatabaseSync(process.argv[1]);',
      'db.exec("BEGIN IMMEDIATE");',
      'process.send("locked");',
      'process.once("message", () => { db.exec("ROLLBACK"); db.close(); process.disconnect(); });',
    ].join("\n"), dbPath], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const timer = setTimeout(() => reject(new Error("lock child did not start")), 10000);
    child.once("message", (message) => { clearTimeout(timer); resolve(child); });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error("lock child exited early: " + code)));
  });
}

test("archiveName recognizes only the archive whitelist and excludes raw/pending sidecars", () => {
  for (const name of [
    "cut-1-deadbeef.txt", "official-22-00000000.txt", "shadow-333-abcdef01.txt",
    INGRESS + ".raw", INGRESS + ".json", FOLD + ".txt", FOLD + ".json",
    "12-deadbeef-cafebabe.txt", "9-deadbeefcafebabe.txt", "10-deadbeef.txt", DECISIONS,
  ]) assert.equal(archiveName(name), true, name);
  for (const name of [
    "raw-0123456789abcdef.txt", "raw-0123456789abcdef.txt.meta.json",
    "cut-1-deadbeef.txt.pending", ".cut-1-deadbeef.txt.pending-123.tmp",
    "official-22-00000000.txt.pending", "owner", "spine-stats.json", "notes.txt",
    "ingress-" + "a".repeat(63) + ".raw", DECISIONS + ".pending", "sess/cut-1-deadbeef.txt",
    null, 7, "",
  ]) assert.equal(archiveName(name), false, String(name));
});

test("read-only interfaces never create a database and archiveReady is independent of raw ready", (t) => {
  const root = tempRoot(t, { ready: false });
  const dbPath = sqliteDbPath(root);
  const session = join(root, "sess");
  const file = join(session, "cut-1-deadbeef.txt");
  assert.equal(archiveReady(root), false);
  assert.equal(archiveRead(file), null);
  assert.equal(archiveStat(file), null);
  assert.deepEqual(archiveList(root), []);
  assert.deepEqual(archiveList(session), []);
  assert.deepEqual(archiveEntries(root), []);
  assert.equal(archiveUsage(root), 0);
  assert.equal(archiveDelete(file), false);
  assert.equal(existsSync(dbPath), false, "reads must not create the database");
  assert.throws(() => archivePut(file, "x"), (error) => error.code === "ENOENT" && /root database/.test(error.message));
  assert.equal(existsSync(dbPath), false, "a rejected archivePut must not create the database");

  markSqliteStoreReady(root);
  assert.equal(sqliteStoreReady(root), true);
  assert.equal(archiveReady(root), false, "raw ready alone must not enable archive takeover");
  assert.equal(archiveRead(join(root, DECISIONS)), null);
  assert.deepEqual(archiveList(root), []);
  assert.equal(archiveUsage(root), 0);
});

test("legacy v1 roots stay untouched by reads/archiveReady until explicit archive write or activation", (t) => {
  const root = tempRoot(t, { ready: false });
  makeLegacyV1(root, { rawBytes: 13 });
  const session = join(root, "old");
  mkdirSync(session, { recursive: true });
  const before = archiveObjects(root);
  assert.equal(before.some((o) => /archives|decisions|usage_ledger|usage_/.test(o.name)), false);
  assert.equal(sqliteStoreReady(root), true);
  assert.equal(archiveReady(root), false);
  assert.equal(archiveRead(join(session, "cut-1-deadbeef.txt")), null);
  assert.equal(archiveRead(join(root, DECISIONS)), null);
  assert.equal(archiveStat(join(root, DECISIONS)), null);
  assert.deepEqual(archiveList(root), []);
  assert.deepEqual(archiveList(session), []);
  assert.deepEqual(archiveEntries(root), []);
  assert.equal(archiveUsage(root), 13, "without archive tables usage is still the logical raw sum");
  assert.deepEqual(archiveObjects(root), before, "read-only APIs must not add archive schema objects to v1");

  const file = join(session, "cut-7-abcdef01.txt");
  assert.equal(archivePut(file, "body"), true);
  assert.equal(archiveReady(root), false);
  const version = (() => {
    const db = new DatabaseSync(sqliteDbPath(root), { readOnly: true });
    try { return db.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get().value; }
    finally { db.close(); }
  })();
  assert.equal(version, "1", "archive schema materialization alone does not activate v2");
  assert.equal(archiveUsage(root), 13 + 4);
  assert.equal(activateArchives(root), true);
  assert.equal(archiveReady(root), true);
  const db = new DatabaseSync(sqliteDbPath(root), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get().value, "2");
    assert.equal(db.prepare("SELECT value FROM meta_kv WHERE key = 'archives_ready'").get().value, "1");
  } finally { db.close(); }
});

test("archives support root-level historical backups, child directories, CRUD and strict overwrite semantics", (t) => {
  const root = tempRoot(t);
  const session = join(root, "sess-a");
  mkdirSync(session, { recursive: true });
  const file = join(session, "cut-12-deadbeef.txt");
  assert.equal(archivePut(file, "hello", { mtimeMs: 1700000000123 }), true);
  assert.deepEqual(archiveRead(file), Buffer.from("hello"));
  let stat = archiveStat(file);
  assert.equal(stat.size, 5);
  assert.equal(stat.mtimeMs, 1700000000123);
  assert.equal(stat.isFile(), true);
  assert.throws(() => archivePut(file, "hello", { mtimeMs: 1700000000124 }), (error) => error.code === "EEXIST");
  assert.deepEqual(archiveRead(file), Buffer.from("hello"));
  assert.equal(archiveStat(file).mtimeMs, 1700000000123);
  assert.equal(archivePut(file, "longer-body", { exclusive: false, mtimeMs: 1700000000999 }), true);
  assert.deepEqual(archiveRead(file), Buffer.from("longer-body"));
  assert.equal(archiveStat(file).mtimeMs, 1700000000999);
  assert.equal(archiveStat(file).size, 11);
  assert.deepEqual(archiveList(session), [{ name: "cut-12-deadbeef.txt", size: 11, mtimeMs: 1700000000999 }]);
  assert.deepEqual(archiveList(root), [], "root list has no root archives or decisions yet");

  const rootLegacy = join(root, "cut-900-11111111.txt");
  const numericA = join(root, "42-aaaaaaaa-bbbbbbbb.txt");
  const numericB = join(root, "77-deadbeefcafebabe.txt");
  const pairRaw = join(session, INGRESS + ".raw");
  const pairJson = join(session, INGRESS + ".json");
  archivePut(rootLegacy, "old-root", { mtimeMs: 100 });
  archivePut(numericA, "numeric-a", { mtimeMs: 200 });
  archivePut(numericB, "numeric-b", { mtimeMs: 300 });
  archivePut(pairRaw, "raw-body", { mtimeMs: 400 });
  archivePut(pairJson, "{\"v\":1}", { mtimeMs: 401 });
  assert.deepEqual(archiveRead(rootLegacy), Buffer.from("old-root"));
  assert.deepEqual(archiveList(root), [
    { name: "42-aaaaaaaa-bbbbbbbb.txt", size: 9, mtimeMs: 200 },
    { name: "77-deadbeefcafebabe.txt", size: 9, mtimeMs: 300 },
    { name: "cut-900-11111111.txt", size: 8, mtimeMs: 100 },
  ]);
  assert.deepEqual(archiveList(session).map((e) => e.name), ["cut-12-deadbeef.txt", INGRESS + ".json", INGRESS + ".raw"].sort());
  assert.equal(archiveUsage(root), 11 + 8 + 9 + 9 + 8 + 7);
  const all = archiveEntries(root);
  assert.deepEqual(all.map((e) => e.path), [session + "/" + INGRESS + ".json", session + "/" + INGRESS + ".raw", session + "/cut-12-deadbeef.txt", numericA, numericB, rootLegacy].sort());
  for (const entry of all) {
    assert.equal(entry.path, join(entry.path));
    assert.equal(archiveStat(entry.path).size, entry.size);
    assert.equal(archiveStat(entry.path).mtimeMs, entry.mtimeMs);
  }

  assert.equal(archiveDelete(file), true);
  assert.equal(archiveDelete(file), false);
  assert.equal(archiveRead(file), null);
  assert.equal(archiveStat(file), null);

  // Unrecognized names (including parked pending sidecars) are never taken over or deleted.
  const pending = join(session, "cut-12-deadbeef.txt.pending");
  writeFileSync(pending, "live-marker");
  for (const bad of [pending, join(session, "owner"), join(session, "raw-0123456789abcdef.txt"), join(session, "spine-stats.json")]) {
    assert.throws(() => archivePut(bad, "no"), (error) => error.code === "EINVAL", bad);
    assert.equal(archiveRead(bad), null);
    assert.equal(archiveStat(bad), null);
    assert.equal(archiveDelete(bad), false);
  }
  assert.equal(readFileSync(pending, "utf8"), "live-marker");
  assert.equal(archiveList(session).some((e) => /pending|owner|raw-/.test(e.name)), false);
});

test("decisionAppend appends per-line rows and archivePut seeds preserve original mtime", (t) => {
  const root = tempRoot(t);
  const decisionPath = join(root, DECISIONS);
  assert.equal(decisionAppend(root, '{"v":1,"n":1}\n'), true);
  assert.equal(decisionAppend(root, '{"n":2}\n{"n":"中"}\n{"last":3}'), true);
  const expected = '{"v":1,"n":1}\n{"n":2}\n{"n":"中"}\n{"last":3}';
  assert.deepEqual(archiveRead(decisionPath), Buffer.from(expected, "utf8"));
  assert.equal(archiveStat(decisionPath).size, Buffer.byteLength(expected));
  assert.equal(archiveStat(decisionPath).isFile(), true);
  assert.ok(archiveStat(decisionPath).mtimeMs > 1600000000000);
  assert.equal(archiveUsage(root), Buffer.byteLength(expected));
  assert.deepEqual(archiveEntries(root).map((e) => [e.path, e.name, e.size]), [[decisionPath, DECISIONS, Buffer.byteLength(expected)]]);
  assert.deepEqual(archiveList(root), [{ name: DECISIONS, size: Buffer.byteLength(expected), mtimeMs: archiveStat(decisionPath).mtimeMs }]);
  assert.equal(archiveDelete(decisionPath), true);
  assert.equal(archiveRead(decisionPath), null);
  assert.equal(archiveDelete(decisionPath), false);
  assert.equal(archiveUsage(root), 0);
  assert.equal(decisionAppend(root, '{"afterDelete":true}\n'), true);
  assert.deepEqual(archiveRead(decisionPath), Buffer.from('{"afterDelete":true}\n'));

  const seeded = tempRoot(t);
  const seededPath = join(seeded, DECISIONS);
  assert.equal(archivePut(seededPath, '{"old":1}\n{"old":2}\n', { mtimeMs: 1600000000000 }), true);
  assert.deepEqual(archiveRead(seededPath), Buffer.from('{"old":1}\n{"old":2}\n'));
  assert.equal(archiveStat(seededPath).mtimeMs, 1600000000000);
  assert.equal(archiveList(seeded).find((e) => e.name === DECISIONS).mtimeMs, 1600000000000);
  assert.equal(archiveEntries(seeded).find((e) => e.name === DECISIONS).mtimeMs, 1600000000000);
  assert.throws(() => archivePut(seededPath, "replace?", { exclusive: true }), (error) => error.code === "EEXIST");
  assert.deepEqual(archiveRead(seededPath), Buffer.from('{"old":1}\n{"old":2}\n'));
  const now = Date.now();
  assert.equal(decisionAppend(seeded, '{"new":3}\n'), true);
  assert.deepEqual(archiveRead(seededPath), Buffer.from('{"old":1}\n{"old":2}\n{"new":3}\n'));
  assert.ok(archiveStat(seededPath).mtimeMs >= now);
  assert.equal(archiveUsage(seeded), Buffer.byteLength('{"old":1}\n{"old":2}\n{"new":3}\n'));
  assert.equal(archivePut(seededPath, "only\n", { exclusive: false, mtimeMs: 1500000000000 }), true);
  assert.deepEqual(archiveRead(seededPath), Buffer.from("only\n"));
  assert.equal(archiveStat(seededPath).mtimeMs, 1500000000000);
  assert.equal(decisionAppend(seeded, "next"), true);
  assert.deepEqual(archiveRead(seededPath), Buffer.from("only\nnext"));
});

test("archiveDeleteMany deletes a verified pair in one transaction and rolls back on any missing row", (t) => {
  const root = tempRoot(t);
  const session = join(root, "sess");
  mkdirSync(session, { recursive: true });
  const raw = join(session, INGRESS + ".raw");
  const json = join(session, INGRESS + ".json");
  const other = join(session, "cut-1-deadbeef.txt");
  archivePut(raw, "12345");
  archivePut(json, '{"x":1}');
  archivePut(other, "keep");
  const before = archiveUsage(root);
  assert.equal(before, 5 + 7 + 4);
  assert.throws(() => archiveDeleteMany([raw, join(session, "official-1-00000000.txt")]), (error) => error.code === "ENOENT");
  assert.equal(archiveRead(raw).toString(), "12345", "earlier delete in the failed transaction is rolled back");
  assert.equal(archiveUsage(root), before);
  assert.throws(() => archiveDeleteMany([raw, raw]), (error) => error.code === "ENOENT");
  assert.equal(archiveRead(raw).toString(), "12345");
  assert.equal(archiveDeleteMany([raw, json]), 2);
  assert.equal(archiveRead(raw), null);
  assert.equal(archiveRead(json), null);
  assert.equal(archiveUsage(root), 4);
  assert.equal(archiveRead(other).toString(), "keep");

  const secondRoot = tempRoot(t);
  const secondSession = join(secondRoot, "sess");
  mkdirSync(secondSession, { recursive: true });
  archivePut(join(secondSession, "cut-2-cafebabe.txt"), "other-root");
  assert.throws(() => archiveDeleteMany([other, join(secondSession, "cut-2-cafebabe.txt")]), (error) => error.code === "EINVAL");
  assert.equal(archiveRead(other).toString(), "keep");
});

test("raw triggers maintain the incremental logical byte ledger and raw ready behavior is unchanged", (t) => {
  const root = tempRoot(t);
  const session = join(root, "sess-raw");
  mkdirSync(session, { recursive: true });
  assert.equal(archiveUsage(root), 0);
  const captured = sqliteCaptureRaw({ dir: session, toolCallId: "call-1", text: "raw-data", turn: 1, name: "shell", pathLabel: "out" });
  assert.equal(captured.ok, true);
  assert.equal(captured.bytes, 8);
  assert.equal(archiveUsage(root), 8);
  assert.equal(archiveReady(root), false, "raw capture/ready must not imply archive takeover");
  assert.equal(sqliteStoreReady(root), true);

  const db = openSqliteStore(root);
  const rawDir = canonicalSessionDir(session);
  const rawName = sqliteRawName("call-1");
  db.prepare("UPDATE raws SET bytes = bytes + 3 WHERE dir = ? AND name = ?").run(rawDir, rawName);
  assert.equal(archiveUsage(root), 11);
  db.prepare("UPDATE raws SET bytes = bytes - 3 WHERE dir = ? AND name = ?").run(rawDir, rawName);
  assert.equal(archiveUsage(root), 8);
  const replacement = Buffer.from("replacement");
  db.prepare(`INSERT OR REPLACE INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms, pin_seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`)
    .run(rawDir, rawName, "call-1", replacement, contentSha256(replacement), replacement.length,
      JSON.stringify({ toolCallId: "call-1", bytes: replacement.length, sha256: contentSha256(replacement) }), Date.now());
  assert.equal(archiveUsage(root), 11, "REPLACE triggers must not double-count the old row");
  assert.equal(sqliteDeleteRaw(join(session, sqliteRawName("call-1"))), true);
  assert.equal(archiveUsage(root), 0);
  assert.equal(sqliteDeleteRaw(join(session, sqliteRawName("call-1"))), false);
});

test("maxUsage is checked inside archivePut/decisionAppend transactions and rolls back all writes", (t) => {
  const root = tempRoot(t);
  const session = join(root, "sess");
  mkdirSync(session, { recursive: true });
  const p1 = join(session, "cut-1-deadbeef.txt");
  const p2 = join(session, "official-2-00000000.txt");
  const p3 = join(session, "shadow-3-abcdef01.txt");
  assert.equal(archivePut(p1, "12345"), true);
  assert.equal(archiveUsage(root), 5);
  assert.equal(archivePut(p2, "abc", { maxUsage: 8 }), true);
  assert.equal(archiveUsage(root), 8);
  assert.throws(() => archivePut(p3, "z", { maxUsage: 8 }), (error) =>
    error.code === "ENOSPC" && error.reason === "usage-limit" && error.used === 9 && error.maxUsage === 8);
  assert.equal(archiveRead(p3), null);
  assert.equal(archiveStat(p3), null);
  assert.equal(archiveUsage(root), 8);

  assert.throws(() => archivePut(p1, "LONGER", { exclusive: false, maxUsage: 8 }), (error) => error.code === "ENOSPC");
  assert.equal(archiveRead(p1).toString(), "12345", "failed overwrite keeps the original body");
  assert.equal(archiveUsage(root), 8);
  assert.equal(archivePut(p1, "x", { exclusive: false, maxUsage: 8 }), true);
  assert.equal(archiveRead(p1).toString(), "x");
  assert.equal(archiveUsage(root), 4);
  for (const bad of [-1, 1.5, NaN, Infinity, "8"]) {
    assert.throws(() => archivePut(p3, "z", { maxUsage: bad }), (error) => error.code === "EINVAL", String(bad));
  }
  assert.equal(archiveRead(p3), null);

  const decisionsRoot = tempRoot(t);
  assert.equal(decisionAppend(decisionsRoot, "a\n"), true);
  assert.equal(archiveUsage(decisionsRoot), 2);
  assert.throws(() => decisionAppend(decisionsRoot, "bb\ncc\n", { maxUsage: 2 + 4 }), (error) =>
    error.code === "ENOSPC" && error.used === 8 && error.maxUsage === 6);
  assert.equal(archiveRead(join(decisionsRoot, DECISIONS)).toString(), "a\n", "multi-line append rolls back every line");
  assert.equal(archiveUsage(decisionsRoot), 2);
  assert.equal(decisionAppend(decisionsRoot, "bb\n", { maxUsage: 5 }), true);
  assert.equal(archiveRead(join(decisionsRoot, DECISIONS)).toString(), "a\nbb\n");
  assert.equal(archiveUsage(decisionsRoot), 5);
  assert.throws(() => decisionAppend(decisionsRoot, "z", { maxUsage: 4 }), (error) => error.code === "ENOSPC");
  assert.equal(archiveRead(join(decisionsRoot, DECISIONS)).toString(), "a\nbb\n");

  const crowded = tempRoot(t);
  const crowdedSession = join(crowded, "crowded");
  mkdirSync(crowdedSession, { recursive: true });
  assert.equal(sqliteCaptureRaw({ dir: crowdedSession, toolCallId: "raw", text: "12345" }).ok, true);
  assert.equal(archiveUsage(crowded), 5);
  const crowdedFile = join(crowdedSession, "cut-9-11111111.txt");
  assert.throws(() => archivePut(crowdedFile, "12345", { maxUsage: 9 }), (error) =>
    error.code === "ENOSPC" && error.used === 10 && error.maxUsage === 9);
  assert.equal(archiveRead(crowdedFile), null);
  assert.equal(archiveUsage(crowded), 5);
  assert.equal(archivePut(crowdedFile, "1234", { maxUsage: 9 }), true);
  assert.equal(archiveUsage(crowded), 9);
});

test("rollback on a database abort rolls back earlier lines of the same append", (t) => {
  const root = tempRoot(t);
  const db = openSqliteStore(root);
  db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON decisions WHEN NEW.seq >= 2 BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  assert.throws(() => decisionAppend(root, "first\nsecond\n"), /boom/);
  assert.equal(archiveRead(join(root, DECISIONS)), null);
  assert.equal(archiveUsage(root), 0);
  db.exec("DROP TRIGGER fail_second");
  assert.equal(decisionAppend(root, "first\nsecond\n"), true);
  assert.equal(archiveRead(join(root, DECISIONS)).toString(), "first\nsecond\n");
  assert.equal(archiveUsage(root), 13);
});

test("activation verifies stored bytes, hashes, sequences and ledger, then locks out the old plugin", (t) => {
  const root = tempRoot(t);
  const session = join(root, "sess");
  mkdirSync(session, { recursive: true });
  const archivePath = join(session, "cut-1-deadbeef.txt");
  archivePut(archivePath, "archived-body", { mtimeMs: 1700000000000 });
  decisionAppend(root, '{"decision":1}\n');
  assert.equal(sqliteCaptureRaw({ dir: session, toolCallId: "raw-1", text: "raw-body" }).ok, true);
  assert.equal(archiveUsage(root), 13 + 15 + 8);
  assert.equal(archiveReady(root), false);
  assert.equal(activateArchives(root), true);
  assert.equal(archiveReady(root), true);
  assert.equal(activateArchives(root), true, "activation is idempotent");
  assert.equal(archiveReady(root), true);
  assert.equal(sqliteStoreReady(root), true, "activation must not disturb the existing raw ready state");

  const db = new DatabaseSync(sqliteDbPath(root), { readOnly: true });
  let version;
  try {
    version = db.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get().value;
    assert.equal(version, "2");
  } finally { db.close(); }
  // Simulate the released 10.3.1 initializeStore check: it only accepts "1".
  const old = new DatabaseSync(sqliteDbPath(root));
  try {
    assert.throws(() => {
      const found = old.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get()?.value;
      if (found !== "1") throw new Error("unsupported sqlite schema version: " + found);
    }, /unsupported sqlite schema version: 2/);
  } finally { old.close(); }
  // Existing raw capture still works after activation.
  assert.equal(sqliteCaptureRaw({ dir: session, toolCallId: "raw-2", text: "after" }).ok, true);
  assert.equal(archiveUsage(root), 13 + 15 + 8 + 5);
});

test("activation rejects tampered archive, decision sequence, or ledger without switching schema", (t) => {
  const root = tempRoot(t);
  const session = join(root, "sess");
  mkdirSync(session, { recursive: true });
  const archivePath = join(session, "cut-1-deadbeef.txt");
  archivePut(archivePath, "body");
  decisionAppend(root, "a\n");
  const db = openSqliteStore(root);
  const dbDir = canonicalSessionDir(session);
  const dbRoot = sqliteCanonicalDir(root);
  db.prepare("UPDATE archives SET body = ? WHERE dir = ? AND name = ?").run(Buffer.from("EVIL"), dbDir, "cut-1-deadbeef.txt");
  assert.throws(() => archiveRead(archivePath), (error) => error.code === "EINTEGRITY");
  assert.throws(() => activateArchives(root), (error) => error.code === "EINTEGRITY");
  assert.equal(archiveReady(root), false);
  const meta = new DatabaseSync(sqliteDbPath(root), { readOnly: true });
  try { assert.equal(meta.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get().value, "1"); }
  finally { meta.close(); }

  db.prepare("UPDATE archives SET body = ?, bytes = 4, sha256 = ? WHERE dir = ? AND name = ?")
    .run(Buffer.from("body"), contentSha256(Buffer.from("body")), dbDir, "cut-1-deadbeef.txt");
  db.prepare("UPDATE decisions SET seq = 5 WHERE root = ?").run(dbRoot);
  assert.throws(() => archiveRead(join(root, DECISIONS)), (error) => error.code === "EINTEGRITY");
  assert.throws(() => activateArchives(root), (error) => error.code === "EINTEGRITY");
  db.prepare("UPDATE decisions SET seq = 1 WHERE root = ?").run(dbRoot);
  db.prepare("UPDATE decisions SET bytes = bytes + 1 WHERE root = ?").run(dbRoot);
  assert.throws(() => activateArchives(root), (error) => error.code === "EINTEGRITY");
  db.prepare("UPDATE decisions SET bytes = bytes - 1 WHERE root = ?").run(dbRoot);
  db.prepare("UPDATE usage_ledger SET archive_bytes = archive_bytes + 1 WHERE id = 1").run();
  assert.throws(() => activateArchives(root), (error) => error.code === "EINTEGRITY");
  assert.equal(archiveReady(root), false);
  db.prepare("UPDATE usage_ledger SET archive_bytes = archive_bytes - 1 WHERE id = 1").run();
  assert.equal(activateArchives(root), true);
  assert.equal(archiveReady(root), true);
  db.prepare("UPDATE archives SET body = ? WHERE dir = ? AND name = ?").run(Buffer.from("EVIL"), dbDir, "cut-1-deadbeef.txt");
  assert.throws(() => activateArchives(root), (error) => error.code === "EINTEGRITY", "activated database is reverified");
});

test("archiveReady propagates inconsistent metadata and disabled SQLite returns empty/false", (t) => {
  const root = tempRoot(t);
  activateArchives(root);
  assert.equal(archiveReady(root), true);
  const db = openSqliteStore(root);
  db.prepare("DELETE FROM meta_kv WHERE key = 'archives_ready'").run();
  assert.throws(() => archiveReady(root), (error) => error.code === "EINTEGRITY");
  db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES ('archives_ready', '1')").run();
  db.prepare("UPDATE meta_kv SET value = '1' WHERE key = 'schema_version'").run();
  assert.throws(() => archiveReady(root), (error) => error.code === "EINTEGRITY");
  db.prepare("UPDATE meta_kv SET value = '3' WHERE key = 'schema_version'").run();
  assert.throws(() => archiveReady(root), /unsupported sqlite schema version: 3/);

  const disabledRoot = tempRoot(t, { ready: false });
  const disabledSession = join(disabledRoot, "sess");
  mkdirSync(disabledSession, { recursive: true });
  const disabledFile = join(disabledSession, "cut-1-deadbeef.txt");
  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "0";
  try {
    assert.equal(archiveReady(disabledRoot), false);
    assert.equal(archiveRead(disabledFile), null);
    assert.equal(archiveStat(disabledFile), null);
    assert.deepEqual(archiveList(disabledRoot), []);
    assert.deepEqual(archiveList(disabledSession), []);
    assert.deepEqual(archiveEntries(disabledRoot), []);
    assert.equal(archiveUsage(disabledRoot), 0);
    assert.equal(archiveDelete(disabledFile), false);
    assert.throws(() => archivePut(disabledFile, "x"), (error) => error.code === "ESQLITEDISABLED");
    assert.throws(() => decisionAppend(disabledRoot, "x\n"), (error) => error.code === "ESQLITEDISABLED");
    assert.equal(activateArchives(disabledRoot), false);
    assert.equal(existsSync(sqliteDbPath(disabledRoot)), false);
  } finally {
    process.env.SPINE_SQLITE = prev;
  }
});

test("archiveReady is read-only under a concurrent write lock and archive writes propagate SQLITE_BUSY", async (t) => {
  const root = tempRoot(t);
  activateArchives(root);
  const session = join(root, "sess-busy");
  mkdirSync(session, { recursive: true });
  closeAllSqliteStores();
  const child = await spawnLocked(sqliteDbPath(root));
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, "exit");
  try {
    assert.equal(archiveReady(root), true, "metadata-only archiveReady must not take a write lock");
    assert.equal(archiveRead(join(root, DECISIONS)), null, "reads still work under the writer lock");
    assert.throws(() => archivePut(join(session, "cut-1-deadbeef.txt"), "x"), (error) =>
      error.errcode === 5 || (error.errcode & 255) === 5 || error.code === "SQLITE_BUSY");
    assert.equal(archiveRead(join(session, "cut-1-deadbeef.txt")), null);
  } finally {
    child.send("release");
    await exited;
  }
  assert.equal(archivePut(join(session, "cut-1-deadbeef.txt"), "ok"), true);
});

test("concurrent decisionAppend processes serialize without losing lines or corrupting the ledger", async (t) => {
  const root = tempRoot(t);
  const moduleUrl = pathToFileURL(join(process.cwd(), "sqlite-archive.js")).href;
  const workers = 3;
  const perWorker = 12;
  const childScript = [
    'const { decisionAppend } = await import(' + JSON.stringify(moduleUrl) + ');',
    'const root = process.argv[1];',
    'const worker = Number(process.argv[2]);',
    'const count = Number(process.argv[3]);',
    'const sleep = new Int32Array(new SharedArrayBuffer(4));',
    'for (let i = 0; i < count; i++) {',
    '  const body = JSON.stringify({ worker, i }) + "\\n";',
    '  for (let attempt = 0; ; attempt++) {',
    '    try { decisionAppend(root, body); break; }',
    '    catch (error) {',
    '      const code = error?.errcode & 255;',
    '      if (code === 5 && attempt < 5000) { Atomics.wait(sleep, 0, 0, 2); continue; }',
    '      throw error;',
    '    }',
    '  }',
    '}',
  ].join("\n");
  const exits = [];
  for (let worker = 0; worker < workers; worker++) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript, root, String(worker), String(perWorker)], { cwd: process.cwd(), stdio: ["ignore", "ignore", "inherit"] });
    exits.push(new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    }));
  }
  for (const result of await Promise.all(exits)) {
    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
  }
  const raw = archiveRead(join(root, DECISIONS)).toString("utf8");
  const lines = raw.split("\n").filter(Boolean);
  assert.equal(lines.length, workers * perWorker);
  const seen = new Set(lines.map((line) => {
    const parsed = JSON.parse(line);
    return parsed.worker + ":" + parsed.i;
  }));
  assert.equal(seen.size, workers * perWorker);
  assert.equal(archiveUsage(root), Buffer.byteLength(raw));
  assert.equal(archiveEntries(root).length, 1);
  assert.equal(archiveEntries(root)[0].size, Buffer.byteLength(raw));
  assert.equal(archiveReady(root), false, "concurrent decision rows alone do not activate archives");
});
