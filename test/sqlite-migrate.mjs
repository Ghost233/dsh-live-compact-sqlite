import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureToolResult, rawName, readRawToolResult } from "../raw.js";
import { readSessionRawPinSeq, recordSessionRawPin, sessionDir } from "../shadow.js";
import { closeAllSqliteStores, sqliteDbPath, sqliteListRaws } from "../sqlite-store.js";
import { exportSqliteToLegacyDir } from "../sqlite-export.js";
import { migrateLegacyToSqlite, setSqliteMigrationRunnerForTests, sqliteMigrationHold, sqliteMigrationStatus } from "../sqlite-migrate.js";
import { contentHash } from "../raw.js";

function makeLegacyFixture(root) {
  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "0";
  const items = [];
  try {
    for (const key of ["sess-alpha", "sess-beta", "sess-archived"]) {
      const dir = sessionDir(root, key);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 25; i++) {
        const text = "历史原文 " + key + " #" + i + "\n" + "detail\n".repeat(20);
        const r = captureToolResult({ dir, toolCallId: key + "-tool-" + i, text, turn: 1, name: "shell", pathLabel: "label-" + i });
        assert.equal(r.ok, true);
        items.push({ key, id: key + "-tool-" + i, text, sha256: r.sha256 });
      }
      recordSessionRawPin(dir, rawName(key + "-tool-0"));
      writeFileSync(join(dir, "owner"), "99999999"); // dead pid
      const cursorFile = join(dir, "spine-capture-" + contentHash(key) + ".json");
      writeFileSync(cursorFile, JSON.stringify({ v: 1, key, cursor: 777 }));
    }
  } finally {
    if (prev === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prev;
  }
  return items;
}

function diskRawCount(root) {
  let count = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "backups") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^raw-[0-9a-f]{16}\.txt(\.meta\.json)?$/.test(e.name) || e.name.startsWith(".spine-raw-pin")) count++;
    }
  };
  walk(root);
  return count;
}

