import { encodeBody, decodeBody } from "./sqlite-codec.js";
import { sqliteOptions } from "./settings.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { hasPruneMarker, PRUNE_MARKER, prunedTextContradictsOriginal } from "./raw-prune.js";

const SQLITE_FILE = "spine.sqlite";
const RAW_NAME_RE = /^raw-[0-9a-f]{16}\.txt$/;
const SCHEMA_VERSION = "1";
export const ARCHIVE_SCHEMA_VERSION = "2";
const ARCHIVE_TRIGGERS = [
  "raws_usage_ai", "raws_usage_ad", "raws_usage_au",
  "archives_usage_ai", "archives_usage_ad", "archives_usage_au",
  "decisions_usage_ai", "decisions_usage_ad", "decisions_usage_au",
];
// Logical bytes, never the on-disk SQLite/WAL size. Triggers keep this ledger
// incremental for raw capture/deletion as well as archive and decision writes.
const ARCHIVE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS archives (
    dir TEXT NOT NULL, name TEXT NOT NULL,
    body BLOB NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    PRIMARY KEY (dir, name)
  );
  CREATE INDEX IF NOT EXISTS idx_archives_usage ON archives(dir, bytes);
  CREATE TABLE IF NOT EXISTS decisions (
    root TEXT NOT NULL, seq INTEGER NOT NULL,
    body BLOB NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    PRIMARY KEY (root, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_decisions_usage ON decisions(root, bytes);
  CREATE TABLE IF NOT EXISTS usage_ledger (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    raw_bytes INTEGER NOT NULL DEFAULT 0,
    archive_bytes INTEGER NOT NULL DEFAULT 0,
    decision_bytes INTEGER NOT NULL DEFAULT 0
  );
  CREATE TRIGGER IF NOT EXISTS raws_usage_ai AFTER INSERT ON raws BEGIN
    UPDATE usage_ledger SET raw_bytes = raw_bytes + NEW.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS raws_usage_ad AFTER DELETE ON raws BEGIN
    UPDATE usage_ledger SET raw_bytes = raw_bytes - OLD.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS raws_usage_au AFTER UPDATE OF bytes ON raws BEGIN
    UPDATE usage_ledger SET raw_bytes = raw_bytes + NEW.bytes - OLD.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS archives_usage_ai AFTER INSERT ON archives BEGIN
    UPDATE usage_ledger SET archive_bytes = archive_bytes + NEW.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS archives_usage_ad AFTER DELETE ON archives BEGIN
    UPDATE usage_ledger SET archive_bytes = archive_bytes - OLD.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS archives_usage_au AFTER UPDATE OF bytes ON archives BEGIN
    UPDATE usage_ledger SET archive_bytes = archive_bytes + NEW.bytes - OLD.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS decisions_usage_ai AFTER INSERT ON decisions BEGIN
    UPDATE usage_ledger SET decision_bytes = decision_bytes + NEW.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS decisions_usage_ad AFTER DELETE ON decisions BEGIN
    UPDATE usage_ledger SET decision_bytes = decision_bytes - OLD.bytes WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS decisions_usage_au AFTER UPDATE OF bytes ON decisions BEGIN
    UPDATE usage_ledger SET decision_bytes = decision_bytes + NEW.bytes - OLD.bytes WHERE id = 1;
  END;
`;
const ARCHIVE_LEDGER_BACKFILL = `
  INSERT OR REPLACE INTO usage_ledger(id, raw_bytes, archive_bytes, decision_bytes)
  SELECT 1,
    COALESCE((SELECT SUM(bytes) FROM raws), 0),
    COALESCE((SELECT SUM(bytes) FROM archives), 0),
    COALESCE((SELECT SUM(bytes) FROM decisions), 0)
`;
// Both exclusive-root fast paths need a fresh scan after inserts or loss of access.
export let sqliteUsageVersion = 0;
const connections = new Map();
const unavailableRoots = new Set();
const lastWarning = new Map();
// Optional performance service binding. It is only a resolver: every call
// re-reads the current switch/service so unload or toggle-off falls back now.
const storageFixBindings = [];

export function bindCompactStorage(resolveFix) {
  const binding = () => {
    try { return typeof resolveFix === "function" ? resolveFix() : undefined; } catch { return undefined; }
  };
  storageFixBindings.push(binding);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const index = storageFixBindings.lastIndexOf(binding);
    if (index >= 0) storageFixBindings.splice(index, 1);
  };
}

// Fixed, small metadata statements only. Large BLOB writes and iterators stay
// on the original path so a cached statement never retains their values.
export function prepareStorageStatement(db, sql) {
  const resolveFix = storageFixBindings.at(-1);
  if (resolveFix) {
    try {
      const fix = resolveFix();
      if (fix?.enabled?.("compactStorage") === true && typeof fix.prepareStorageStatement === "function") {
        const stmt = fix.prepareStorageStatement(db, sql);
        if (stmt && typeof stmt.get === "function" && typeof stmt.run === "function" &&
            typeof stmt.all === "function" && typeof stmt.iterate === "function") return stmt;
      }
    } catch {
      // Fall back to the stock statement path when the optional service fails.
    }
  }
  return db.prepare(sql);
}

export const SQLITE_BUSY = 5;
export const BUSY_REASON = "sqlite-busy";

export function sqliteBusy(error) {
  return (error?.errcode & 255) === SQLITE_BUSY;
}

function warnSqliteSlowOrFailed(operation, stage, start, error, now = performance.now()) {
  const ms = now - start;
  if (!error && ms < 50) return;
  const code = error ? error.errcode ?? "unknown" : "slow";
  const primary = typeof code === "number" ? code & 255 : code;
  const key = `${operation}/${stage} primary=${primary}`;
  if (now - (lastWarning.get(key) ?? -Infinity) < 60000) return;
  lastWarning.set(key, now);
  process.emitWarning(`spine sqlite ${key} code=${code} elapsedMs=${ms.toFixed(1)}`);
}

function measured(operation, stage, fn) {
  const start = performance.now();
  try {
    const result = fn();
    warnSqliteSlowOrFailed(operation, stage, start);
    return result;
  } catch (error) {
    warnSqliteSlowOrFailed(operation, stage, start, error);
    throw error;
  }
}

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
  return storeEntry(canonDir(root), create)?.db ?? null;
}

// Only a verified final cutover can bypass legacy probes. The cache belongs
// to the open connection, never to a path that could later be reused.
const completed = new WeakMap();
export function archivesComplete(db) { return completed.has(db); }
export function completedRoot(root) {
  if (!root || sqliteDisabledByEnv()) return false;
  const entry = connections.get(canonDir(root));
  return !!entry && completed.has(entry.db);
}
export function rememberCompletion(db) {
  const meta = Object.fromEntries(db.prepare("SELECT key,value FROM meta_kv WHERE key IN ('schema_version','archives_ready','archives_migration_complete','ready')").all().map(row=>[row.key,row.value]));
  if (meta.archives_migration_complete !== "1") return false;
  if (meta.schema_version !== ARCHIVE_SCHEMA_VERSION || meta.archives_ready !== "1" || meta.ready !== "1") throw new Error("inconsistent archive completion flag");
  const schema = sqliteArchiveSchema(db);
  if (!schema.complete) throw new Error("incomplete archive ledger at cutover");
  completed.set(db, Object.freeze(schema));
  return true;
}

function storeEntry(canonical, create) {
  const cached = connections.get(canonical);
  if (cached) return cached;
  if (!create && !existsSync(sqliteDbPath(canonical))) return null;
  if (create) mkdirSync(canonical, { recursive: true, mode: 0o700 });
  // Lazy-load node:sqlite so file-backend mode never initializes it (Node 22 prints an ExperimentalWarning to stderr).
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = measured("open", "initialize", () => {
    const connection = new DatabaseSync(sqliteDbPath(canonical));
    try {
      initializeStore(connection);
      rememberCompletion(connection);
      return connection;
    } catch (error) {
      try { connection.close(); } catch {}
      throw error;
    }
  });
  const entry = { db, ready: completed.has(db) };
  connections.set(canonical, entry);
  return entry;
}

function initializeStore(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name));
  if (tables.size) {
    for (const name of ["meta_kv", "raws", "pins", "pin_state", "cursors"]) {
      if (!tables.has(name)) throw new Error(`incomplete sqlite schema: missing ${name}`);
    }
    const version = db.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get()?.value;
    // Existing v1 roots stay untouched until archive schema is explicitly
    // materialized by an archive write or activation. Opening for read (cold
    // ready checks included) must never take a write lock or alter old tables.
    if (version !== SCHEMA_VERSION && version !== ARCHIVE_SCHEMA_VERSION) {
      throw new Error("unsupported sqlite schema version: " + version);
    }
    if (version === ARCHIVE_SCHEMA_VERSION && !sqliteArchiveSchema(db).complete) {
      throw new Error("incomplete sqlite schema: missing archive ledger");
    }
  }
  if (!tables.size && sqliteOptions().sqliteReclaim) db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA cache_size = -16384");
  db.exec("PRAGMA recursive_triggers = ON");
  if (!tables.size) withSqliteTx(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS raws (
        dir TEXT NOT NULL, name TEXT NOT NULL, tool_call_id TEXT NOT NULL,
        body BLOB NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
        meta_json TEXT NOT NULL, mtime_ms INTEGER NOT NULL, pin_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (dir, name)
      );
      CREATE TABLE IF NOT EXISTS pin_state (dir TEXT PRIMARY KEY, seq INTEGER NOT NULL, floor_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pins (dir TEXT NOT NULL, name TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (dir, name));
      CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, cursor INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
    `);
    db.exec(ARCHIVE_SCHEMA_SQL);
    db.exec(ARCHIVE_LEDGER_BACKFILL);
    db.prepare("INSERT OR IGNORE INTO meta_kv(key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
  }, "initialize");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_raws_tool ON raws(dir, tool_call_id);
    CREATE INDEX IF NOT EXISTS idx_raws_mtime ON raws(mtime_ms);
    CREATE INDEX IF NOT EXISTS idx_raws_usage ON raws(dir, bytes);
  `);
}

// Read-only inspection of the archive extension. Never creates or upgrades.
export function sqliteArchiveSchema(db) {
  if (completed.has(db)) return completed.get(db);
  const rows = prepareStorageStatement(db, "SELECT type, name FROM sqlite_schema WHERE type IN ('table', 'trigger')").all();
  const tables = new Set(rows.filter(row => row.type === "table").map(row => row.name));
  const triggers = new Set(rows.filter(row => row.type === "trigger").map(row => row.name));
  const archives = tables.has("archives");
  const decisions = tables.has("decisions");
  const ledger = tables.has("usage_ledger");
  const triggersPresent = ARCHIVE_TRIGGERS.every(name => triggers.has(name));
  let ledgerRow = false;
  if (ledger) ledgerRow = Boolean(prepareStorageStatement(db, "SELECT 1 AS x FROM usage_ledger WHERE id = 1").get());
  return {
    archives, decisions, ledger, triggers: triggersPresent, ledgerRow,
    complete: archives && decisions && ledger && triggersPresent && ledgerRow,
  };
}

// Must run inside the caller's write transaction. Explicit archive writes and
// activation are the only paths allowed to materialize the v1 extension.
export function sqliteEnsureArchiveSchemaInTx(db) {
  if (sqliteArchiveSchema(db).complete) return false;
  db.exec(ARCHIVE_SCHEMA_SQL);
  db.exec(ARCHIVE_LEDGER_BACKFILL);
  if (!sqliteArchiveSchema(db).complete) throw new Error("incomplete sqlite archive schema");
  return true;
}

export function sqliteCanonicalDir(dir) {
  return canonDir(dir);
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
  return entryForDir(dir)?.db ?? null;
}

function entryForDir(dir) {
  if (!dir) return null;
  // Resolve the session on every access. Before the first capture it may
  // not exist yet, but its parent can still be a redirected alias.
  const abs = resolve(dir);
  let root;
  try { root = dirname(realpathSync(abs)); } catch { root = canonDir(dirname(abs)); }
  return storeEntry(root, true);
}

function canonSessionDir(dir) {
  return join(canonDir(dirname(dir)), basename(dir));
}

export const canonicalSessionDir = canonSessionDir;
export { RAW_NAME_RE };

export function isSqliteUnavailableDir(dir) {
  if (!dir || !unavailableRoots.size || sqliteDisabledByEnv()) return false;
  try { return unavailableRoots.has(canonDir(dirname(resolve(dir)))); } catch { return false; }
}

export function sqliteStoreReady(root) {
  const canonical = canonDir(root);
  try {
    const db = openSqliteStore(canonical);
    if (completed.has(db)) return true;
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
    if (connections.get(root)?.ready || sqliteStoreReady(root)) return true;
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

export function withSqliteTx(db, fn, operation = "migration") {
  const start = performance.now();
  let stage = "begin";
  let since = start;
  try {
    db.exec("BEGIN IMMEDIATE");
    stage = "statement";
    since = performance.now();
    const acquired = since;
    const out = fn();
    stage = "commit";
    since = performance.now();
    db.exec("COMMIT");
    if (operation.includes("delete") && sqliteOptions().sqliteReclaim) {
      // Maintenance failure cannot roll back a committed eviction. NONE mode is a no-op.
      try { db.exec("PRAGMA incremental_vacuum(32)"); } catch {}
    }
    const end = performance.now();
    if (end - start >= 50) {
      warnSqliteSlowOrFailed(operation, "begin", start, null, acquired);
      warnSqliteSlowOrFailed(operation, "statement", acquired, null, since);
      warnSqliteSlowOrFailed(operation, "commit", since, null, end);
      warnSqliteSlowOrFailed(operation, "transaction", start, null, end);
    }
    return out;
  } catch (error) {
    warnSqliteSlowOrFailed(operation, stage, since, error);
    if (stage !== "begin" && db.isTransaction !== false) {
      try { db.exec("ROLLBACK"); } catch (rollback) {
        warnSqliteSlowOrFailed(operation, "rollback", start, rollback);
        for (const [root, entry] of connections) {
          if (entry.db === db) {
            connections.delete(root);
            markSqliteUnavailable(root);
            try { db.close(); } catch {}
          }
        }
      }
    }
    throw error;
  }
}


function bumpPinInTx(entry, dir, name) {
  const { db } = entry;
  // Reuse statements only. Another writer can advance either sequence between transactions.
  entry.pinState ??= db.prepare("SELECT seq, floor_seq FROM pin_state WHERE dir = ?");
  entry.writeState ??= db.prepare("INSERT INTO pin_state(dir, seq, floor_seq) VALUES (?, ?, 0) ON CONFLICT(dir) DO UPDATE SET seq = excluded.seq");
  entry.writePin ??= db.prepare("INSERT INTO pins(dir, name, seq) VALUES (?, ?, ?) ON CONFLICT(dir, name) DO UPDATE SET seq = excluded.seq WHERE excluded.seq > pins.seq");
  entry.pinRaw ??= db.prepare("UPDATE raws SET pin_seq = ? WHERE dir = ? AND name = ?");
  const state = entry.pinState.get(dir);
  const nextSeq = Math.max(Number(state?.seq || 0), Number(state?.floor_seq || 0)) + 1;
  if (!Number.isSafeInteger(nextSeq)) throw new Error("spine: sqlite raw pin sequence overflow");
  entry.writeState.run(dir, nextSeq);
  entry.writePin.run(dir, name, nextSeq);
  entry.pinRaw.run(nextSeq, dir, name);
  return nextSeq;
}

export function sqliteCaptureRaw({ dir: inputDir, toolCallId, text, turn, name, pathLabel, allowPruned }) {
  const id = String(toolCallId || "");
  const dir = canonSessionDir(inputDir);
  const entry = entryForDir(inputDir);
  const db = entry?.db;
  if (!db || !id) return { ok: false, reason: "missing-id", toolCallId: id };
  const bodyText = String(text ?? "");
  const bytes = Buffer.from(bodyText, "utf8");
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  const hash = contentSha256(bytes);
  const fileName = sqliteRawName(id);
  const pruned = hasPruneMarker(bodyText);
  const logicalPath = join(inputDir, fileName);
  const metaJson = JSON.stringify({ toolCallId: id, bytes: bytes.length, sha256: hash, turn: turn ?? null, name: name || "", label: pathLabel || "" });
  try {
    const lookup = pruned
      ? (entry.lookupPruned ??= db.prepare("SELECT sha256, bytes, meta_json, body FROM raws WHERE dir = ? AND name = ?"))
      : (entry.lookupRaw ??= db.prepare("SELECT sha256, bytes, meta_json FROM raws WHERE dir = ? AND name = ?"));
    // This probe is only a compression hint. Always decide identity under the write lock.
    const stored = !pruned && bytes.length >= 1024 && sqliteOptions().sqliteZstd && !lookup.get(dir, fileName)
      ? encodeBody(bytes) : bytes;
    const result = withSqliteTx(db, () => {
      const existing = lookup.get(dir, fileName);
      if (existing) {
        const record = { ok: true, existed: true, path: logicalPath, bytes: existing.bytes, sha256: existing.sha256, toolCallId: id };
        if (pruned) {
          const stored = decodeBody(existing);
          const original = stored.toString("utf8");
          if (stored.length !== existing.bytes || contentSha256(stored) !== existing.sha256 || hasPruneMarker(original)) {
            return { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: false };
          }
          const provenance = typeof allowPruned === "function" ? allowPruned(record) : "unknown";
          if (provenance === "contradicted" || (provenance !== true && provenance !== "matched" && prunedTextContradictsOriginal(bodyText, original))) {
            return { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
          }
        } else if (existing.sha256 !== hash || Number(existing.bytes) !== bytes.length) {
          return { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
        }
        bumpPinInTx(entry, dir, fileName);
        let prevLabel = pathLabel || "";
        try { prevLabel = JSON.parse(existing.meta_json || "{}").label || ""; } catch {}
        return { ...record, label: prevLabel };
      }
      if (pruned) {
        return { ok: false, reason: "already-pruned", toolCallId: id, unrecoverable: true };
      }
      // A retained INSERT statement also retains the last bound body until rebound.
      db.prepare("INSERT INTO raws(dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(dir, fileName, id, stored, hash, bytes.length, metaJson, Date.now());
      bumpPinInTx(entry, dir, fileName);
      return { ok: true, existed: false, path: logicalPath, bytes: bytes.length, sha256: hash, toolCallId: id, label: pathLabel || "" };
    }, "capture");
    if (result.ok && !result.existed) sqliteUsageVersion++;
    return result;
  } catch (error) {
    return { ok: false, reason: "unwritable", toolCallId: id, retryable: true, sqliteCode: error?.errcode };
  }
}

export function sqliteReadRawByPath(filePath, { includeText = false } = {}) {
  const dir = canonSessionDir(dirname(filePath));
  const name = basename(filePath);
  const entry = entryForDir(dir);
  if (!entry) return { ok: false, reason: "missing-file", toolCallId: "" };
  try {
    entry.readRaw ??= entry.db.prepare("SELECT tool_call_id, body, sha256, bytes, meta_json FROM raws WHERE dir = ? AND name = ?");
    const row = entry.readRaw.get(dir, name);
    if (!row) return { ok: false, reason: "missing-file", toolCallId: "" };
    const stored = decodeBody(row);
    let meta;
    try { meta = JSON.parse(row.meta_json); } catch { return { ok: false, reason: "bad-meta", toolCallId: row.tool_call_id }; }
    if (stored.length !== Number(row.bytes) || contentSha256(stored) !== row.sha256 || (stored.includes(PRUNE_MARKER, 0, "utf8") && hasPruneMarker(stored.toString("utf8")))) {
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
  return Boolean(prepareStorageStatement(db, "SELECT 1 AS x FROM raws WHERE dir = ? AND name = ?").get(dir, basename(filePath)));
}

export function sqliteReadBodyBuffer(filePath) {
  const dir = canonSessionDir(dirname(filePath));
  const db = dbForDir(dir);
  if (!db) return null;
  const row = db.prepare("SELECT body, bytes, sha256 FROM raws WHERE dir = ? AND name = ?").get(dir, basename(filePath));
  if (!row) return null;
  const body = decodeBody(row);
  if (body.length !== row.bytes || contentSha256(body) !== row.sha256) throw new Error("Invalid raw body");
  return body;
}

export function sqliteRecordPin(inputDir, name) {
  const dir = canonSessionDir(inputDir);
  const entry = entryForDir(inputDir);
  if (!entry || !RAW_NAME_RE.test(name)) return false;
  withSqliteTx(entry.db, () => bumpPinInTx(entry, dir, name), "pin");
  return true;
}

export function sqliteReadPinSeq(inputDir) {
  const db = dbForDir(inputDir);
  const state = prepareStorageStatement(db, "SELECT seq FROM pin_state WHERE dir = ?").get(canonSessionDir(inputDir));
  return Number(state?.seq || 0);
}

export function sqliteReadPins(inputDir) {
  const dir = canonSessionDir(inputDir);
  const db = dbForDir(inputDir);
  if (!db) return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
  const state = prepareStorageStatement(db, "SELECT seq, floor_seq FROM pin_state WHERE dir = ?").get(dir);
  const pins = Object.create(null);
  for (const row of prepareStorageStatement(db, "SELECT name, seq FROM pins WHERE dir = ?").all(dir)) pins[row.name] = Number(row.seq);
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
    SELECT COALESCE(SUM(bytes), 0) AS total FROM raws WHERE dir IN (SELECT value FROM json_each(?))
  `).get(JSON.stringify(dirs)).total;
}

