import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { captureOwnedToolResult, captureToolResult, PRUNE_MARKER } from "../raw.js";
import { join } from "node:path";
import test from "node:test";
import { listShadowEntries, readSessionRawPinSeq, rotateShadow } from "../shadow.js";
import { closeAllSqliteStores, openSqliteStore, sqliteCaptureRaw, sqliteRawExists, sqliteReadRawByPath } from "../sqlite-store.js";
import { runtime } from "./helpers/runtime.mjs";

test("file mode still sweeps orphan markers after an incomplete measurement", (t) => {
  const { root } = runtime(t);
  const old = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "0";
  t.after(() => { if (old === undefined) delete process.env.SPINE_SQLITE; else process.env.SPINE_SQLITE = old; });
  const dir = join(root, "active");
  mkdirSync(dir);
  const pending = join(dir, "cut-123-12345678.txt.pending");
  const backup = join(dir, "cut-456-12345678.txt");
  writeFileSync(pending, "1");
  writeFileSync(backup, "keep");
  const r = rotateShadow({ dir: root, sessionKey: "active", cap: 1, incomingBytes: 2, stat() { throw new Error("unreadable"); } });
  assert.equal(r.reason, "scan-incomplete");
  assert.equal(readFileSync(backup, "utf8"), "keep");
  assert.equal(existsSync(pending), false);
  assert.equal(existsSync(join(root, "spine.sqlite")), false);
});

test("capacity counts SQLite bytes without listing raws until reclamation", (t) => {
  const { root } = runtime(t);
  const db = openSqliteStore(root);
  const dir = join(root, "active");
  const keep = sqliteCaptureRaw({ dir, toolCallId: "keep", text: "中文" });
  const drop = sqliteCaptureRaw({ dir: join(root, "dead"), toolCallId: "drop", text: "x".repeat(20) });
  writeFileSync(join(dir, "spine-decisions.jsonl"), "abc");
  const options = { dir: root, sessionKey: "active", incomingBytes: 1, protectPaths: [keep.path, join(dir, "spine-decisions.jsonl")] };
  const orphan = join(root, "orphan");
  sqliteCaptureRaw({ dir: orphan, toolCallId: "missing", text: "ignore" });
  rmdirSync(orphan);
  const prepare = t.mock.method(db, "prepare");
  const fits = rotateShadow({ ...options, cap: 30 });
  assert.equal(fits.ok, true);
  assert.equal(fits.used, 29);
  assert.equal(prepare.mock.calls.some(({ arguments: [sql] }) => /SELECT .*mtime_ms FROM raws/i.test(sql)), false);
  assert.equal(prepare.mock.calls.filter(({ arguments: [sql] }) => /SUM\(bytes\)/i.test(sql)).length, 1);
  assert.equal(listShadowEntries(root).length, 3);
  const reclaim = rotateShadow({ ...options, cap: 20 });
  assert.equal(reclaim.ok, true);
  assert.equal(reclaim.freed, 20);
  assert.equal(reclaim.used, 9);
  assert.equal(sqliteRawExists(keep.path), true);
  assert.equal(sqliteRawExists(drop.path), false);
});

test("zero-byte raws still participate in oversize rotation", (t) => {
  const { root } = runtime(t);
  const saved = sqliteCaptureRaw({ dir: join(root, "active"), toolCallId: "empty", text: "" });
  assert.equal(saved.ok, true);
  const result = rotateShadow({ dir: root, sessionKey: "active", cap: 1, incomingBytes: 2 });
  assert.equal(result.deleted, 1);
  assert.equal(sqliteRawExists(saved.path), false);
});

test("incomplete scans refuse eviction and a retry respects the pin cursor", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "active");
  const saved = sqliteCaptureRaw({ dir, toolCallId: "pinned", text: "must survive" });
  const options = { dir: root, sessionKey: "active", cap: 3, incomingBytes: 1, protectCurrentRawAfterSeq: 0 };
  const failed = rotateShadow({ ...options, readdir() { throw new Error("scan failed"); } });
  assert.equal(failed.reason, "scan-incomplete");
  assert.equal(rotateShadow(options).ok, false);
  assert.equal(sqliteRawExists(saved.path), true);
});

test("reading a cursor skips pin details", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "active");
  const db = openSqliteStore(root);
  assert.equal(readSessionRawPinSeq(dir), 0);
  assert.ok(sqliteCaptureRaw({ dir, toolCallId: "id", text: "original" }).ok);
  const prepare = t.mock.method(db, "prepare");
  assert.equal(readSessionRawPinSeq(dir), 1);
  assert.equal(prepare.mock.calls.some(({ arguments: [sql] }) => /FROM pins\b/i.test(sql)), false);
});

test("duplicate captures read bodies only for pruned input and keep the original pin semantics", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "active");
  const input = { dir, toolCallId: "id", text: "original text" };
  assert.ok(sqliteCaptureRaw(input).ok);
  const prepare = t.mock.method(openSqliteStore(root), "prepare");
  assert.ok(sqliteCaptureRaw(input).existed);
  assert.equal(sqliteCaptureRaw({ ...input, text: "different" }).reason, "duplicate-tool-call-id");
  assert.equal(prepare.mock.calls.some(({ arguments: [sql] }) => /SELECT .*body.* FROM raws/i.test(sql)), false);
  const marker = "[... tool result middle pruned ...]";
  assert.ok(sqliteCaptureRaw({ ...input, text: "original\n" + marker }).existed);
  assert.equal(sqliteCaptureRaw({ ...input, text: "wrong" + marker }).reason, "duplicate-tool-call-id");
  assert.equal(readSessionRawPinSeq(dir), 3);
});

