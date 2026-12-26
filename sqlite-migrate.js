import { encodeBody, decodeBody } from "./sqlite-codec.js";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setImmediate as nextTick } from "node:timers";
import { archiveMaintenanceBusy, isLiveOtherSessionOwner, sessionDir } from "./shadow.js";
import { archiveEntries, archiveName, archivePut, archiveRead, archiveReady, activateArchives, finishArchiveMigration } from "./sqlite-archive.js";
import {
  BUSY_REASON, archivesComplete, completedRoot, sqliteRawName, canonicalSessionDir, contentSha256, hasLegacyData, legacySessionFiles,
  markSqliteStoreReady, openSqliteStore, sqliteBusy, sqliteDisabledByEnv, sqliteStoreReady, withSqliteTx,
  RAW_NAME_RE as RAW_RE, JOURNAL_RE, CURSOR_RE,
} from "./sqlite-store.js";

const running = new Map();
const warnedRoots = new Map();
// Permanent failures wait for restart. Busy migrations retry on a later hook.
const retryAfter = new Map();
const busyWarned = new Set();

function deferBusy(root, logger) {
  retryAfter.set(root, Date.now() + 1000);
  if (logger?.warn && !busyWarned.has(root)) {
    busyWarned.add(root);
    logger.warn("Live Compact SQLite 写锁忙，已保留迁移进度，稍后重试。");
  }
}

function clearBusy(root) {
  retryAfter.delete(root);
  busyWarned.delete(root);
}
let migrationOverrideForTests = null;

export function setSqliteMigrationRunnerForTests(fn) {
  migrationOverrideForTests = fn;
  retryAfter.clear();
  busyWarned.clear();
  warnedRoots.clear();
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; }
}

function hasActiveLegacyWriters(root) {
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "backups" || entry.name.startsWith(".")) continue;
    if (isLiveOtherSessionOwner(join(root, entry.name), processAlive)) return true;
  }
  for (const name of [".spine-rotation.owner"]) {
    try {
      const raw = readFileSync(join(root, name), "utf8");
      let pid = Number(raw.trim());
      try { pid = JSON.parse(raw).pid; } catch {}
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && processAlive(pid)) return true;
    } catch {}
  }
  return false;
}

function scanLegacyFiles(root) {
  const all = [];
  const raws = [];
  const sessions = [...legacySessionFiles(root)];
  for (const { dir, names } of sessions) {
    for (const name of names) {
      const abs = join(dir, name);
      all.push(abs);
      if (RAW_RE.test(name)) {
        raws.push({ abs, dir, name });
        all.push(abs + ".meta.json");
      }
    }
  }
  return { all, raws, sessions };
}

function writeViaTemp(target, data) {
  const tmp = target + ".tmp-" + process.pid;
  writeFileSync(tmp, data, { mode: 0o600 });
  copyFileSync(tmp, target);
  unlinkSync(tmp);
}

function copyVerifiedSource(src, dst) {
  const buf = readFileSync(src);
  mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
  writeViaTemp(dst, buf);
  return { bytes: buf.length, sha256: contentSha256(buf) };
}