// The same locked, canonical directories as sqliteRawBytes. Keep directory
// order for equal-age candidates and read all metadata in one snapshot.
export function sqliteRotationRaws(root, candidates, protectedDirs) {
  // Live siblings cannot be evicted. Recount their bytes in the same statement
  // as the candidates so concurrent writes cannot split the two measurements.
  const rows = openSqliteStore(root).prepare(`
    SELECT -1 AS ordinal, NULL AS dir, NULL AS name, COALESCE(SUM(bytes), 0) AS bytes, NULL AS mtime_ms
    FROM raws WHERE dir IN (SELECT value FROM json_each(?))
    UNION ALL
    SELECT sessions.key, dir, name, bytes, mtime_ms FROM raws
    JOIN json_each(?) AS sessions ON raws.dir = sessions.value
    ORDER BY ordinal, name
  `).all(JSON.stringify(protectedDirs), JSON.stringify(candidates));
  const files = [];
  let protectedBytes = 0;
  for (const row of rows) {
    if (row.dir === null) protectedBytes = row.bytes;
    else files.push(rawEntry(row.dir, row));
  }
  return { protectedBytes, files };
}

export function sqliteListRaws(inputDir) {
  if (!isSqliteManagedDir(inputDir)) return [];
  const dir = canonSessionDir(inputDir);
  const db = dbForDir(inputDir);
  const rows = db.prepare("SELECT name, bytes, mtime_ms FROM raws WHERE dir = ?").all(dir);
  return rows.map(row => rawEntry(inputDir, row, basename(dir)));
}

