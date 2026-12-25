import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { captureToolResult, contentHash, rawName, readRawToolResult } from "../raw.js";
import { sessionDir } from "../shadow.js";
import { closeAllSqliteStores, markSqliteStoreReady, openSqliteStore, sqliteStoreReady } from "../sqlite-store.js";
import { migrateLegacyArchivesToSqlite, sqliteMigrationHold } from "../sqlite-migrate.js";
import { exportSqliteToLegacyDir } from "../sqlite-export.js";
import {
  archiveDelete, archiveEntries, archivePut, archiveRead, archiveReady, archiveStat, decisionAppend,
} from "../sqlite-archive.js";

function tempRoot(t) {
  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "1";
  const base = mkdtempSync(join(tmpdir(), "spine-sqlite-archive-"));
  t.after(() => {
    closeAllSqliteStores();
    if (prev === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prev;
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, "shadow");
  mkdirSync(root, { recursive: true });
  return root;
}

function archiveFixture(root, { pending = true } = {}) {
  const items = [];
  let tick = 1700000000000;
  const add = (rel, content, kind = "archive", mtime = null) => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
    writeFileSync(abs, body);
    const stamp = mtime ?? (tick += 1000);
    utimesSync(abs, stamp / 1000, stamp / 1000);
    const item = { rel, name: basename(rel), abs, content: body, kind, mtimeMs: statSync(abs).mtimeMs };
    items.push(item);
    return item;
  };
  const uuid = "aabbccdd-1122-3344-5566-778899aabbcc";
  const hash64 = "a".repeat(64);
  add("cut-12-deadbeef.txt", "root cut body\n");
  add("official-13-00aabbcc.txt", "root official body\n");
  add("100-11223344-55667788.txt", "historical numeric backup root\n");
  add("spine-decisions.jsonl", [
    JSON.stringify({ v: 1, ts: "2026-01-01T00:00:00.000Z", sudden: "old-decision" }),
    JSON.stringify({ v: 1, ts: "2026-01-02T00:00:00.000Z", sudden: "second-decision" }),
    "",
  ].join("\n"), "decision", 1699999999123);
  add("sess-a/shadow-7-00aabbcc.txt", "session shadow body\n");
  add("sess-a/shadow-8-00ff00aa.txt", Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a]));
  add(`sess-a/ingress-${hash64}.raw`, "ingress raw body\n");
  add(`sess-a/ingress-${hash64}.json`, JSON.stringify({ v: 1, key: "ingress" }));
  add(`sess-a/fold-${uuid}.txt`, "fold text body\n");
  add(`sess-a/fold-${uuid}.json`, JSON.stringify({ v: 1, key: "fold" }));
  add("sess-b/official-34-cafebabe.txt", "session official body\n");
  add("sess-b/200-1122334455667788.txt", "numeric 16 backup\n");
  if (pending) {
    writeFileSync(join(root, "cut-99-abcdef01.txt.pending"), "orphan-pending");
    writeFileSync(join(root, "sess-b", "official-34-cafebabe.txt.pending"), "live-looking-pending");
  }
  writeFileSync(join(root, "notes.txt"), "unrecognized root");
  writeFileSync(join(root, "sess-b", "notes.txt"), "unrecognized session");
  writeFileSync(join(root, "spine-cuts.jsonl"), "unrecognized plugin log");
  mkdirSync(join(root, "backups"), { recursive: true });
  return items;
}

const byRel = (a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;

test("default raw initialization keeps 10.3.1 semantics; offline command can initialize an empty root", async (t) => {
  const root = tempRoot(t);
  assert.equal(sqliteMigrationHold(root), false);
  assert.equal(sqliteStoreReady(root), true);
  assert.equal(archiveReady(root), false, "raw ready must not imply archive takeover");
  const res = await migrateLegacyArchivesToSqlite(root);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.activated, true);
  assert.equal(archiveReady(root), true);
  const again = await migrateLegacyArchivesToSqlite(root);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.alreadyReady, true);
  assert.equal(archiveReady(root), true);

  const disabledRoot = join(dirname(root), "disabled");
  mkdirSync(disabledRoot);
  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "0";
  try {
    assert.equal(archiveReady(disabledRoot), false);
    const disabled = await migrateLegacyArchivesToSqlite(disabledRoot);
    assert.equal(disabled.ok, false);
    assert.equal(disabled.reason, "sqlite-disabled");
    assert.equal(existsSync(join(disabledRoot, "spine.sqlite")), false, "disabled command must not create a database");
  } finally {
    if (prev === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prev;
  }
});