function importPinsForDir(db, { dir: readDir, names }) {
  const dir = canonicalSessionDir(readDir);
  let seq = 0;
  let floorSeq = 0;
  const pins = new Map();
  const addPin = (name, s, floor = s) => {
    if (!RAW_RE.test(name) || !Number.isSafeInteger(s) || s < 1) return;
    if (s > seq) seq = s;
    if (Number.isSafeInteger(floor) && floor > floorSeq) floorSeq = floor;
    if (s > (pins.get(name) || 0)) pins.set(name, s);
  };
  if (names.includes(".spine-raw-pins.json")) {
    const parsed = JSON.parse(readFileSync(join(readDir, ".spine-raw-pins.json"), "utf8"));
    if (Number.isSafeInteger(parsed.seq)) seq = Math.max(seq, parsed.seq);
    if (Number.isSafeInteger(parsed.floorSeq)) floorSeq = Math.max(floorSeq, parsed.floorSeq);
    for (const [name, s] of Object.entries(parsed.pins || {})) addPin(name, s, parsed.floorSeq || 0);
  }
  for (const name of names) {
    if (!JOURNAL_RE.test(name)) continue;
    const parsed = JSON.parse(readFileSync(join(readDir, name), "utf8"));
    addPin(parsed.name, parsed.seq, parsed.floorSeq ?? parsed.seq);
  }
  if (seq > 0) floorSeq = Math.min(floorSeq, seq);
  if (seq > 0 || pins.size > 0) {
    db.prepare("INSERT INTO pin_state(dir, seq, floor_seq) VALUES (?, ?, ?) ON CONFLICT(dir) DO UPDATE SET seq = MAX(seq, excluded.seq), floor_seq = MAX(floor_seq, excluded.floor_seq)")
      .run(dir, seq, floorSeq);
    for (const [name, s] of pins) {
      db.prepare("INSERT INTO pins(dir, name, seq) VALUES (?, ?, ?) ON CONFLICT(dir, name) DO UPDATE SET seq = MAX(seq, excluded.seq)").run(dir, name, s);
    }
  }
}

function importCursors(db, root, sessions, files) {
  const pathFor = key => join(sessionDir(root, key), `spine-capture-${contentSha256(key)}.json`);
  // An interrupted attempt can already have imported the legacy value.
  const remove = db.prepare("DELETE FROM cursors WHERE key = ?");
  for (const { key } of db.prepare("SELECT key FROM cursors").all()) {
    if (files.has(pathFor(key))) remove.run(key);
  }
  const save = db.prepare("INSERT OR REPLACE INTO cursors(key, cursor, updated_ms) VALUES (?, ?, ?)");
  const valid = cursor => Number.isSafeInteger(cursor) && cursor >= 0;
  for (const { dir, names } of sessions) {
    for (const name of names) {
      if (name !== "spine-capture.json" && !CURSOR_RE.test(name)) continue;
      const file = join(dir, name);
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (name === "spine-capture.json") {
        // A dedicated cursor shadows the legacy value even after a reset or invalid write.
        for (const [key, cursor] of Object.entries(parsed?.sessions ?? {})) {
          if (key && valid(cursor) && !files.has(pathFor(key))) save.run(key, cursor, Date.now());
        }
      } else if (parsed?.v === 1 && typeof parsed.key === "string" && parsed.key &&
          file === pathFor(parsed.key) && valid(parsed.cursor)) {
        save.run(parsed.key, parsed.cursor, Date.now());
      }
    }
  }
}

