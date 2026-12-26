import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { captureOwnedToolResult, captureToolResult, PRUNE_MARKER } from "../raw.js";
import { join } from "node:path";
import test from "node:test";
import { listShadowEntries, readSessionRawPinSeq, rotateShadow } from "../shadow.js";
import { closeAllSqliteStores, contentSha256, markSqliteStoreReady, openSqliteStore, sqliteCaptureRaw, sqliteRawExists, sqliteReadRawByPath } from "../sqlite-store.js";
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
  prepare.mock.resetCalls();
  const reclaim = rotateShadow({ ...options, cap: 20 });
  assert.equal(prepare.mock.calls.filter(({ arguments: [sql] }) => /SELECT .*mtime_ms FROM raws/i.test(sql)).length, 1);
  assert.equal(reclaim.ok, true);
  assert.equal(reclaim.freed, 20);
  assert.equal(reclaim.used, 9);
  assert.equal(sqliteRawExists(keep.path), true);
  assert.equal(sqliteRawExists(drop.path), false);
});

test("SQLite capacity checks defer owner probes until cleanup or eviction and see in-place growth", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "sibling");
  const raw = captureToolResult({ dir, toolCallId: "pin", text: "abc" });
  assert.ok(raw.ok);
  const file = join(dir, "cut-123-12345678.txt");
  writeFileSync(file, "abc");
  writeFileSync(join(dir, "owner"), "123456");
  let probes = 0;
  const scan = (cap) => rotateShadow({ dir: root, sessionKey: "other", incomingBytes: 1, cap,
    alive(pid) { if (pid === 123456) probes++; return true; } });
  assert.equal(scan(20).used, 6);
  assert.equal(probes, 0);
  writeFileSync(file, "0123456789");
  assert.equal(scan(20).used, 13);
  assert.equal(scan(13).ok, false);
  assert.ok(probes > 0);
  assert.ok(sqliteRawExists(raw.path));
  assert.equal(readFileSync(file, "utf8"), "0123456789");
});

test("SQLite capacity scan still sweeps dead siblings and preserves live pending markers", (t) => {
  const { root } = runtime(t);
  const pending = join(root, "sibling", "cut-123-12345678.txt.pending");
  const dir = join(root, "sibling");
  assert.ok(captureToolResult({ dir, toolCallId: "pin", text: "abc" }).ok);
  writeFileSync(join(dir, "owner"), "123456");
  writeFileSync(pending, "1");
  for (const live of [true, false]) {
    const r = rotateShadow({ dir: root, sessionKey: "other", incomingBytes: 1, cap: 50,
      alive: pid => pid !== 123456 || live });
    assert.ok(r.ok);
    assert.equal(existsSync(pending), live);
  }
});

test("SQLite metadata-only reads verify bytes and reject pruned originals without decoding text twice", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "active");
  const text = "中文🙂".repeat(8192);
  const saved = captureToolResult({ dir, toolCallId: "large", text });
  assert.ok(saved.ok);
  const meta = sqliteReadRawByPath(saved.path);
  assert.ok(meta.ok);
  assert.equal("text" in meta, false);
  assert.equal(sqliteReadRawByPath(saved.path, { includeText: true }).text, text);
  const db = openSqliteStore(root);
  const update = db.prepare("UPDATE raws SET body = ?, bytes = ?, sha256 = ? WHERE tool_call_id = ?");
  const standalonePruned = `${text}\n${PRUNE_MARKER}\n`;
  for (const [body, hash] of [["损坏", saved.sha256], [standalonePruned, contentSha256(standalonePruned)]]) {
    update.run(Buffer.from(body), Buffer.byteLength(body), hash, "large");
    assert.equal(sqliteReadRawByPath(saved.path).reason, "hash-mismatch");
  }
  const quoted = `const doc = "${PRUNE_MARKER}";`;
  const savedQuoted = captureToolResult({ dir, toolCallId: "quoted-prune", text: quoted });
  assert.equal(savedQuoted.ok, true);
  assert.equal(sqliteReadRawByPath(savedQuoted.path, { includeText: true }).text, quoted);
});