function rawEntry(inputDir, row, sessionKey = basename(inputDir)) {
  return {
    name: row.name,
    path: join(inputDir, row.name),
    size: Number(row.bytes),
    mtimeMs: Number(row.mtime_ms),
    sessionKey,
    sql: true,
  };
}

export function sqliteDeleteRaw(filePath) {
  const dir = canonSessionDir(dirname(filePath));
  const name = basename(filePath);
  const db = dbForDir(dir);
  if (!db) return false;
  return withRawDeletes(db, dir, remove => remove(name));
}

export function withSqliteSessionDeletes(dir, fn) {
  return withRawDeletes(openSqliteStore(dirname(dir)), dir, fn);
}

function withRawDeletes(db, dir, fn) {
  return withSqliteTx(db, () => {
    const raw = db.prepare("DELETE FROM raws WHERE dir = ? AND name = ?");
    const pin = db.prepare("DELETE FROM pins WHERE dir = ? AND name = ?");
    return fn(name => {
      if (!raw.run(dir, name).changes) return false;
      pin.run(dir, name);
      return true;
    });
  }, "delete");
}

export function sqliteWriteCursor(root, key, cursor) {
  if (!isSqliteManagedDir(join(root, "_"))) return false;
  const db = openSqliteStore(root);
  return measured("cursor", "statement", () => {
    db.prepare(`INSERT INTO cursors(key, cursor, updated_ms) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor, updated_ms = excluded.updated_ms
      WHERE cursors.cursor <> excluded.cursor`).run(String(key), cursor, Date.now());
    return true;
  });
}