async function runMigration(root) {
  root = resolve(root);
  if (sqliteDisabledByEnv()) return { ok: true, skipped: true };
  const db = openSqliteStore(root);
  if (!db) return { ok: false, reason: "sqlite-unavailable" };
  if (hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer" };

  const initial = scanLegacyFiles(root);
  if (!initial.all.length) {
    markSqliteStoreReady(root);
    return { ok: true, migrated: 0 };
  }

  let backupDir = "";
  let manifest = [];
  const currentHashes = new Map();
  for (const src of initial.all) currentHashes.set(src, contentSha256(readFileSync(src)));

  const backupsRoot = join(root, "backups");
  let candidates = [];
  try { candidates = readdirSync(backupsRoot).filter((n) => n.startsWith("pre-sqlite-")).sort().reverse(); } catch {}
  for (const name of candidates) {
    const candidateDir = join(backupsRoot, name);
    try {
      const saved = JSON.parse(readFileSync(join(candidateDir, "manifest.json"), "utf8"));
      if (!Array.isArray(saved)) continue;
      const byRel = new Map(saved.map((m) => [m.rel, m]));
      let usable = true;
      for (const [src, hash] of currentHashes) {
        const entry = byRel.get(relative(root, src));
        if (!entry || entry.sha256 !== hash) { usable = false; break; }
      }
      if (!usable) continue;
      backupDir = candidateDir;
      manifest = saved.map((m) => ({ ...m, src: join(root, m.rel), dst: join(candidateDir, m.rel) }));
      break;
    } catch {}
  }

  if (!backupDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid;
    backupDir = join(backupsRoot, "pre-sqlite-" + stamp);
    for (let i = 0; i < initial.all.length; i += 32) {
      for (const src of initial.all.slice(i, i + 32)) {
        const rel = relative(root, src);
        const dst = join(backupDir, rel);
        const info = copyVerifiedSource(src, dst);
        manifest.push({ rel, src, dst, bytes: info.bytes, sha256: info.sha256 });
      }
      await new Promise((r) => nextTick(r));
    }
    writeViaTemp(join(backupDir, "manifest.json"), JSON.stringify(manifest.map(({ rel, bytes, sha256 }) => ({ rel, bytes, sha256 }))));
  }

  for (let i = 0; i < manifest.length; i += 64) {
    for (const item of manifest.slice(i, i + 64)) {
      const buf = readFileSync(item.dst);
      if (buf.length !== item.bytes || contentSha256(buf) !== item.sha256) {
        return { ok: false, reason: "backup-verify-failed", file: item.rel };
      }
    }
    await new Promise((r) => nextTick(r));
  }

  withSqliteTx(db, () => {
    for (const session of initial.sessions) importPinsForDir(db, session);
    importCursors(db, root, initial.sessions, currentHashes);
  });


  for (let i = 0; i < initial.raws.length; i += 32) {
    const batch = initial.raws.slice(i, i + 32);
    withSqliteTx(db, () => {
      for (const item of batch) {
        const metaPath = item.abs + ".meta.json";
        let meta, metaJson;
        try {
          metaJson = readFileSync(metaPath, "utf8");
          meta = JSON.parse(metaJson);
        } catch {
          throw Object.assign(new Error("missing or unreadable meta"), { reason: "corrupt-source", file: item.abs });
        }
        const body = readFileSync(item.abs);
        const hash = contentSha256(body);
        if (typeof meta?.toolCallId !== "string" || !meta.toolCallId || sqliteRawName(meta.toolCallId) !== item.name || meta.sha256 !== hash || Number(meta.bytes) !== body.length) {
          throw Object.assign(new Error("body hash mismatch"), { reason: "corrupt-source", file: item.abs });
        }
        const dbDir = canonicalSessionDir(item.dir);
        const existing = db.prepare("SELECT sha256 FROM raws WHERE dir = ? AND name = ?").get(dbDir, item.name);
        if (existing) {
          if (existing.sha256 !== hash) throw Object.assign(new Error("sqlite raw conflict"), { reason: "conflict", file: item.abs });
        } else {
          db.prepare("INSERT INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .run(dbDir, item.name, meta.toolCallId, encodeBody(body), hash, body.length, metaJson, statSync(item.abs).mtimeMs);
        }
      }
    });
    await new Promise((r) => nextTick(r));
  }

  // Verify the persisted bytes, including rows reused after an interrupted import.
  const read = db.prepare("SELECT tool_call_id, body, sha256, bytes, meta_json FROM raws WHERE dir = ? AND name = ?");
  for (const [index, item] of initial.raws.entries()) {
    const row = read.get(canonicalSessionDir(item.dir), item.name);
    let body;
    try { if (row) body = decodeBody(row); } catch { return { ok: false, reason: "verify-failed" }; }
    if (!row || row.sha256 !== currentHashes.get(item.abs) || body?.length !== row.bytes ||
        contentSha256(body) !== row.sha256 || sqliteRawName(row.tool_call_id) !== item.name ||
        contentSha256(row.meta_json) !== currentHashes.get(item.abs + ".meta.json") ||
        JSON.parse(row.meta_json).toolCallId !== row.tool_call_id) {
      return { ok: false, reason: "verify-failed" };
    }
    if ((index + 1) % 32 === 0) await new Promise(r => nextTick(r));
  }
  if (hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer" };
  const latest = scanLegacyFiles(root);
  if (latest.all.length !== currentHashes.size || latest.all.some(src =>
    currentHashes.get(src) !== contentSha256(readFileSync(src)))) return { ok: false, reason: "source-changed" };

  markSqliteStoreReady(root);

  for (const item of manifest) {
    try {
      if (contentSha256(readFileSync(item.src)) === item.sha256) unlinkSync(item.src);
    } catch {}
  }
  return { ok: true, migrated: initial.raws.length, backupDir };
}

export function migrateLegacyToSqlite(root, { logger } = {}) {
  const canonical = resolve(root);
  if (migrationOverrideForTests) return Promise.resolve(migrationOverrideForTests(canonical));
  if (running.has(canonical)) return running.get(canonical);
  const deadline = retryAfter.get(canonical);
  if (Number.isFinite(deadline) && Date.now() < deadline) {
    return Promise.resolve({ ok: false, reason: BUSY_REASON });
  }
  const p = runMigration(canonical)
    .catch((error) => ({
      ok: false, reason: sqliteBusy(error) ? BUSY_REASON : error?.reason || "exception",
      message: error?.message || String(error),
    }))
    .then(result => {
      if (result.reason === BUSY_REASON) deferBusy(canonical, logger);
      else clearBusy(canonical);
      return result;
    })
    .finally(() => { running.delete(canonical); });
  running.set(canonical, p);
  return p;
}

export function sqliteMigrationHold(root, logger) {
  if (!root || sqliteDisabledByEnv()) return false;
  if (completedRoot(root)) return false;
  const canonical = resolve(root);
  try {
    const deadline = retryAfter.get(canonical);
    if (Number.isFinite(deadline) && Date.now() < deadline) return true;
    if (sqliteStoreReady(canonical)) { clearBusy(canonical); return false; }
    if (deadline === Infinity) return true;
    if (!hasLegacyData(canonical) && !running.has(canonical)) {
      markSqliteStoreReady(canonical);
      clearBusy(canonical);
      return false;
    }
  } catch (error) {
    if (sqliteBusy(error)) { deferBusy(canonical, logger); return true; }
    if (!warnedRoots.has(canonical)) {
      warnedRoots.set(canonical, true);
      const code = error?.errcode;
      const detail = Number.isInteger(code) ? `primary=${code & 255} code=${code}` : "初始化检查失败";
      logger?.warn?.(`Live Compact SQLite 不可用，已暂停压缩并保留上下文原文（${detail}）。`);
    }
    return true;
  }
  if (!running.has(canonical)) {
    void migrateLegacyToSqlite(canonical, { logger }).then((res) => {
      if (!res?.ok) {
        if (res.reason === BUSY_REASON) return;
        retryAfter.set(canonical, Infinity);
        const msg = "Live Compact 旧归档迁移未完成，压缩保持暂停（原因：" + (res?.reason || "unknown") + "），原始数据与备份均已保留，下次启动自动重试。";
        if (!warnedRoots.has(canonical)) {
          warnedRoots.set(canonical, true);
          logger?.warn?.(msg);
        }
      } else {
        logger?.info?.("Live Compact 旧归档已迁移至 SQLite，恢复压缩。迁移条数：" + (res.migrated || 0));
      }
    });
  }
  return true;
}

export function sqliteMigrationStatus(root) {
  const db = openSqliteStore(root);
  return {
    cursorFor: (key) => {
      const row = db.prepare("SELECT cursor FROM cursors WHERE key = ?").get(String(key));
      return row ? Number(row.cursor) : null;
    },
  };
}

// --- Explicit archive takeover -------------------------------------------------
// Raw migration above stays automatic (10.3.1 semantics: ready releases the raw
// hold). Archive/decision takeover is only ever performed by the explicit
// offline entry below; markSqliteStoreReady and archiveReady never activate it.

const ARCHIVE_BACKUP_PREFIX = "pre-sqlite-archives-";
const DECISIONS_REL = "spine-decisions.jsonl";
const archiveRunning = new Map();

function archiveError(reason, file, message) {
  return Object.assign(new Error(message || reason), { reason, ...(file ? { file } : {}) });
}

function isRecognizedArchiveName(name) {
  return archiveName(name);
}

function scanArchiveSources(root) {
  const sources = [];
  const visit = (dir, isRoot) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw archiveError("corrupt-source", relative(root, dir) || ".", "unreadable archive directory");
    }
    for (const entry of entries) {
      const name = entry.name;
      const isDecision = isRoot && name === DECISIONS_REL;
      if (!isDecision) {
        if (name === DECISIONS_REL) continue; // decisions belong to the root only
        if (!isRecognizedArchiveName(name)) continue; // unknown, raw-* and *.pending stay untouched
      }
      const abs = join(dir, name);
      let info;
      try { info = lstatSync(abs); } catch {
        throw archiveError("corrupt-source", relative(root, abs), "unreadable archive source");
      }
      // Never take over symlinks, hardlinks or non-regular objects hiding under
      // a recognized backup name; leave them for the operator to inspect.
      if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
        throw archiveError("unsafe-source", relative(root, abs), "unsafe archive source (symlink/hardlink/non-regular)");
      }
      sources.push({ abs, rel: relative(root, abs), name, kind: isDecision ? "decision" : "archive", size: info.size, mtimeMs: info.mtimeMs });
    }
  };
  visit(root, true);
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch (error) {
    if (error?.code !== "ENOENT") throw archiveError("corrupt-source", ".", "unreadable archive root");
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "backups" || entry.name.startsWith(".")) continue;
    visit(join(root, entry.name), false);
  }
  sources.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  return sources;
}