test("empty SQLite store still reclaims files from dead sessions only", (t) => {
  const { root } = runtime(t);
  markSqliteStoreReady(root);
  const files = ["live", "dead"].map((key, i) => {
    const dir = join(root, key);
    mkdirSync(dir);
    writeFileSync(join(dir, "owner"), String(123456 + i));
    const file = join(dir, "cut-123-12345678.txt");
    writeFileSync(file, i ? "reclaim" : "keep");
    return file;
  });
  const result = rotateShadow({ dir: root, sessionKey: "other", incomingBytes: 1, cap: 8,
    alive: pid => pid !== 123457 });
  assert.equal(result.freed, 7);
  assert.equal(result.ok, true);
  assert.equal(readFileSync(files[0], "utf8"), "keep");
  assert.equal(existsSync(files[1]), false);
});

test("rotation counts live siblings without loading their raw names and rechecks ownership next time", (t) => {
  const { root } = runtime(t);
  const db = openSqliteStore(root);
  const dir = join(root, "sibling");
  const sibling = sqliteCaptureRaw({ dir, toolCallId: "busy", text: "12345678" });
  const current = sqliteCaptureRaw({ dir: join(root, "active"), toolCallId: "mine", text: "abcd" });
  const dead = sqliteCaptureRaw({ dir: join(root, "dead"), toolCallId: "old", text: "123456" });
  writeFileSync(join(dir, "owner"), "123456");
  writeFileSync(join(root, "active", "owner"), "123456");
  const prepare = db.prepare.bind(db);
  const listed = [];
  t.mock.method(db, "prepare", sql => {
    const statement = prepare(sql);
    if (/SELECT .*mtime_ms FROM raws/i.test(sql)) {
      const all = statement.all.bind(statement);
      t.mock.method(statement, "all", (...args) => {
        const rows = all(...args);
        listed.push(...rows.filter(row => row.name).map(row => row.dir));
        return rows;
      });
    }
    return statement;
  });
  const options = { dir: root, sessionKey: "active", incomingBytes: 1, cap: 16, protectPath: current.path };
  const first = rotateShadow({ ...options, alive: () => true });
  assert.equal(first.used, 12);
  assert.equal(first.freed, 6);
  assert.equal(sqliteRawExists(dead.path), false);
  assert.ok(sqliteRawExists(sibling.path));
  assert.equal(listed.length, 2);
  assert.equal(listed.some(path => path.endsWith("sibling")), false);
  const second = rotateShadow({ ...options, cap: 7, alive: () => false });
  assert.equal(second.freed, 8);
  assert.ok(sqliteRawExists(current.path));
});

test("protected SQLite bytes block futile eviction but allow exact fits and oversize reclamation", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "live");
  const live = sqliteCaptureRaw({ dir, toolCallId: "keep", text: "12345678" });
  writeFileSync(join(dir, "owner"), "123456");
  const save = id => sqliteCaptureRaw({ dir: join(root, "dead"), toolCallId: id, text: "old" });
  const dead = save("first");
  const scan = (cap, incomingBytes) => rotateShadow({ dir: root, sessionKey: "other", cap, incomingBytes, alive: () => true });
  const blocked = scan(8, 1);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.failed, false);
  assert.equal(blocked.used, 11);
  assert.equal(blocked.deleted, 0);
  assert.ok(sqliteRawExists(dead.path));
  assert.equal(scan(9, 1).ok, true);
  assert.equal(sqliteRawExists(dead.path), false);
  const next = save("next");
  assert.equal(scan(1, 2).freed, 3);
  assert.equal(sqliteRawExists(next.path), false);
  assert.ok(sqliteRawExists(live.path));
});

test("dead SQLite raw batches stop at low water and recheck revival before every delete", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "old");
  const db = openSqliteStore(root);
  for (let i = 0; i < 40; i++) assert.ok(sqliteCaptureRaw({ dir, toolCallId: String(i), text: "x" }).ok);
  writeFileSync(join(dir, "owner"), "123456");
  const exec = t.mock.method(db, "exec");
  const scan = alive => rotateShadow({ dir: root, sessionKey: "other", incomingBytes: 1, cap: 20, alive });
  const count = table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const partial = scan(pid => pid !== 123456 || count("raws") < 39);
  assert.equal(partial.deleted, 2);
  assert.equal(count("pins"), 38);
  exec.mock.resetCalls();
  const done = scan(pid => pid !== 123456);
  assert.equal(done.used, 15);
  assert.equal(done.deleted, 23);
  assert.equal(count("pins"), 15);
  const commits = exec.mock.calls.filter(call => call.arguments[0] === "COMMIT").length;
  assert.ok(commits > 1 && commits < done.deleted);
});