test("old ready library is upgraded only by explicit command with verified backup and full preservation", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  const rawDir = sessionDir(root, "old");
  const rawText = "10.3.1 raw body\n".repeat(20);
  const captured = captureToolResult({ dir: rawDir, toolCallId: "old-raw", text: rawText, turn: 1, name: "read", pathLabel: "a.txt" });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.equal(archiveReady(root), false);
  const items = archiveFixture(root);
  const rawLeft = join(rawDir, rawName("leftover-raw"));
  const rawLeftBody = "legacy raw file body";
  writeFileSync(rawLeft, rawLeftBody);
  writeFileSync(rawLeft + ".meta.json", JSON.stringify({ toolCallId: "leftover-raw", sha256: contentHash(rawLeftBody), bytes: Buffer.byteLength(rawLeftBody) }));

  // Default startup/hold must NOT touch archives on an already-ready 10.3.1 DB.
  assert.equal(sqliteMigrationHold(root), false);
  assert.equal(archiveReady(root), false);
  for (const item of items) assert.ok(existsSync(item.abs), "default startup leaves archives untouched: " + item.rel);

  const pendingFiles = [join(root, "cut-99-abcdef01.txt.pending"), join(root, "sess-b", "official-34-cafebabe.txt.pending")];
  const unknownFiles = [join(root, "notes.txt"), join(root, "sess-b", "notes.txt"), join(root, "spine-cuts.jsonl")];

  const res = await migrateLegacyArchivesToSqlite(root);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.activated, true);
  assert.equal(res.migrated, items.length);
  assert.equal(res.archiveCount, items.filter(item => item.kind === "archive").length);
  assert.equal(res.decisionCount, 1);
  assert.equal(archiveReady(root), true);
  assert.ok(res.backupDir && existsSync(join(res.backupDir, "manifest.json")));
  const manifest = JSON.parse(readFileSync(join(res.backupDir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.map(item => item.rel).sort(), items.map(item => item.rel).sort());

  const canonicalDecision = join(root, "spine-decisions.jsonl");
  for (const item of items) {
    const saved = manifest.find(entry => entry.rel === item.rel);
    assert.ok(saved, "backup manifest contains " + item.rel);
    assert.deepEqual(readFileSync(join(res.backupDir, item.rel)), item.content);
    assert.equal(saved.sha256, contentHash(item.content));
    assert.equal(saved.bytes, item.content.length);
    const got = archiveRead(item.abs);
    assert.ok(got, "archive readable after takeover: " + item.rel);
    assert.deepEqual(Buffer.from(got), item.content);
    const st = archiveStat(item.abs);
    assert.ok(st);
    assert.equal(st.size, item.content.length);
    assert.ok(Math.abs(st.mtimeMs - item.mtimeMs) <= 1, "mtime preserved for " + item.rel + ": " + st.mtimeMs + " vs " + item.mtimeMs);
    assert.equal(existsSync(item.abs), false, "migrated source cleaned: " + item.rel);
  }
  const entries = archiveEntries(root);
  assert.equal(entries.length, items.length);
  assert.ok(entries.some(entry => entry.path === canonicalDecision), "root decision stays at the root logical path");

  const back = readRawToolResult({ dir: rawDir, toolCallId: "old-raw", includeText: true });
  assert.equal(back.ok, true);
  assert.equal(back.text, rawText);
  assert.ok(existsSync(rawLeft), "raw-* is excluded from archive takeover");
  assert.ok(existsSync(rawLeft + ".meta.json"));
  for (const path of [...pendingFiles, ...unknownFiles]) assert.ok(existsSync(path), "preserved: " + path);

  const backupCount = () => readdirSync(join(root, "backups")).filter(name => name.startsWith("pre-sqlite-archives-")).length;
  assert.equal(backupCount(), 1);
  const again = await migrateLegacyArchivesToSqlite(root);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.alreadyReady, true);
  assert.equal(again.migrated, 0);
  assert.equal(archiveEntries(root).length, entries.length);
  assert.equal(backupCount(), 1);

  // Pending sidecars still guard the directory: offline export refuses instead of dropping protection.
  const outDir = join(dirname(root), "pending-export");
  const pendingExport = exportSqliteToLegacyDir({ root, outDir });
  assert.equal(pendingExport.ok, false);
  assert.equal(pendingExport.reason, "pending-archive");
  assert.equal(existsSync(outDir), false);
});