function snapshotArchiveSources(root) {
  const sources = scanArchiveSources(root);
  const entries = [];
  const byRel = new Map();
  for (const source of sources) {
    let body;
    try { body = readFileSync(source.abs); } catch {
      throw archiveError("corrupt-source", source.rel, "unreadable archive source");
    }
    const entry = { ...source, bytes: body.length, sha256: contentSha256(body) };
    entries.push(entry);
    byRel.set(source.rel, entry);
  }
  return { entries, byRel };
}

function archiveSourcesUnchanged(root, snapshot) {
  let current;
  try { current = scanArchiveSources(root); } catch { return false; }
  if (current.length !== snapshot.entries.length) return false;
  for (let i = 0; i < current.length; i++) {
    const now = current[i];
    const before = snapshot.entries[i];
    if (now.rel !== before.rel || now.size !== before.bytes) return false;
    let body;
    try { body = readFileSync(now.abs); } catch { return false; }
    if (body.length !== before.bytes || contentSha256(body) !== before.sha256) return false;
  }
  return true;
}

function readArchiveBuffer(abs) {
  const value = archiveRead(abs);
  if (value == null) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(value);
}

function selectArchiveBackup(root, snapshot) {
  const backupsRoot = join(root, "backups");
  let names = [];
  try { names = readdirSync(backupsRoot).filter(name => name.startsWith(ARCHIVE_BACKUP_PREFIX)).sort().reverse(); } catch {}
  for (const name of names) {
    const candidateDir = join(backupsRoot, name);
    try {
      const saved = JSON.parse(readFileSync(join(candidateDir, "manifest.json"), "utf8"));
      if (!Array.isArray(saved) || saved.length !== snapshot.entries.length) continue;
      const byRel = new Map(saved.map(item => [item?.rel, item]));
      if (byRel.size !== saved.length) continue;
      let usable = true;
      for (const [rel, entry] of snapshot.byRel) {
        const item = byRel.get(rel);
        if (!item || item.sha256 !== entry.sha256 || Number(item.bytes) !== entry.bytes) { usable = false; break; }
      }
      if (!usable) continue;
      return { dir: candidateDir, manifest: saved.map(item => ({ ...item, src: join(root, item.rel), dst: join(candidateDir, item.rel) })) };
    } catch {}
  }
  return null;
}