function tempRoot(t) {
  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "1";
  const dir = mkdtempSync(join(tmpdir(), "spine-sqlite-mig-"));
  t.after(() => {
    closeAllSqliteStores();
    if (prev === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("fresh root enables SQLite without migration hold", (t) => {
  const root = tempRoot(t);
  assert.equal(sqliteMigrationHold(root), false);
  assert.ok(existsSync(sqliteDbPath(root)));
});

test("a legacy cursor and pin watermark survive without raw bodies", async (t) => {
  const root = tempRoot(t);
  const dir = sessionDir(root, "old");
  mkdirSync(dir);
  writeFileSync(join(dir, "spine-capture-" + contentHash("old") + ".json"), JSON.stringify({ v: 1, key: "old", cursor: 37 }));
  writeFileSync(join(dir, ".spine-raw-pins.json"), JSON.stringify({ v: 1, seq: 9, floorSeq: 7, pins: {} }));
  assert.equal(sqliteMigrationHold(root), true);
  assert.ok((await migrateLegacyToSqlite(root)).ok);
  assert.equal(sqliteMigrationStatus(root).cursorFor("old"), 37);
  assert.equal(readSessionRawPinSeq(dir), 9);
});

test("migration prefers the exact session cursor, including resets and invalid overrides", async (t) => {
  const root = tempRoot(t);
  const sessions = { "a.b": 17, ab: 99, invalid: 17, wrong: 17, version: 17, zero: 17 };
  writeFileSync(join(root, "spine-capture.json"), JSON.stringify({ sessions }));
  for (const [key, fields] of Object.entries({
    "a.b": { cursor: 3 }, zero: { cursor: 0 }, invalid: { cursor: -1 },
    wrong: { key: "ab", cursor: 123 }, version: { v: 2, cursor: 45 },
  })) {
    const dir = sessionDir(root, key);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `spine-capture-${contentHash(key)}.json`), JSON.stringify({ v: 1, key, ...fields }));
  }
  assert.ok((await migrateLegacyToSqlite(root)).ok);
  const { cursorFor } = sqliteMigrationStatus(root);
  assert.equal(cursorFor("a.b"), 3);
  assert.equal(cursorFor("ab"), 99);
  assert.equal(cursorFor("zero"), 0);
  for (const key of ["invalid", "wrong", "version"]) assert.equal(cursorFor(key), null);
});

test("retry does not retain a cursor shadowed by an invalid dedicated file", async (t) => {
  const root = tempRoot(t);
  const dir = sessionDir(root, "old");
  mkdirSync(dir);
  writeFileSync(join(root, "spine-capture.json"), JSON.stringify({ sessions: { old: 17 } }));
  const raw = join(dir, rawName("retry"));
  writeFileSync(raw, "body");
  writeFileSync(raw + ".meta.json", "{}");
  assert.equal((await migrateLegacyToSqlite(root)).ok, false);
  writeFileSync(raw + ".meta.json", JSON.stringify({ toolCallId: "retry", bytes: 4, sha256: contentHash("body") }));
  writeFileSync(join(dir, `spine-capture-${contentHash("old")}.json`), JSON.stringify({ v: 1, key: "old", cursor: -1 }));
  assert.ok((await migrateLegacyToSqlite(root)).ok);
  assert.equal(sqliteMigrationStatus(root).cursorFor("old"), null);
});

test("a broken state-only archive stays recoverable", async (t) => {
  const root = tempRoot(t);
  const file = join(root, "spine-capture.json");
  writeFileSync(file, "{");
  assert.equal((await migrateLegacyToSqlite(root)).ok, false);
  assert.equal(readFileSync(file, "utf8"), "{");
  writeFileSync(file, JSON.stringify({ sessions: { old: 37 } }));
  assert.ok((await migrateLegacyToSqlite(root)).ok);
  assert.equal(sqliteMigrationStatus(root).cursorFor("old"), 37);
});

test("migration and offline export preserve raw age for rotation", async (t) => {
  const root = tempRoot(t);
  const dir = sessionDir(root, "old");
  mkdirSync(dir);
  const name = rawName("age");
  const file = join(dir, name);
  writeFileSync(file, "abc");
  writeFileSync(file + ".meta.json", JSON.stringify({ toolCallId: "age", sha256: contentHash("abc"), bytes: 3 }));
  utimesSync(file, 1600000000, 1600000000);
  assert.ok((await migrateLegacyToSqlite(root)).ok);
  assert.equal(sqliteListRaws(dir)[0].mtimeMs, 1600000000000);
  const outDir = join(root, "out");
  assert.ok(exportSqliteToLegacyDir({ root, outDir }).ok);
  assert.equal(statSync(join(outDir, "old", name)).mtimeMs, 1600000000000);
});

test("legacy archives are backed up, imported, verified and cleaned, then compression resumes", async (t) => {
  const root = tempRoot(t);
  const items = makeLegacyFixture(root);
  assert.ok(diskRawCount(root) > 150);
  const warnings = [];
  const logger = { warn: (m) => warnings.push(String(m)) };

  assert.equal(sqliteMigrationHold(root, logger), true, "compression paused while legacy files exist");
  const result = await migrateLegacyToSqlite(root);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(sqliteMigrationHold(root, logger), false, "resumes after migration");

  assert.equal(diskRawCount(root), 0, "migrated raw and pin journal files removed");
  const backups = readdirSync(join(root, "backups")).filter((n) => n.startsWith("pre-sqlite-"));
  assert.equal(backups.length, 1, "keeps exactly one backup package");

  for (const item of items) {
    const dir = sessionDir(root, item.key);
    const got = readRawToolResult({ dir, toolCallId: item.id, includeText: true });
    assert.equal(got.ok, true, item.id);
    assert.equal(got.text, item.text);
  }
  assert.ok(readSessionRawPinSeq(sessionDir(root, "sess-alpha")) >= 25);

  const status = sqliteMigrationStatus(root);
  assert.equal(status.cursorFor("sess-alpha"), 777);
  assert.equal(sqliteMigrationHold(root, logger), false);
  assert.equal(readdirSync(join(root, "backups")).length, 1, "repeated start does not re-migrate");
});

test("migration refuses to cut over while another live session writer owns the directory", async (t) => {
  const root = tempRoot(t);
  makeLegacyFixture(root);
  writeFileSync(join(sessionDir(root, "sess-alpha"), "owner"), String(process.ppid));
  const res = await migrateLegacyToSqlite(root);
  assert.equal(res.ok, false);
  assert.equal(res.reason, "active-writer");
  assert.ok(diskRawCount(root) > 0, "legacy files untouched");
});

test("corrupt legacy metadata never gets silently skipped or deleted", async (t) => {
  const root = tempRoot(t);
  makeLegacyFixture(root);
  const target = join(sessionDir(root, "sess-alpha"), rawName("sess-alpha-tool-3"));
  writeFileSync(target, "corrupted bytes");
  const res = await migrateLegacyToSqlite(root);
  assert.equal(res.ok, false);
  assert.equal(existsSync(target), true, "source file retained for diagnosis");
});

test("after a failed attempt, hold stays paused in this process without retry loops or repeated warnings", (t) => {
  const root = tempRoot(t);
  makeLegacyFixture(root);
  let calls = 0;
  setSqliteMigrationRunnerForTests(async () => { calls += 1; return { ok: false, reason: "corrupt-source" }; });
  t.after(() => setSqliteMigrationRunnerForTests(null));
  const warnings = [];
  const logger = { warn: (m) => warnings.push(m) };
  assert.equal(sqliteMigrationHold(root, logger), true);
  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(sqliteMigrationHold(root, logger), true);
      assert.equal(sqliteMigrationHold(root, logger), true);
      assert.equal(calls, 1, "failed migration must not spin retries in the same process");
      assert.equal(warnings.length, 1, "warn exactly once");
      resolve();
    }, 120);
  });
});

test("a retried migration reuses the verified backup package and imported rows", async (t) => {
  const root = tempRoot(t);
  makeLegacyFixture(root);
  const { openSqliteStore, sqliteRawName } = await import("../sqlite-store.js");
  const db = openSqliteStore(root);
  // Simulate a partial import conflict from an interrupted earlier attempt (source files untouched).
  const targetDir = join(root, "sess-alpha");
  const targetName = rawName("sess-alpha-tool-3");
  db.prepare("INSERT INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run((await import("node:fs")).realpathSync(targetDir), targetName, "conflict-id", Buffer.from("conflicting sqlite row"), "conflict-hash", 23, "{}", Date.now());

  const first = await migrateLegacyToSqlite(root);
  assert.equal(first.ok, false);
  assert.equal(first.reason, "conflict", JSON.stringify(first));
  const backupsAfterFirst = readdirSync(join(root, "backups"));
  assert.equal(backupsAfterFirst.length, 1);
  assert.ok(existsSync(join(root, "backups", backupsAfterFirst[0], "manifest.json")));

  // Resolve the conflicting row and retry: source unchanged, backup must be reused.
  db.prepare("DELETE FROM raws WHERE dir = ? AND name = ?").run((await import("node:fs")).realpathSync(targetDir), targetName);
  const second = await migrateLegacyToSqlite(root);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.backupDir, join(root, "backups", backupsAfterFirst[0]), "reuse existing verified backup package");
  assert.equal(readdirSync(join(root, "backups")).length, 1);
});
