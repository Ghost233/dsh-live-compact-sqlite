import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { setImmediate as nextTick } from "node:timers";
import { isLiveOtherSessionOwner } from "./shadow.js";
import { canonicalSessionDir, contentSha256, hasLegacyRawFiles, markSqliteStoreReady, openSqliteStore, sqliteDisabledByEnv, withSqliteTx } from "./sqlite-store.js";

const RAW_RE = /^raw-[0-9a-f]{16}\.txt$/;
const JOURNAL_RE = /^\.spine-raw-pin-(\d+)-[0-9a-f]{16}\.json$/;
const CURSOR_RE = /^spine-capture-[0-9a-f]{64}\.json$/;
const running = new Map();
const warnedRoots = new Map();
const failedRoots = new Set();
let migrationOverrideForTests = null;

export function setSqliteMigrationRunnerForTests(fn) {
  migrationOverrideForTests = fn;
  failedRoots.clear();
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

function listSessionDirs(root) {
  const dirs = [root];
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch {}
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== "backups" && !entry.name.startsWith(".")) dirs.push(join(root, entry.name));
  }
  return dirs;
}

function scanLegacyFiles(root) {
  const all = [];
  const raws = [];
  for (const dir of listSessionDirs(root)) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const abs = join(dir, name);
      if (RAW_RE.test(name)) {
        all.push(abs);
        raws.push({ abs, dir, name });
      } else if (name === RAW_RE.exec(name)?.[0] || name.endsWith(".txt.meta.json") && RAW_RE.test(name.slice(0, -10))) {
        all.push(abs);
      } else if (name === ".spine-raw-pins.json" || JOURNAL_RE.test(name) || CURSOR_RE.test(name) || (dir === root && name === "spine-capture.json")) {
        all.push(abs);
      }
    }
  }
  return { all, raws };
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

function importPinsForDir(db, readDir) {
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
  try {
    const parsed = JSON.parse(readFileSync(join(readDir, ".spine-raw-pins.json"), "utf8"));
    if (Number.isSafeInteger(parsed.seq)) seq = Math.max(seq, parsed.seq);
    if (Number.isSafeInteger(parsed.floorSeq)) floorSeq = Math.max(floorSeq, parsed.floorSeq);
    for (const [name, s] of Object.entries(parsed.pins || {})) addPin(name, s, parsed.floorSeq || 0);
  } catch {}
  let names = [];
  try { names = readdirSync(readDir); } catch {}
  for (const name of names) {
    if (!JOURNAL_RE.test(name)) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(readDir, name), "utf8"));
      addPin(parsed.name, parsed.seq, parsed.floorSeq ?? parsed.seq);
    } catch {}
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

function importCursors(db, root) {
  const mergeCursor = (key, cursor) => {
    if (typeof key !== "string" || !key || !Number.isSafeInteger(cursor) || cursor < 0) return;
    db.prepare("INSERT INTO cursors(key, cursor, updated_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET cursor = MAX(cursor, excluded.cursor)")
      .run(key, cursor, Date.now());
  };
  for (const dir of listSessionDirs(root)) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!CURSOR_RE.test(name)) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
        mergeCursor(parsed.key, parsed.cursor);
      } catch {}
    }
  }
  try {
    const legacy = JSON.parse(readFileSync(join(root, "spine-capture.json"), "utf8"));
    for (const [key, cursor] of Object.entries(legacy?.sessions || {})) mergeCursor(key, cursor);
  } catch {}
}