async function ensureArchiveBackup(root, snapshot) {
  const reused = selectArchiveBackup(root, snapshot);
  if (reused) return reused;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid;
  const backupDir = join(root, "backups", ARCHIVE_BACKUP_PREFIX + stamp);
  const manifest = [];
  for (let i = 0; i < snapshot.entries.length; i += 32) {
    for (const src of snapshot.entries.slice(i, i + 32)) {
      const dst = join(backupDir, src.rel);
      let info;
      try { info = copyVerifiedSource(src.abs, dst); } catch {
        if (!existsSync(src.abs)) throw archiveError("source-changed", src.rel);
        throw archiveError("backup-failed", src.rel);
      }
      if (info.bytes !== src.bytes || info.sha256 !== src.sha256) {
        throw archiveError("source-changed", src.rel);
      }
      manifest.push({ rel: src.rel, src: src.abs, dst, bytes: info.bytes, sha256: info.sha256 });
    }
    await new Promise(resolve => nextTick(resolve));
  }
  writeViaTemp(join(backupDir, "manifest.json"), JSON.stringify(manifest.map(({ rel, bytes, sha256 }) => ({ rel, bytes, sha256 }))));
  return { dir: backupDir, manifest };
}

async function verifyArchiveBackup(manifest) {
  for (let i = 0; i < manifest.length; i += 64) {
    for (const item of manifest.slice(i, i + 64)) {
      let body;
      try { body = readFileSync(item.dst); } catch { return { ok: false, file: item.rel }; }
      if (body.length !== item.bytes || contentSha256(body) !== item.sha256) return { ok: false, file: item.rel };
    }
    await new Promise(resolve => nextTick(resolve));
  }
  return { ok: true };
}

