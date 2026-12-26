import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindCompactStorage, closeAllSqliteStores, openSqliteStore, sqliteCaptureRaw,
  sqliteRawExists, sqliteReadPinSeq, sqliteReadPins, sqliteRawBytes,
} from "../sqlite-store.js";
import {
  archiveDelete, archiveDeleteMany, archivePut, archiveRead, archiveStat, archiveUsage, decisionAppend,
} from "../sqlite-archive.js";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-storage-perf-")));
  const session = join(root, "session-a");
  mkdirSync(session, { recursive: true });
  openSqliteStore(root);
  return { root, session };
}

test("compactStorage bridge covers only fixed small statements and falls back immediately", () => {
  const { root, session } = fixture();
  const calls = [];
  const statements = new WeakMap();
  const state = { enabled: true, mode: "ok" };
  const fix = {
    enabled: key => key === "compactStorage" && state.enabled,
    prepareStorageStatement(db, sql) {
      calls.push(sql);
      if (state.mode === "throw") throw new Error("service failed");
      if (state.mode === "bad") return { run() {} };
      let cache = statements.get(db);
      if (!cache) statements.set(db, cache = new Map());
      let stmt = cache.get(sql);
      if (!stmt) cache.set(sql, stmt = db.prepare(sql));
      return stmt;
    },
  };
  const release = bindCompactStorage(() => fix);
  try {
    const capture = sqliteCaptureRaw({ dir: session, toolCallId: "call-1", text: "raw body" });
    assert.equal(capture.ok, true);
    assert.equal(sqliteRawExists(capture.path), true);
    const archivePath = join(session, "cut-1-12345678.txt");
    const secondPath = join(session, "cut-2-12345678.txt");
    assert.equal(archivePut(archivePath, "archive body"), true);
    assert.equal(archivePut(secondPath, "second archive"), true);
    assert.equal(archiveStat(archivePath).size, 12);
    assert.equal(decisionAppend(root, "decision one\ndecision two\n"), true);
    assert.equal(archiveUsage(root) > 0, true);
    assert.equal(sqliteReadPinSeq(session) > 0, true);
    assert.equal(Object.keys(sqliteReadPins(session).pins).length, 1);
    assert.equal(sqliteRawBytes(root, [session]) > 0, true);
    assert.equal(archiveDeleteMany([archivePath, secondPath]), 2);
    assert.equal(archiveStat(archivePath), null);
    // Large BLOB writes and reads keep using the stock path.
    assert.ok(calls.every(sql => !/INSERT INTO (?:archives|decisions|raws)|SELECT body|SELECT seq, body/.test(sql)));
    assert.ok(calls.some(sql => sql === "SELECT bytes, mtime_ms FROM archives WHERE dir = ? AND name = ?"));
    assert.ok(calls.some(sql => sql === "SELECT COALESCE(MAX(seq), 0) AS seq FROM decisions WHERE root = ?"));
    assert.ok(calls.some(sql => sql.startsWith("DELETE FROM archives")));
    assert.ok(calls.some(sql => sql.startsWith("SELECT 1 AS x FROM raws")));
    const before = calls.length;
    state.enabled = false;
    assert.equal(archiveStat(archivePath), null);
    assert.equal(archivePut(archivePath, "restored"), true);
    assert.equal(archiveStat(archivePath).size, 8);
    assert.equal(calls.length, before);
    assert.equal(archiveDelete(archivePath), true);
    state.enabled = true;
    state.mode = "throw";
    assert.equal(archivePut(archivePath, "after throw"), true);
    assert.equal(archiveStat(archivePath).size, 11);
    assert.ok(calls.length > before);
    state.mode = "bad";
    assert.equal(archiveStat(archivePath).size, 11);
    assert.equal(archiveRead(archivePath).toString("utf8"), "after throw");
    state.mode = "ok";
    assert.equal(archiveDelete(archivePath), true);
    release();
    const released = calls.length;
    assert.equal(archiveStat(archivePath), null);
    assert.equal(calls.length, released);
  } finally {
    release();
    closeAllSqliteStores();
    rmSync(root, { recursive: true, force: true });
  }
});

test("compactStorage bridge restores the previous resolver and survives resolver failure", () => {
  const state = { first: true, throws: false };
  const calls = [];
  const first = { enabled: key => key === "compactStorage" && state.first, prepareStorageStatement(db, sql) { calls.push(sql); return db.prepare(sql); } };
  const releaseFirst = bindCompactStorage(() => state.throws ? (() => { throw new Error("resolver failed"); })() : first);
  const second = { enabled: () => false };
  const releaseSecond = bindCompactStorage(() => second);
  releaseSecond();
  const { root, session } = fixture();
  try {
    const archivePath = join(session, "cut-3-12345678.txt");
    archivePut(archivePath, "one");
    assert.equal(archiveStat(archivePath).size, 3);
    assert.ok(calls.length > 0);
    state.throws = true;
    const before = calls.length;
    assert.equal(archiveStat(archivePath).size, 3);
    assert.equal(calls.length, before);
    state.throws = false;
    assert.equal(archiveStat(archivePath).size, 3);
    assert.ok(calls.length > before);
  } finally {
    releaseFirst();
    closeAllSqliteStores();
    rmSync(root, { recursive: true, force: true });
  }
});

test("compactStorage bridge picks the last live binding after unordered releases", () => {
  const calls = [];
  const first = { enabled: key => key === "compactStorage", prepareStorageStatement(db, sql) { calls.push("first"); return db.prepare(sql); } };
  const second = { enabled: key => key === "compactStorage", prepareStorageStatement(db, sql) { calls.push("second"); return db.prepare(sql); } };
  const releaseFirst = bindCompactStorage(() => first);
  const releaseSecond = bindCompactStorage(() => second);
  const { root, session } = fixture();
  try {
    const archivePath = join(session, "cut-4-12345678.txt");
    archivePut(archivePath, "two");
    calls.length = 0;
    assert.equal(archiveStat(archivePath).size, 3);
    assert.ok(calls.length > 0 && calls.every(item => item === "second"));
    releaseFirst();
    calls.length = 0;
    assert.equal(archiveStat(archivePath).size, 3);
    assert.ok(calls.length > 0 && calls.every(item => item === "second"));
    releaseSecond();
    calls.length = 0;
    assert.equal(archiveStat(archivePath).size, 3);
    assert.equal(calls.length, 0);
  } finally {
    releaseFirst();
    releaseSecond();
    closeAllSqliteStores();
    rmSync(root, { recursive: true, force: true });
  }
});
