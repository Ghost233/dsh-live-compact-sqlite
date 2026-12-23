import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { setImmediate as nextTick } from "node:timers";
import { isLiveOtherSessionOwner, sessionDir } from "./shadow.js";
import {
  BUSY_REASON, sqliteRawName, canonicalSessionDir, contentSha256, hasLegacyData, legacySessionFiles,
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
            .run(dbDir, item.name, meta.toolCallId, body, hash, body.length, metaJson, statSync(item.abs).mtimeMs);
        }
      }
    });
    await new Promise((r) => nextTick(r));
  }

  // Verify the persisted bytes, including rows reused after an interrupted import.
  const read = db.prepare("SELECT tool_call_id, body, sha256, bytes, meta_json FROM raws WHERE dir = ? AND name = ?");
  for (const [index, item] of initial.raws.entries()) {
    const row = read.get(canonicalSessionDir(item.dir), item.name);
    if (!row || row.sha256 !== currentHashes.get(item.abs) || row.body?.length !== row.bytes ||
        contentSha256(row.body) !== row.sha256 || sqliteRawName(row.tool_call_id) !== item.name ||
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