function importArchiveSource(source, body) {
  if (source.kind === "decision" && body.length === 0) return "empty";
  const existing = readArchiveBuffer(source.abs);
  if (existing !== null) {
    if (!existing.equals(body)) throw archiveError("conflict", source.rel);
    return "reused";
  }
  try {
    archivePut(source.abs, body, { mtimeMs: source.mtimeMs, exclusive: true });
    return "imported";
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const raced = readArchiveBuffer(source.abs);
    if (raced !== null && raced.equals(body)) return "reused";
    throw archiveError("conflict", source.rel);
  }
}

function canonicalArchivePath(abs) {
  try { return join(realpathSync(dirname(abs)), basename(abs)); } catch { return abs; }
}

function verifyImportedArchives(root, snapshot) {
  const expected = new Set();
  for (const source of snapshot.entries) {
    if (source.kind === "decision" && source.bytes === 0) continue;
    expected.add(canonicalArchivePath(source.abs));
  }
  for (const source of snapshot.entries) {
    let stored;
    try { stored = readArchiveBuffer(source.abs); } catch { return source.rel; }
    if (source.kind === "decision" && source.bytes === 0) {
      if (stored !== null && stored.length !== 0) return source.rel;
      continue;
    }
    if (stored === null || stored.length !== source.bytes || contentSha256(stored) !== source.sha256) return source.rel;
  }
  // Reverse check: no stale row from an earlier half-migration may survive
  // activation (including an old decision log when the current source is empty).
  let listed;
  try { listed = archiveEntries(root) || []; } catch { return "archive-entries-unreadable"; }
  const actual = new Map();
  for (const entry of listed) {
    const key = canonicalArchivePath(entry.path);
    if (actual.has(key)) return relative(root, key) || key;
    actual.set(key, entry);
  }
  for (const [key] of actual) {
    if (!expected.has(key)) return relative(root, key) || key;
  }
  for (const key of expected) {
    if (!actual.has(key)) return relative(root, key) || key;
  }
  return null;
}