test("failed batched pin deletion rolls back raw rows and permits retry", (t) => {
  const { root } = runtime(t);
  const db = openSqliteStore(root);
  const dir = join(root, "old");
  for (const toolCallId of ["one", "two", "three"]) assert.ok(sqliteCaptureRaw({ dir, toolCallId, text: "x" }).ok);
  db.exec(`CREATE TEMP TRIGGER fail_second BEFORE DELETE ON pins WHEN (SELECT COUNT(*) FROM pins) = 2
    BEGIN SELECT RAISE(ABORT, 'pin failure'); END`);
  const scan = () => rotateShadow({ dir: root, sessionKey: "other", incomingBytes: 1, cap: 1 });
  assert.throws(scan, /pin failure/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM raws").get().n, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pins").get().n, 3);
  db.exec("DROP TRIGGER fail_second");
  assert.equal(scan().deleted, 3);
});

test("SQLite reclamation preserves order across sessions and intervening file backups", (t) => {
  const { root } = runtime(t);
  const db = openSqliteStore(root);
  const save = (key, toolCallId) => sqliteCaptureRaw({ dir: join(root, key), toolCallId, text: "x" });
  const first = save("a", "first");
  const second = save("b", "second");
  const last = save("a", "last");
  const backup = join(root, "a", "cut-123-12345678.txt");
  writeFileSync(backup, "x");
  db.exec(`UPDATE raws SET mtime_ms = CASE tool_call_id WHEN 'first' THEN 1 WHEN 'second' THEN 2 ELSE 4000000000000 END`);
  const result = rotateShadow({ dir: root, sessionKey: "other", incomingBytes: 1, cap: 3 });
  assert.equal(result.deleted, 3);
  assert.equal(sqliteRawExists(first.path), false);
  assert.equal(sqliteRawExists(second.path), false);
  assert.equal(existsSync(backup), false);
  assert.ok(sqliteRawExists(last.path));
});

test("shared SQLite scans observe another process growing and shrinking an archive in place", (t) => {
  const { root } = runtime(t);
  markSqliteStoreReady(root);
  writeFileSync(join(root, ".spine-rotation.shared"), "");
  const dir = join(root, "活跃 sibling");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "owner"), String(process.pid));
  const file = join(dir, `ingress-${"a".repeat(64)}.json`);
  writeFileSync(file, "abc");
  const scan = () => rotateShadow({ dir: root, sessionKey: "other", incomingBytes: 1, cap: 20 });
  assert.equal(scan().used, 3);
  for (const bytes of [30, 2]) {
    execFileSync(process.execPath, ["-e", "require('node:fs').truncateSync(process.argv[1], Number(process.argv[2]))", file, String(bytes)]);
    const result = scan();
    assert.equal(result.used, bytes);
    assert.equal(result.ok, bytes === 2);
    assert.equal(result.deleted, 0);
  }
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

test("warm capture reuses SQL but reads fresh pin floors and rejects overflow atomically", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "active");
  const db = openSqliteStore(root);
  const save = toolCallId => sqliteCaptureRaw({ dir, toolCallId, text: "original" });
  assert.ok(save("a").ok);
  db.exec("UPDATE pin_state SET floor_seq = 100");
  const prepare = t.mock.method(db, "prepare");
  assert.ok(save("a").existed);
  assert.equal(prepare.mock.calls.length, 0);
  assert.ok(save("b").ok);
  assert.equal(prepare.mock.calls.length, 1);
  assert.match(prepare.mock.calls[0].arguments[0], /^INSERT INTO raws/);
  assert.equal(readSessionRawPinSeq(dir), 102);
  assert.deepEqual(db.prepare("SELECT pin_seq FROM raws ORDER BY tool_call_id").all().map(row => row.pin_seq), [101, 102]);
  db.exec("UPDATE pin_state SET seq = 9007199254740991");
  assert.equal(save("c").ok, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM raws").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pins").get().n, 2);
  db.exec("UPDATE pin_state SET seq = 102");
  assert.ok(save("c").ok);
  assert.equal(readSessionRawPinSeq(dir), 103);
});

test("duplicate captures read bodies only for pruned input and keep the original pin semantics", (t) => {
  const { root } = runtime(t);
  const dir = join(root, "active");
  const input = { dir, toolCallId: "id", text: "original text" };
  const prepare = t.mock.method(openSqliteStore(root), "prepare");
  assert.ok(sqliteCaptureRaw(input).ok);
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