test("archive conflicts are refused safely and retries reuse backup and imported rows", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  const items = archiveFixture(root);
  const archiveItems = items.filter(item => item.kind === "archive").sort(byRel);
  const conflictItem = archiveItems.at(-1);
  archivePut(conflictItem.abs, Buffer.from("conflicting preexisting row"), { mtimeMs: conflictItem.mtimeMs, exclusive: true });
  assert.equal(archiveReady(root), false);

  const first = await migrateLegacyArchivesToSqlite(root);
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.reason, "conflict");
  assert.equal(first.file, conflictItem.rel);
  assert.ok(first.backupDir && existsSync(join(first.backupDir, "manifest.json")));
  assert.equal(archiveReady(root), false);
  for (const item of items) assert.ok(existsSync(item.abs), "all sources retained after conflict: " + item.rel);

  const imported = archiveItems.filter(item => item.rel < conflictItem.rel);
  assert.ok(imported.length > 0);
  for (const item of imported) {
    assert.ok(archiveRead(item.abs), "partial import kept for idempotent retry: " + item.rel);
  }
  const backups = () => readdirSync(join(root, "backups")).filter(name => name.startsWith("pre-sqlite-archives-"));
  assert.equal(backups().length, 1);

  assert.equal(archiveDelete(conflictItem.abs), true);
  const second = await migrateLegacyArchivesToSqlite(root);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.backupDir, first.backupDir, "verified backup reused");
  assert.equal(backups().length, 1);
  assert.equal(archiveReady(root), true);
  assert.deepEqual(Buffer.from(archiveRead(conflictItem.abs)), conflictItem.content);
  for (const item of items) assert.equal(existsSync(item.abs), false, "source cleaned after successful retry: " + item.rel);
});

test("backup package verification fails closed before import", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  const items = archiveFixture(root);
  const backupDir = join(root, "backups", "pre-sqlite-archives-20000101T000000000Z-1");
  mkdirSync(backupDir, { recursive: true });
  const manifest = [];
  for (const item of items) {
    const dst = join(backupDir, item.rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, item.content);
    manifest.push({ rel: item.rel, bytes: item.content.length, sha256: contentHash(item.content) });
  }
  writeFileSync(join(backupDir, items[0].rel), "tampered backup");
  writeFileSync(join(backupDir, "manifest.json"), JSON.stringify(manifest));

  const res = await migrateLegacyArchivesToSqlite(root);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.reason, "backup-verify-failed");
  assert.equal(res.file, items[0].rel);
  assert.equal(res.backupDir, backupDir);
  assert.equal(archiveReady(root), false);
  for (const item of items) assert.ok(existsSync(item.abs));
  assert.equal(archiveRead(items[0].abs), null, "nothing imported before backup verification");

  rmSync(backupDir, { recursive: true, force: true });
  const retry = await migrateLegacyArchivesToSqlite(root);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.notEqual(retry.backupDir, backupDir);
  assert.equal(archiveReady(root), true);
});

test("stale database archive rows from a half-migration are rejected as orphans", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  const items = archiveFixture(root);
  const orphanAbs = join(root, "sess-a", "cut-55-12345678.txt");
  archivePut(orphanAbs, Buffer.from("orphan old row"), { mtimeMs: 1700000000000, exclusive: true });

  const res = await migrateLegacyArchivesToSqlite(root);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.reason, "verify-failed");
  assert.equal(archiveReady(root), false);
  assert.ok(res.file && res.file.includes("cut-55-12345678.txt"), "orphan file reported: " + res.file);
  for (const item of items) assert.ok(existsSync(item.abs), "sources retained: " + item.rel);

  assert.equal(archiveDelete(orphanAbs), true);
  const retry = await migrateLegacyArchivesToSqlite(root);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.backupDir, res.backupDir, "backup reused after resolving orphan row");
  assert.equal(archiveReady(root), true);
});