function cleanupArchiveSources(root) {
  const sources = scanArchiveSources(root);
  let cleaned = 0;
  const failures = [];
  for (const source of sources) {
    let disk;
    try { disk = readFileSync(source.abs); } catch (error) {
      if (error?.code === "ENOENT") continue;
      failures.push({ rel: source.rel, reason: "unreadable" });
      continue;
    }
    let stored;
    try { stored = readArchiveBuffer(source.abs); } catch (error) {
      failures.push({ rel: source.rel, reason: error?.code || "unreadable-db" });
      continue;
    }
    let matches = false;
    if (source.kind === "decision") {
      // A new-version append may have grown the DB decision log after activation;
      // the old disk snapshot is safe to drop only while it remains an exact prefix.
      const expected = stored ?? Buffer.alloc(0);
      matches = disk.length <= expected.length && expected.subarray(0, disk.length).equals(disk);
    } else {
      matches = stored !== null && stored.equals(disk);
    }
    if (!matches) {
      failures.push({ rel: source.rel, reason: "db-mismatch" });
      continue;
    }
    try {
      unlinkSync(source.abs);
      cleaned += 1;
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      failures.push({ rel: source.rel, reason: "unlink-failed" });
    }
  }
  return { ok: failures.length === 0, cleaned, failures };
}

async function activateArchiveStore(root) {
  try {
    activateArchives(root);
  } catch (error) {
    if (sqliteBusy(error)) return { ok: false, reason: BUSY_REASON, message: error?.message || String(error) };
    return { ok: false, reason: "activation-failed", message: error?.message || String(error) };
  }
  let ready = false;
  try { ready = Boolean(archiveReady(root)); } catch (error) {
    if (sqliteBusy(error)) return { ok: false, reason: BUSY_REASON, message: error?.message || String(error) };
    return { ok: false, reason: "activation-failed", message: error?.message || String(error) };
  }
  return ready ? { ok: true } : { ok: false, reason: "activation-failed" };
}

