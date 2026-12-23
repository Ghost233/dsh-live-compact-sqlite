import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PRUNE_MARKER, prunedTextContradictsOriginal } from "./raw-prune.js";

const SQLITE_FILE = "spine.sqlite";
const RAW_NAME_RE = /^raw-[0-9a-f]{16}\.txt$/;
const SCHEMA_VERSION = "1";
// Both exclusive-root fast paths need a fresh scan after inserts or loss of access.
export let sqliteUsageVersion = 0;
const connections = new Map();
const unavailableRoots = new Set();

export function contentSha256(data) {
  return createHash("sha256").update(typeof data === "string" ? Buffer.from(data, "utf8") : data).digest("hex");
}

export function sqliteRawName(toolCallId) {
  return `raw-${contentSha256(String(toolCallId)).slice(0, 16)}.txt`;
}

export function sqliteDisabledByEnv(env = process.env) {
  return env.SPINE_SQLITE === "0";
}

function canonDir(dir) {
  const abs = resolve(dir);
  try { return realpathSync(abs); } catch { return abs; }
}

export function sqliteDbPath(root) {
  return join(canonDir(root), SQLITE_FILE);
}

export const JOURNAL_RE = /^\.spine-raw-pin-(\d+)-[0-9a-f]{16}\.json$/;
export const CURSOR_RE = /^spine-capture-[0-9a-f]{64}\.json$/;

// Probe and import the same legacy files. Stop after the first match on startup.
export function* legacySessionFiles(root) {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name !== "backups" && !e.name.startsWith("."))
    .map(e => join(root, e.name));
  for (const dir of [root, ...dirs]) {
    const names = readdirSync(dir).filter(name => RAW_NAME_RE.test(name) || JOURNAL_RE.test(name) ||
      CURSOR_RE.test(name) || name === ".spine-raw-pins.json" || (dir === root && name === "spine-capture.json"));
    if (names.length) yield { dir, names };
  }
}

export function hasLegacyData(root) {
  return !legacySessionFiles(root).next().done;
}