test("empty decision source does not let stale decision rows resurrect", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  const decisionAbs = join(root, "spine-decisions.jsonl");
  writeFileSync(decisionAbs, "");
  utimesSync(decisionAbs, 1600000000, 1600000000);
  archivePut(decisionAbs, Buffer.from('{"old":true}\n'), { mtimeMs: 1600000000000, exclusive: true });

  const res = await migrateLegacyArchivesToSqlite(root);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.reason, "verify-failed");
  assert.equal(res.file, "spine-decisions.jsonl");
  assert.equal(archiveReady(root), false);
  assert.equal(readFileSync(decisionAbs).length, 0, "empty source preserved");
  assert.deepEqual(Buffer.from(archiveRead(decisionAbs)), Buffer.from('{"old":true}\n'));

  assert.equal(archiveDelete(decisionAbs), true);
  const retry = await migrateLegacyArchivesToSqlite(root);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(archiveReady(root), true);
  assert.equal(archiveRead(decisionAbs), null);
  assert.equal(existsSync(decisionAbs), false, "empty migrated decision source cleaned");
});

test("interrupted post-activation cleanup is resumable without double counting or resurrection", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  const items = archiveFixture(root);
  const first = await migrateLegacyArchivesToSqlite(root);
  assert.equal(first.ok, true, JSON.stringify(first));
  const beforeEntries = archiveEntries(root).map(entry => ({ path: entry.path, size: entry.size }));

  // A crash before cleanup has not committed the final flag. Reopen the connection.
  const interrupt = () => {
    openSqliteStore(root).prepare("DELETE FROM meta_kv WHERE key = 'archives_migration_complete'").run();
    closeAllSqliteStores();
  };
  interrupt();
  // Simulate a crash before unlink finished: copy old sources back from the verified backup.
  const restore = (rel) => {
    const dst = join(root, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, readFileSync(join(first.backupDir, rel)));
  };
  const archiveItem = items.find(item => item.kind === "archive");
  const decisionItem = items.find(item => item.kind === "decision");
  restore(archiveItem.rel);
  restore("spine-decisions.jsonl");
  assert.ok(existsSync(archiveItem.abs));
  const decisionAbs = join(root, "spine-decisions.jsonl");
  assert.ok(existsSync(decisionAbs));

  // New version appended to the database decision log after the switch.
  const appended = JSON.stringify({ v: 1, ts: "2026-02-01T00:00:00.000Z", event: "post-switch" }) + "\n";
  decisionAppend(root, appended);
  const expectedDecision = Buffer.concat([decisionItem.content, Buffer.from(appended)]);
  assert.deepEqual(Buffer.from(archiveRead(decisionAbs)), expectedDecision);

  const res = await migrateLegacyArchivesToSqlite(root);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.alreadyReady, true);
  assert.equal(res.resumed, true);
  assert.equal(res.cleaned, 2);
  assert.equal(existsSync(archiveItem.abs), false, "old archive file removed on resumed cleanup");
  assert.equal(existsSync(decisionAbs), false, "old decision prefix removed without touching new rows");
  assert.deepEqual(Buffer.from(archiveRead(decisionAbs)), expectedDecision);

  const afterEntries = archiveEntries(root);
  assert.equal(afterEntries.length, beforeEntries.length, "no duplicate rows after resumed cleanup");
  assert.equal(afterEntries.filter(entry => entry.path === join(root, "spine-decisions.jsonl")).length, 1);
  for (const entry of beforeEntries) assert.ok(afterEntries.some(other => other.path === entry.path), "entry survives: " + entry.path);

  for (const path of [join(root, "cut-99-abcdef01.txt.pending"), join(root, "sess-b", "official-34-cafebabe.txt.pending"), join(root, "notes.txt")]) {
    assert.ok(existsSync(path), "preserved after cleanup: " + path);
  }

  // A leftover disk file whose bytes differ from the database is never deleted.
  interrupt();
  const foreignAbs = join(root, "sess-a", "cut-77-12345678.txt");
  writeFileSync(foreignAbs, "new or conflicting disk content");
  const conflict = await migrateLegacyArchivesToSqlite(root);
  assert.equal(conflict.ok, false, JSON.stringify(conflict));
  assert.equal(conflict.reason, "cleanup-incomplete");
  assert.ok(conflict.failures.some(item => item.rel === "sess-a/cut-77-12345678.txt" && item.reason === "db-mismatch"));
  assert.equal(existsSync(foreignAbs), true);
});