test("cold pruned replay checks both ends and provenance before pinning", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "cold");
  const input = { dir, toolCallId: "cold", text: "开头中间结尾" };
  assert.ok(captureOwnedToolResult(input).ok);
  closeAllSqliteStores();
  const replay = (text, allowPruned) => captureOwnedToolResult({ ...input, text, allowPruned });
  const valid = `开头\n${PRUNE_MARKER}\n结尾`;
  assert.ok(replay(valid).existed);
  assert.equal(replay(`开头${PRUNE_MARKER}错误`).reason, "duplicate-tool-call-id");
  assert.equal(replay(`开头中间${PRUNE_MARKER}中间结尾`).reason, "duplicate-tool-call-id");
  assert.equal(replay(valid, () => "contradicted").reason, "duplicate-tool-call-id");
  assert.equal(readSessionRawPinSeq(dir), 2);
  assert.ok(replay(PRUNE_MARKER, (record) => record.ok ? "matched" : "contradicted").existed);
  assert.equal(readSessionRawPinSeq(dir), 3);
});

test("owned SQLite sessions survive each other’s rotations before any cuts", (t) => {
  const { root } = runtime(t);
  const saved = ["a", "b"].map(key => captureOwnedToolResult({ dir: join(root, key), toolCallId: key, text: "active" }));
  for (const [i, sessionKey] of ["a", "b"].entries()) {
    assert.ok(saved[i].ok);
    const r = rotateShadow({ dir: root, sessionKey, protectPath: saved[i].path, cap: 10, incomingBytes: 1 });
    assert.equal(r.deleted, 0);
    assert.equal(r.ok, false);
    assert.ok(saved.every(row => sqliteRawExists(row.path)));
  }
});

test("unavailable SQLite refuses rotation before deleting files", (t) => {
  const { root } = runtime(t);
  mkdirSync(join(root, "spine.sqlite"));
  const path = join(root, "spine-decisions.jsonl");
  writeFileSync(path, "keep");
  const r = rotateShadow({ dir: root, sessionKey: "a", cap: 2, incomingBytes: 1 });
  assert.equal(r.reason, "scan-incomplete");
  assert.equal(readFileSync(path, "utf8"), "keep");
});

test("failed eviction detail query refuses the entire rotation", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "dead");
  const saved = captureToolResult({ dir, toolCallId: "keep", text: "原文" });
  const db = openSqliteStore(root);
  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", sql => {
    if (/SELECT .*mtime_ms FROM raws/i.test(sql)) throw new Error("read failure");
    return prepare(sql);
  });
  const r = rotateShadow({ dir: root, sessionKey: "other", cap: 2, incomingBytes: 1 });
  assert.equal(r.reason, "scan-incomplete");
  assert.equal(r.deleted, 0);
  assert.ok(sqliteRawExists(saved.path));
});

test("dedicated root counts only committed new SQLite bytes", (t) => {
  const { root } = runtime(t);
  const prev = process.env.SPINE_SHADOW_SINGLE_PROCESS;
  process.env.SPINE_SHADOW_SINGLE_PROCESS = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.SPINE_SHADOW_SINGLE_PROCESS;
    else process.env.SPINE_SHADOW_SINGLE_PROCESS = prev;
  });
  const input = { dir: join(root, "a"), toolCallId: "first", text: "中文" };
  const scan = () => rotateShadow({ dir: root, sessionKey: "a", cap: 100, incomingBytes: 1 });
  assert.ok(captureToolResult(input).ok);
  assert.equal(scan().used, 6);
  assert.ok(scan().estimated);
  const next = { ...input, toolCallId: "next" };
  assert.ok(captureToolResult(next).ok);
  assert.equal(scan().used, 12);
  assert.ok(captureToolResult(next).existed);
  assert.equal(scan().used, 12);
  const db = openSqliteStore(root);
  db.exec("CREATE TEMP TRIGGER fail_pin BEFORE INSERT ON pins BEGIN SELECT RAISE(ABORT, 'rollback'); END");
  assert.equal(captureToolResult({ ...input, toolCallId: "rollback" }).ok, false);
  assert.equal(scan().used, 12);
  assert.equal(db.prepare("SELECT SUM(bytes) AS n FROM raws").get().n, 12);
});

test("opening a pre-index database preserves raw content and pins", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "old");
  const saved = captureToolResult({ dir, toolCallId: "old", text: "原文", pathLabel: "label" });
  openSqliteStore(root).exec("DROP INDEX idx_raws_usage");
  closeAllSqliteStores();
  assert.equal(readSessionRawPinSeq(dir), 1);
  const row = sqliteReadRawByPath(saved.path, { includeText: true });
  assert.equal(row.text, "原文");
  assert.equal(row.label, "label");
  assert.equal(row.sha256, saved.sha256);
  assert.ok(openSqliteStore(root).prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_raws_usage'").get());
});