export function openSqliteStore(root, { create = true } = {}) {
  if (!root) return null;
  const canonical = canonDir(root);
  const cached = connections.get(canonical);
  if (cached) return cached.db;
  if (!create && !existsSync(sqliteDbPath(canonical))) return null;
  if (create) mkdirSync(canonical, { recursive: true, mode: 0o700 });
  // Lazy-load node:sqlite so file-backend mode never initializes it (Node 22 prints an ExperimentalWarning to stderr).
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(sqliteDbPath(canonical));
  db.exec("PRAGMA busy_timeout = 2000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA cache_size = -16384");
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS raws (
      dir TEXT NOT NULL, name TEXT NOT NULL, tool_call_id TEXT NOT NULL,
      body BLOB NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
      meta_json TEXT NOT NULL, mtime_ms INTEGER NOT NULL, pin_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (dir, name)
    );
    CREATE INDEX IF NOT EXISTS idx_raws_tool ON raws(dir, tool_call_id);
    CREATE INDEX IF NOT EXISTS idx_raws_mtime ON raws(mtime_ms);
    CREATE INDEX IF NOT EXISTS idx_raws_usage ON raws(dir, bytes);
    CREATE TABLE IF NOT EXISTS pin_state (dir TEXT PRIMARY KEY, seq INTEGER NOT NULL, floor_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS pins (dir TEXT NOT NULL, name TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (dir, name));
    CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, cursor INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
  `);
  const versionRow = db.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get();
  if (versionRow && versionRow.value !== SCHEMA_VERSION) {
    db.close();
    throw new Error("unsupported sqlite schema version: " + versionRow.value);
  }
  db.prepare("INSERT OR IGNORE INTO meta_kv(key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
  connections.set(canonical, { db });
  return db;
}

export function markSqliteStoreReady(root) {
  const canonical = canonDir(root);
  const db = openSqliteStore(canonical);
  db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES ('ready', '1')").run();
  confirmSqliteReady(canonical);
}

function confirmSqliteReady(canonical) {
  if (unavailableRoots.delete(canonical)) sqliteUsageVersion++;
  const entry = connections.get(canonical);
  if (entry) entry.ready = true;
}

export function closeAllSqliteStores() {
  for (const entry of connections.values()) {
    try { entry.db.close(); } catch {}
  }
  connections.clear();
}

function dbForDir(dir) {
  if (!dir) return null;
  return openSqliteStore(dirname(canonDir(dir)));
}

function canonSessionDir(dir) {
  return join(canonDir(dirname(dir)), basename(dir));
}

export const canonicalSessionDir = canonSessionDir;
export { RAW_NAME_RE };

export function isSqliteUnavailableDir(dir) {
  if (!dir || sqliteDisabledByEnv()) return false;
  try { return unavailableRoots.has(canonDir(dirname(resolve(dir)))); } catch { return false; }
}

export function sqliteStoreReady(root) {
  const canonical = canonDir(root);
  try {
    const db = openSqliteStore(canonical);
    const ready = db.prepare("SELECT value FROM meta_kv WHERE key = 'ready'").get()?.value === "1";
    if (ready) confirmSqliteReady(canonical);
    return ready;
  } catch (error) {
    markSqliteUnavailable(canonical);
    throw error;
  }
}

function markSqliteUnavailable(root) {
  if (!unavailableRoots.has(root)) sqliteUsageVersion++;
  unavailableRoots.add(root);
}

export function isSqliteManagedDir(dir) {
  if (!dir || sqliteDisabledByEnv()) return false;
  if (isSqliteUnavailableDir(dir)) return false;
  const resolved = canonSessionDir(dir);
  const root = resolve(dirname(resolved));
  if (root === resolved) return false;
  try {
    if (connections.get(canonDir(root))?.ready || sqliteStoreReady(root)) return true;
    if (hasLegacyData(root)) return false;
    markSqliteStoreReady(root);
    return true;
  } catch {
    markSqliteUnavailable(canonDir(root));
    return false;
  }
}

export function isSqliteRawPath(path) {
  if (!path) return false;
  const name = basename(path);
  if (!RAW_NAME_RE.test(name)) return false;
  return isSqliteManagedDir(dirname(path));
}

export function withSqliteTx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function bumpPinInTx(db, dir, name) {
  const state = db.prepare("SELECT seq, floor_seq FROM pin_state WHERE dir = ?").get(dir);
  const nextSeq = Math.max(Number(state?.seq || 0), Number(state?.floor_seq || 0)) + 1;
  if (!Number.isSafeInteger(nextSeq)) throw new Error("spine: sqlite raw pin sequence overflow");
  db.prepare("INSERT INTO pin_state(dir, seq, floor_seq) VALUES (?, ?, 0) ON CONFLICT(dir) DO UPDATE SET seq = excluded.seq").run(dir, nextSeq);
  db.prepare("INSERT INTO pins(dir, name, seq) VALUES (?, ?, ?) ON CONFLICT(dir, name) DO UPDATE SET seq = excluded.seq WHERE excluded.seq > pins.seq").run(dir, name, nextSeq);
  db.prepare("UPDATE raws SET pin_seq = ? WHERE dir = ? AND name = ?").run(nextSeq, dir, name);
  return nextSeq;
}

export function sqliteCaptureRaw({ dir: inputDir, toolCallId, text, turn, name, pathLabel, allowPruned }) {
  const id = String(toolCallId || "");
  const dir = canonSessionDir(inputDir);
  const db = dbForDir(inputDir);
  if (!db || !id) return { ok: false, reason: "missing-id", toolCallId: id };
  const bodyText = String(text ?? "");
  const bytes = Buffer.from(bodyText, "utf8");
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  const hash = contentSha256(bytes);
  const fileName = sqliteRawName(id);
  const pruned = bodyText.includes(PRUNE_MARKER);
  const logicalPath = join(inputDir, fileName);
  const metaJson = JSON.stringify({ toolCallId: id, bytes: bytes.length, sha256: hash, turn: turn ?? null, name: name || "", label: pathLabel || "" });
  try {
    const result = withSqliteTx(db, () => {
      const existing = db.prepare(`SELECT sha256, bytes, meta_json${pruned ? ", body" : ""} FROM raws WHERE dir = ? AND name = ?`).get(dir, fileName);
      if (existing) {
        const record = { ok: true, existed: true, path: logicalPath, bytes: existing.bytes, sha256: existing.sha256, toolCallId: id };
        if (pruned) {
          const stored = Buffer.from(existing.body);
          const original = stored.toString("utf8");
          if (stored.length !== existing.bytes || contentSha256(stored) !== existing.sha256 || original.includes(PRUNE_MARKER)) {
            return { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: false };
          }
          const provenance = typeof allowPruned === "function" ? allowPruned(record) : "unknown";
          if (provenance === "contradicted" || (provenance !== true && provenance !== "matched" && prunedTextContradictsOriginal(bodyText, original))) {
            return { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
          }
        } else if (existing.sha256 !== hash || Number(existing.bytes) !== bytes.length) {
          return { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
        }
        bumpPinInTx(db, dir, fileName);
        let prevLabel = pathLabel || "";
        try { prevLabel = JSON.parse(existing.meta_json || "{}").label || ""; } catch {}
        return { ...record, label: prevLabel };
      }
      if (pruned) {
        return { ok: false, reason: "already-pruned", toolCallId: id, unrecoverable: true };
      }
      db.prepare("INSERT INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(dir, fileName, id, bytes, hash, bytes.length, metaJson, Date.now());
      bumpPinInTx(db, dir, fileName);
      return { ok: true, existed: false, path: logicalPath, bytes: bytes.length, sha256: hash, toolCallId: id, label: pathLabel || "" };
    });
    if (result.ok && !result.existed) sqliteUsageVersion++;
    return result;
  } catch {
    return { ok: false, reason: "unwritable", toolCallId: id, retryable: true };
  }
}

export function sqliteReadRawByPath(filePath, { includeText = false } = {}) {
  const dir = canonSessionDir(dirname(filePath));
  const name = basename(filePath);
  const db = dbForDir(dir);
  if (!db) return { ok: false, reason: "missing-file", toolCallId: "" };
  try {
    const row = db.prepare("SELECT tool_call_id, body, sha256, bytes, meta_json FROM raws WHERE dir = ? AND name = ?").get(dir, name);
    if (!row) return { ok: false, reason: "missing-file", toolCallId: "" };
    const stored = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
    let meta;
    try { meta = JSON.parse(row.meta_json); } catch { return { ok: false, reason: "bad-meta", toolCallId: row.tool_call_id }; }
    if (stored.length !== Number(row.bytes) || contentSha256(stored) !== row.sha256 || stored.toString("utf8").includes(PRUNE_MARKER)) {
      return { ok: false, reason: "hash-mismatch", toolCallId: row.tool_call_id };
    }
    return {
      ok: true, existed: true, path: filePath, bytes: stored.length, sha256: row.sha256,
      toolCallId: meta.toolCallId || row.tool_call_id, label: meta.label || "",
      ...(includeText ? { text: stored.toString("utf8") } : {}),
    };
  } catch {
    return { ok: false, reason: "unreadable-file", toolCallId: "", retryable: true };
  }
}

export function sqliteRawExists(filePath) {
  if (!isSqliteRawPath(filePath)) return false;
  const dir = canonSessionDir(dirname(filePath));
  const db = dbForDir(dir);
  if (!db) return false;
  return Boolean(db.prepare("SELECT 1 AS x FROM raws WHERE dir = ? AND name = ?").get(dir, basename(filePath)));
}

export function sqliteReadBodyBuffer(filePath) {
  const dir = canonSessionDir(dirname(filePath));
  const db = dbForDir(dir);
  if (!db) return null;
  const row = db.prepare("SELECT body FROM raws WHERE dir = ? AND name = ?").get(dir, basename(filePath));
  if (!row) return null;
  return Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
}

export function sqliteRecordPin(inputDir, name) {
  const dir = canonSessionDir(inputDir);
  const db = dbForDir(inputDir);
  if (!db || !RAW_NAME_RE.test(name)) return false;
  withSqliteTx(db, () => bumpPinInTx(db, dir, name));
  return true;
}

export function sqliteReadPinSeq(inputDir) {
  const db = dbForDir(inputDir);
  const state = db.prepare("SELECT seq FROM pin_state WHERE dir = ?").get(canonSessionDir(inputDir));
  return Number(state?.seq || 0);
}

export function sqliteReadPins(inputDir) {
  const dir = canonSessionDir(inputDir);
  const db = dbForDir(inputDir);
  if (!db) return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
  const state = db.prepare("SELECT seq, floor_seq FROM pin_state WHERE dir = ?").get(dir);
  const pins = Object.create(null);
  for (const row of db.prepare("SELECT name, seq FROM pins WHERE dir = ?").all(dir)) pins[row.name] = Number(row.seq);
  return { ok: true, missing: !state, seq: Number(state?.seq || 0), floorSeq: Number(state?.floor_seq || 0), pins, journalFiles: [] };
}

export function sqliteReadCursor(root, key) {
  if (!isSqliteManagedDir(join(root, "_"))) return null;
  const db = openSqliteStore(root);
  const row = db.prepare("SELECT cursor FROM cursors WHERE key = ?").get(String(key));
  return row && Number.isSafeInteger(Number(row.cursor)) ? Number(row.cursor) : null;
}

// Rotation supplies canonical child paths from one locked root. Restrict the
// covering-index scan to those directories, even when stale rows remain.
export function sqliteRawBytes(root, dirs) {
  const dir = dirs[0] ?? join(root, "_");
  if (!isSqliteManagedDir(dir)) {
    if (isSqliteUnavailableDir(dir)) throw new Error("spine: SQLite capacity unavailable");
    return null;
  }
  if (!dirs.length) return 0;
  return openSqliteStore(root).prepare(`
    SELECT SUM(bytes) AS total FROM raws WHERE dir IN (SELECT value FROM json_each(?))
  `).get(JSON.stringify(dirs)).total;
}

export function sqliteListRaws(inputDir) {
  if (!isSqliteManagedDir(inputDir)) return [];
  const dir = canonSessionDir(inputDir);
  const db = dbForDir(inputDir);
  const rows = db.prepare("SELECT name, bytes, mtime_ms FROM raws WHERE dir = ?").all(dir);
  return rows.map((row) => ({
    name: row.name,
    path: join(inputDir, row.name),
    size: Number(row.bytes),
    mtimeMs: Number(row.mtime_ms),
    sessionKey: basename(dir),
    sql: true,
  }));
}

export function sqliteDeleteRaw(filePath) {
  const dir = canonSessionDir(dirname(filePath));
  const name = basename(filePath);
  const db = dbForDir(dir);
  if (!db) return false;
  withSqliteTx(db, () => {
    db.prepare("DELETE FROM raws WHERE dir = ? AND name = ?").run(dir, name);
    db.prepare("DELETE FROM pins WHERE dir = ? AND name = ?").run(dir, name);
  });
  return true;
}

export function sqliteWriteCursor(root, key, cursor) {
  if (!isSqliteManagedDir(join(root, "_"))) return false;
  const db = openSqliteStore(root);
  db.prepare("INSERT INTO cursors(key, cursor, updated_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor, updated_ms = excluded.updated_ms")
    .run(String(key), cursor, Date.now());
  return true;
}