test("recognized archive names that are symlinks or hardlinks are refused untouched", { skip: process.platform === "win32" }, async (t) => {
  const symlinkRoot = tempRoot(t);
  markSqliteStoreReady(symlinkRoot);
  const outside = join(dirname(symlinkRoot), "outside.txt");
  writeFileSync(outside, "outside target");
  const symlinkAbs = join(symlinkRoot, "cut-12-deadbeef.txt");
  symlinkSync(outside, symlinkAbs);
  const validRootArchive = join(symlinkRoot, "official-13-00aabbcc.txt");
  writeFileSync(validRootArchive, "valid body");
  const symlinkRes = await migrateLegacyArchivesToSqlite(symlinkRoot);
  assert.equal(symlinkRes.ok, false, JSON.stringify(symlinkRes));
  assert.equal(symlinkRes.reason, "unsafe-source");
  assert.equal(symlinkRes.file, "cut-12-deadbeef.txt");
  assert.equal(archiveReady(symlinkRoot), false);
  assert.equal(lstatSync(symlinkAbs).isSymbolicLink(), true);
  assert.equal(readFileSync(outside, "utf8"), "outside target");
  assert.ok(existsSync(validRootArchive), "valid archive untouched after refusal");
  assert.equal(archiveRead(validRootArchive), null, "nothing imported on refusal");

  const hardlinkRoot = tempRoot(t);
  markSqliteStoreReady(hardlinkRoot);
  const session = join(hardlinkRoot, "sess-a");
  mkdirSync(session, { recursive: true });
  const hardlinkAbs = join(session, "shadow-7-00aabbcc.txt");
  writeFileSync(hardlinkAbs, "linked body");
  linkSync(hardlinkAbs, join(dirname(hardlinkRoot), "second-link.txt"));
  const hardlinkRes = await migrateLegacyArchivesToSqlite(hardlinkRoot);
  assert.equal(hardlinkRes.ok, false, JSON.stringify(hardlinkRes));
  assert.equal(hardlinkRes.reason, "unsafe-source");
  assert.equal(hardlinkRes.file, "sess-a/shadow-7-00aabbcc.txt");
  assert.equal(archiveReady(hardlinkRoot), false);
  assert.equal(readFileSync(hardlinkAbs, "utf8"), "linked body");
  assert.equal(lstatSync(hardlinkAbs).nlink, 2);
});