async function runMigration(root) {
  root = resolve(root);
  if (sqliteDisabledByEnv()) return { ok: true, skipped: true };
  const db = openSqliteStore(root);
  if (!db) return { ok: false, reason: "sqlite-unavailable" };
  if (hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer" };

  const initial = scanLegacyFiles(root);
  if (initial.raws.length === 0) {
    withSqliteTx(db, () => { importCursors(db, root); });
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
    for (const dir of listSessionDirs(root)) importPinsForDir(db, dir);
    importCursors(db, root);
  });

  const insertedKeys = [];
  for (let i = 0; i < initial.raws.length; i += 32) {
    const batch = initial.raws.slice(i, i + 32);
    withSqliteTx(db, () => {
      for (const item of batch) {
        const metaPath = item.abs + ".meta.json";
        let meta;
        try { meta = JSON.parse(readFileSync(metaPath, "utf8")); } catch {
          throw Object.assign(new Error("missing or unreadable meta"), { reason: "corrupt-source", file: item.abs });
        }
        const body = readFileSync(item.abs);
        const hash = contentSha256(body);
        if (meta?.toolCallId !== undefined && meta.sha256 !== hash || Number(meta.bytes) !== body.length) {
          throw Object.assign(new Error("body hash mismatch"), { reason: "corrupt-source", file: item.abs });
        }
        const dbDir = canonicalSessionDir(item.dir);
        const existing = db.prepare("SELECT sha256 FROM raws WHERE dir = ? AND name = ?").get(dbDir, item.name);
        if (existing) {
          if (existing.sha256 !== hash) throw Object.assign(new Error("sqlite raw conflict"), { reason: "conflict", file: item.abs });
        } else {
          db.prepare("INSERT INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .run(dbDir, item.name, meta.toolCallId, body, hash, body.length, readFileSync(metaPath, "utf8"), Date.now());
          insertedKeys.push({ dir: dbDir, name: item.name, sha256: hash, bytes: body.length });
        }
      }
    });
    await new Promise((r) => nextTick(r));
  }

  for (const item of insertedKeys) {
    const row = db.prepare("SELECT sha256, bytes FROM raws WHERE dir = ? AND name = ?").get(item.dir, item.name);
    if (!row || row.sha256 !== item.sha256 || Number(row.bytes) !== item.bytes) {
      return { ok: false, reason: "verify-failed" };
    }
  }

  if (hasActiveLegacyWriters(root)) return { ok: false, reason: "active-writer" };
  const latest = scanLegacyFiles(root);
  if (latest.raws.length !== initial.raws.length) return { ok: false, reason: "source-changed" };
  for (const item of latest.raws) {
    const entry = manifest.find((m) => m.src === item.abs);
    if (!entry || contentSha256(readFileSync(item.abs)) !== entry.sha256) return { ok: false, reason: "source-changed" };
  }

  markSqliteStoreReady(root);

  for (const item of manifest) {
    try {
      if (contentSha256(readFileSync(item.src)) === item.sha256) unlinkSync(item.src);
    } catch {}
  }
  for (const dir of listSessionDirs(root)) {
    if (dir === root) continue;
    try { rmdirSync(dir); } catch {}
  }

  return { ok: true, migrated: initial.raws.length, backupDir };
}

export function migrateLegacyToSqlite(root, { logger } = {}) {
  const canonical = resolve(root);
  if (migrationOverrideForTests) return Promise.resolve(migrationOverrideForTests(canonical));
  if (running.has(canonical)) return running.get(canonical);
  const p = runMigration(canonical)
    .catch((error) => ({ ok: false, reason: error?.reason || "exception", message: error?.message || String(error) }))
    .finally(() => { running.delete(canonical); });
  running.set(canonical, p);
  return p;
}

export function sqliteMigrationHold(root, logger) {
  if (!root || sqliteDisabledByEnv()) return false;
  const canonical = resolve(root);
  try {
    openSqliteStore(canonical);
  } catch (error) {
    if (!warnedRoots.has(canonical)) {
      warnedRoots.set(canonical, true);
      logger?.warn?.("Live Compact SQLite 不可用，已暂停压缩并保留上下文原文：" + (error?.message || String(error)));
    }
    return true;
  }
  const row = openSqliteStore(canonical).prepare("SELECT value FROM meta_kv WHERE key = 'ready'").get();
  if (row?.value === "1") return false;
  if (!hasLegacyRawFiles(canonical) && !running.has(canonical)) {
    markSqliteStoreReady(canonical);
    return false;
  }
  if (failedRoots.has(canonical)) return true;
  if (!running.has(canonical)) {
    void migrateLegacyToSqlite(canonical).then((res) => {
      if (!res?.ok) {
        failedRoots.add(canonical);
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