async function runArchiveUpgrade(root, { logger } = {}) {
  if (sqliteDisabledByEnv()) return { ok: false, reason: "sqlite-disabled" };
  const existing = openSqliteStore(root,{create:false});
  if (existing && archivesComplete(existing)) return {ok:true, alreadyReady:true, complete:true, cleaned:0, migrated:0};
  if (archiveMaintenanceBusy(root) || hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer" };
  let ready;
  try {
    ready = Boolean(archiveReady(root));
  } catch (error) {
    if (sqliteBusy(error)) return { ok: false, reason: BUSY_REASON, message: error?.message || String(error) };
    return { ok: false, reason: "sqlite-unavailable", message: error?.message || String(error) };
  }
  if (ready) {
    // Already switched: finish only the cleanup interrupted by a crash. Never
    // import/append again and never delete a disk file whose bytes differ from DB.
    if (archiveMaintenanceBusy(root) || hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer" };
    const resumed = cleanupArchiveSources(root);
    if (!resumed.ok) {
      return { ok: false, reason: "cleanup-incomplete", alreadyReady: true, cleaned: resumed.cleaned, failures: resumed.failures };
    }
    return { ok: true, alreadyReady: true, resumed: true, migrated: 0, archiveCount: 0, decisionCount: 0, cleaned: resumed.cleaned, backupDir: "" };
  }

  // Raw readiness/10.3.1 automatic migration stays the first stage, but an
  // already-ready 10.3.1 library is never re-scanned for raw files here.
  let rawReady = false;
  try {
    rawReady = Boolean(sqliteStoreReady(root));
  } catch (error) {
    if (sqliteBusy(error)) return { ok: false, reason: BUSY_REASON, message: error?.message || String(error) };
    return { ok: false, reason: "sqlite-unavailable", message: error?.message || String(error) };
  }
  if (!rawReady) {
    const rawResult = await migrateLegacyToSqlite(root, { logger });
    if (!rawResult?.ok) return { ...rawResult, ok: false, stage: "raw" };
  }
  if (archiveMaintenanceBusy(root) || hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer" };

  const snapshot = snapshotArchiveSources(root);
  // Empty snapshots still need the reverse check: an interrupted import
  // may have left rows after the last legacy source disappeared.
  const backup = snapshot.entries.length ? await ensureArchiveBackup(root, snapshot) : {dir:"", manifest:[]};
  const verifiedBackup = await verifyArchiveBackup(backup.manifest);
  if (!verifiedBackup.ok) {
    return { ok: false, reason: "backup-verify-failed", file: verifiedBackup.file, backupDir: backup.dir };
  }
  if (archiveMaintenanceBusy(root) || hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer", backupDir: backup.dir };
  if (!archiveSourcesUnchanged(root, snapshot)) return { ok: false, reason: "source-changed", backupDir: backup.dir };

  try {
    for (let i = 0; i < snapshot.entries.length; i += 32) {
      for (const source of snapshot.entries.slice(i, i + 32)) {
        let body;
        try { body = readFileSync(source.abs); } catch {
          throw archiveError("source-changed", source.rel);
        }
        if (body.length !== source.bytes || contentSha256(body) !== source.sha256) {
          throw archiveError("source-changed", source.rel);
        }
        importArchiveSource(source, body);
      }
      await new Promise(resolve => nextTick(resolve));
    }
  } catch (error) {
    if (error && typeof error === "object") error.backupDir = backup.dir;
    throw error;
  }

  const failedFile = verifyImportedArchives(root, snapshot);
  if (failedFile) return { ok: false, reason: "verify-failed", file: failedFile, backupDir: backup.dir };
  if (archiveMaintenanceBusy(root) || hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer", backupDir: backup.dir };
  if (!archiveSourcesUnchanged(root, snapshot)) return { ok: false, reason: "source-changed", backupDir: backup.dir };

  const activated = await activateArchiveStore(root);
  if (!activated.ok) return { ...activated, backupDir: backup.dir };

  // Only now that the database is both verified and authoritative may sources go.
  const cleaned = cleanupArchiveSources(root);
  const archiveCount = snapshot.entries.filter(item => item.kind === "archive").length;
  const decisionCount = snapshot.entries.length - archiveCount;
  if (!cleaned.ok) {
    return { ok: false, reason: "cleanup-incomplete", backupDir: backup.dir, cleaned: cleaned.cleaned,
      failures: cleaned.failures, archiveCount, decisionCount, migrated: snapshot.entries.length };
  }
  return { ok: true, migrated: snapshot.entries.length, archiveCount, decisionCount, cleaned: cleaned.cleaned,
    backupDir: backup.dir, activated: true };
}

export function migrateLegacyArchivesToSqlite(root, { logger } = {}) {
  if (!root) return Promise.resolve({ ok: false, reason: "missing-path" });
  const canonical = resolve(root);
  if (archiveRunning.has(canonical)) return archiveRunning.get(canonical);
  const p = runArchiveUpgrade(canonical, { logger })
    .then(result => {
      if (!result.ok || result.complete) return result;
      if (archiveMaintenanceBusy(canonical) || hasActiveLegacyWriters(canonical)) return {ok:false, reason:"active-writer"};
      if (scanArchiveSources(canonical).length) return {ok:false, reason:"cleanup-incomplete"};
      finishArchiveMigration(canonical);
      return {...result, complete:true};
    })
    .catch((error) => {
      if (error?.reason) {
        return { ok: false, reason: error.reason, ...(error.file ? { file: error.file } : {}),
          ...(error.backupDir ? { backupDir: error.backupDir } : {}), ...(error.message ? { message: error.message } : {}) };
      }
      if (sqliteBusy(error)) return { ok: false, reason: BUSY_REASON, message: error?.message || String(error) };
      return { ok: false, reason: "exception", message: error?.message || String(error) };
    })
    .finally(() => { archiveRunning.delete(canonical); });
  archiveRunning.set(canonical, p);
  return p;
}