test("offline export preserves v2 archives and decisions, mtimes, and old raw compatibility", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  const rawDir = sessionDir(root, "old");
  const rawText = "export raw body\n".repeat(10);
  const captured = captureToolResult({ dir: rawDir, toolCallId: "exp-raw", text: rawText, turn: 1, name: "read", pathLabel: "x" });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  const binaryBody = Buffer.from([0xff, 0x00, 0xfe, 0x80, 0x01, 0xc3, 0x28]);
  const binaryToolCallId = "exp-binary";
  const binaryRawName = rawName(binaryToolCallId);
  openSqliteStore(root).prepare("INSERT INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(realpathSync(rawDir), binaryRawName, binaryToolCallId, binaryBody, contentHash(binaryBody), binaryBody.length,
      JSON.stringify({ toolCallId: binaryToolCallId, bytes: binaryBody.length, sha256: contentHash(binaryBody) }), 1700000000000);
  const items = archiveFixture(root, { pending: false });
  const migrated = await migrateLegacyArchivesToSqlite(root);
  assert.equal(migrated.ok, true, JSON.stringify(migrated));

  const outDir = join(dirname(root), "exported");
  const exported = exportSqliteToLegacyDir({ root, outDir });
  assert.equal(exported.ok, true, JSON.stringify(exported));
  assert.equal(exported.rawCount, 2);
  assert.equal(exported.archiveCount, items.filter(item => item.kind === "archive").length);
  assert.equal(exported.decisionCount, 1);
  assert.deepEqual(exported.warnings, [], "verified backup produces no warning");
  assert.deepEqual(readFileSync(join(outDir, "old", binaryRawName)), binaryBody, "binary raw bytes survive export verification");
  for (const item of items) {
    const file = join(outDir, item.rel);
    assert.ok(existsSync(file), "exported at original relative path: " + item.rel);
    assert.deepEqual(readFileSync(file), item.content);
    assert.ok(Math.abs(statSync(file).mtimeMs - item.mtimeMs) <= 1, "mtime preserved: " + item.rel);
  }
  for (const unknown of ["notes.txt", "spine-cuts.jsonl", "sess-b/notes.txt"]) {
    assert.equal(existsSync(join(outDir, unknown)), false, "non-archive file not exported: " + unknown);
  }
  const again = exportSqliteToLegacyDir({ root, outDir });
  assert.equal(again.ok, false, "non-empty destination is never overwritten");

  // Exported files are readable by the file backend (upstream-compatible raw layout).
  const prevSqlite = process.env.SPINE_SQLITE;
  const prevDir = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SQLITE = "0";
  process.env.SPINE_SHADOW_DIR = outDir;
  try {
    const back = readRawToolResult({ dir: sessionDir(outDir, "old"), toolCallId: "exp-raw", includeText: true });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.text, rawText);
  } finally {
    if (prevSqlite === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prevSqlite;
    if (prevDir === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = prevDir;
  }

  const cliOut = join(dirname(root), "cli-out");
  execFileSync(process.execPath, ["bin/export-sqlite-to-files.mjs", root, cliOut], { cwd: process.cwd(), stdio: "pipe" });
  assert.ok(existsSync(join(cliOut, "sess-a", "shadow-7-00aabbcc.txt")));
  assert.ok(existsSync(join(cliOut, "spine-decisions.jsonl")));
  assert.ok(existsSync(join(cliOut, "old", rawName("exp-raw"))));

  // A raw-only v1 database remains exportable and is not upgraded/activated by export.
  const legacyRoot = join(dirname(root), "legacy-root");
  mkdirSync(legacyRoot);
  process.env.SPINE_SQLITE = "1";
  markSqliteStoreReady(legacyRoot);
  const v1Dir = sessionDir(legacyRoot, "legacy");
  const v1Capture = captureToolResult({ dir: v1Dir, toolCallId: "v1-only", text: "v1 raw body", turn: 1 });
  assert.equal(v1Capture.ok, true, JSON.stringify(v1Capture));
  assert.equal(archiveReady(legacyRoot), false);
  const legacyOut = join(dirname(root), "legacy-out");
  const v1Export = exportSqliteToLegacyDir({ root: legacyRoot, outDir: legacyOut });
  assert.equal(v1Export.ok, true, JSON.stringify(v1Export));
  assert.equal(v1Export.rawCount, 1);
  assert.equal(v1Export.archiveCount, 0);
  assert.equal(v1Export.decisionCount, 0);
  assert.equal(archiveReady(legacyRoot), false, "export must not activate or upgrade archives");
});

test("export guards disabled v2 and half-migrated state, and reports unverified backups", async (t) => {
  const root = tempRoot(t);
  markSqliteStoreReady(root);
  archiveFixture(root, { pending: false });
  const halfOut = join(dirname(root), "half-out");
  const half = exportSqliteToLegacyDir({ root, outDir: halfOut });
  assert.equal(half.ok, false, JSON.stringify(half));
  assert.equal(half.reason, "archive-migration-incomplete");
  assert.equal(existsSync(halfOut), false);

  const migrated = await migrateLegacyArchivesToSqlite(root);
  assert.equal(migrated.ok, true, JSON.stringify(migrated));

  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "0";
  try {
    const disabledOut = join(dirname(root), "disabled-out");
    const disabled = exportSqliteToLegacyDir({ root, outDir: disabledOut });
    assert.equal(disabled.ok, false, JSON.stringify(disabled));
    assert.equal(disabled.reason, "sqlite-disabled");
    assert.equal(existsSync(disabledOut), false);
  } finally {
    if (prev === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prev;
  }

  const incompleteBackup = join(root, "backups", "pre-sqlite-archives-incomplete");
  mkdirSync(incompleteBackup, { recursive: true });
  writeFileSync(join(incompleteBackup, "partial.bin"), "partial");
  const warnOut = join(dirname(root), "warn-out");
  const warned = exportSqliteToLegacyDir({ root, outDir: warnOut });
  assert.equal(warned.ok, true, JSON.stringify(warned));
  assert.ok(warned.warnings.some(w => w.backup === "pre-sqlite-archives-incomplete" && w.reason === "missing-manifest"), JSON.stringify(warned.warnings));

  const cliOut = join(dirname(root), "warn-cli-out");
  const cli = spawnSync(process.execPath, ["bin/export-sqlite-to-files.mjs", root, cliOut], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /警告/);
  assert.match(cli.stderr, /missing-manifest/);

  const validBackup = readdirSync(join(root, "backups")).find(name => name.startsWith("pre-sqlite-archives-") && name !== "pre-sqlite-archives-incomplete");
  const manifest = JSON.parse(readFileSync(join(root, "backups", validBackup, "manifest.json"), "utf8"));
  const victim = manifest[0];
  writeFileSync(join(root, "backups", validBackup, victim.rel), Buffer.concat([readFileSync(join(root, "backups", validBackup, victim.rel)), Buffer.from("tampered")]));
  const warned2 = exportSqliteToLegacyDir({ root, outDir: join(dirname(root), "warn-out-2") });
  assert.equal(warned2.ok, true, JSON.stringify(warned2));
  assert.ok(warned2.warnings.some(w => w.backup === validBackup && w.reason === "unverified" && w.file === victim.rel), JSON.stringify(warned2.warnings));

  writeFileSync(join(root, "sess-a", "cut-77-12345678.txt"), "leftover old file");
  const warned3 = exportSqliteToLegacyDir({ root, outDir: join(dirname(root), "warn-out-3") });
  assert.equal(warned3.ok, true, JSON.stringify(warned3));
  assert.ok(warned3.warnings.some(w => w.reason === "archive-cleanup-pending"), JSON.stringify(warned3.warnings));

  const rawHalf = join(dirname(root), "raw-half");
  mkdirSync(rawHalf);
  openSqliteStore(rawHalf);
  mkdirSync(join(rawHalf, "backups", "pre-sqlite-old"), { recursive: true });
  writeFileSync(join(rawHalf, "backups", "pre-sqlite-old", "manifest.json"), "[]");
  const rawHalfOut = join(dirname(root), "raw-half-out");
  const rawHalfRes = exportSqliteToLegacyDir({ root: rawHalf, outDir: rawHalfOut });
  assert.equal(rawHalfRes.ok, false, JSON.stringify(rawHalfRes));
  assert.equal(rawHalfRes.reason, "migration-incomplete");
  assert.equal(existsSync(rawHalfOut), false);
});

test("offline CLI initializes an empty root and takes over existing archives with a backup package", async (t) => {
  const root = tempRoot(t);
  execFileSync(process.execPath, ["bin/migrate-sqlite-archives.mjs", root], { cwd: process.cwd(), stdio: "pipe" });
  assert.equal(archiveReady(root), true);

  const second = join(dirname(root), "cli-archives");
  mkdirSync(second);
  archiveFixture(second);
  const out = execFileSync(process.execPath, ["bin/migrate-sqlite-archives.mjs", second], { cwd: process.cwd(), encoding: "utf8" });
  assert.match(out, /归档接管完成/);
  assert.match(out, /备份目录/);
  assert.equal(archiveReady(second), true);
});
