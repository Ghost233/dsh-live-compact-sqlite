import { encodeBody, decodeBody } from "./sqlite-codec.js";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import {
  ARCHIVE_SCHEMA_VERSION, archivesComplete, completedRoot, rememberCompletion,
  canonicalSessionDir,
  contentSha256,
  openSqliteStore,
  prepareStorageStatement,
  sqliteArchiveSchema,
  sqliteCanonicalDir,
  sqliteDbPath,
  sqliteDisabledByEnv,
  sqliteEnsureArchiveSchemaInTx,
  withSqliteTx,
} from "./sqlite-store.js";

const DECISIONS_NAME = "spine-decisions.jsonl";
const ARCHIVE_NAME_RE = /^(?:(?:cut|official|shadow)-\d+-[0-9a-f]{8}\.txt|ingress-[a-f0-9]{64}\.(?:raw|json)|fold-[a-f0-9-]{36}\.(?:txt|json)|\d+-[0-9a-f]{8}-[0-9a-f]{8}\.txt|\d+-[0-9a-f]{8,16}\.txt)$/;

function invalid(message) {
  return Object.assign(new Error("spine: " + message), { code: "EINVAL" });
}

function disabledError() {
  return Object.assign(new Error("spine: sqlite is disabled"), { code: "ESQLITEDISABLED" });
}

function integrityError(message) {
  return Object.assign(new Error("spine: " + message), { code: "EINTEGRITY" });
}

function missingError(filePath) {
  return Object.assign(new Error("spine: archive entry is missing: " + filePath), { code: "ENOENT", path: filePath });
}

function usageLimitError(used, maxUsage) {
  return Object.assign(
    new Error(`spine: archive usage ${used} would exceed maxUsage ${maxUsage}`),
    { code: "ENOSPC", reason: "usage-limit", used, maxUsage },
  );
}

export function archiveName(name) {
  return typeof name === "string" && (name === DECISIONS_NAME || ARCHIVE_NAME_RE.test(name));
}

function cleanFile(filePath) {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) throw invalid("archive path is invalid");
  if (!isAbsolute(filePath)) throw invalid("archive path must be absolute");
  if (normalize(filePath) !== filePath || resolve(filePath) !== filePath) {
    throw invalid("archive path must be normalized and inside its root");
  }
  return filePath;
}

function cleanDir(dirPath) {
  if (typeof dirPath !== "string" || !dirPath || dirPath.includes("\0")) throw invalid("directory path is invalid");
  if (!isAbsolute(dirPath)) throw invalid("directory path must be absolute");
  let trimmed = dirPath;
  while (trimmed.length > 1 && trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  if (normalize(trimmed) !== trimmed || resolve(trimmed) !== trimmed) {
    throw invalid("directory path must be normalized and inside its root");
  }
  return trimmed;
}

function asBuffer(body) {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body, "utf8");
  return null;
}


function normalizeMtime(mtimeMs) {
  if (mtimeMs === undefined) return Date.now();
  if (typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs) || mtimeMs < 0) {
    throw invalid("mtimeMs must be a finite non-negative number");
  }
  return mtimeMs;
}

function normalizeMaxUsage(maxUsage) {
  if (maxUsage === undefined || maxUsage === null) return undefined;
  if (typeof maxUsage !== "number" || !Number.isSafeInteger(maxUsage) || maxUsage < 0) {
    throw invalid("maxUsage must be a non-negative safe integer");
  }
  return maxUsage;
}

function locate(filePath, { forWrite = false } = {}) {
  cleanFile(filePath);
  const name = basename(filePath);
  if (!archiveName(name)) return { kind: "ignored", name };
  const parent = dirname(filePath);
  const canonicalParent = sqliteCanonicalDir(parent);
  const parentHasDb = existsSync(join(canonicalParent, "spine.sqlite"));
  if (name === DECISIONS_NAME) {
    if (parentHasDb) return { kind: "decisions", root: canonicalParent, dir: canonicalParent, name };
    const grand = dirname(parent);
    if (grand !== parent && existsSync(join(sqliteCanonicalDir(grand), "spine.sqlite"))) {
      return { kind: "ignored", name, reason: "decisions only live at the root" };
    }
    if (forWrite) {
      // Root decisions are unambiguous ("root/spine-decisions.jsonl"), so a
      // seed write may create that root. Directory archives never do.
      return { kind: "decisions", root: canonicalParent, dir: canonicalParent, name };
    }
    return { kind: "missing-root", name };
  }
  if (parentHasDb) {
    // Preserved legacy layout: old root-level backups stay beside decisions.
    return { kind: "archive", root: canonicalParent, dir: canonicalParent, name };
  }
  const grand = dirname(parent);
  if (grand !== parent) {
    const grandRoot = sqliteCanonicalDir(grand);
    if (existsSync(join(grandRoot, "spine.sqlite"))) {
      // Session archives live exactly one child directory below their root.
      let dir = sqliteCanonicalDir(parent);
      if (dirname(dir) !== grandRoot) dir = canonicalSessionDir(parent);
      if (dirname(dir) !== grandRoot || dir === grandRoot) {
        throw invalid("archive path is outside a direct child of its root");
      }
      return { kind: "archive", root: grandRoot, dir, name };
    }
  }
  if (forWrite) {
    throw Object.assign(new Error("spine: archive root database is missing; open the root store first"), { code: "ENOENT" });
  }
  return { kind: "archive", root: null, dir: null, name };
}

function openExisting(root) {
  if (!root || sqliteDisabledByEnv()) return null;
  return openSqliteStore(root, { create: false });
}

function rowStat(size, mtimeMs) {
  const bytes = Number(size);
  const mtime = Number(mtimeMs);
  if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isFinite(mtime)) {
    throw integrityError("invalid archive metadata");
  }
  return { size: bytes, mtimeMs: mtime, isFile: () => true };
}

function verifyRowBody(row, label) {
  let buffer;
  try { buffer = decodeBody(row); } catch { throw integrityError("invalid compressed body: " + label); }
  const bytes = Number(row.bytes);
  if (!Number.isSafeInteger(bytes) || bytes < 0 || buffer.length !== bytes || contentSha256(buffer) !== row.sha256) {
    throw integrityError("stored bytes failed verification: " + label);
  }
  return buffer;
}

function ledgerTotal(db) {
  const row = prepareStorageStatement(db, "SELECT raw_bytes, archive_bytes, decision_bytes FROM usage_ledger WHERE id = 1").get();
  if (!row) throw integrityError("archive usage ledger is missing");
  const parts = [row.raw_bytes, row.archive_bytes, row.decision_bytes].map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part) || part < 0)) {
    throw integrityError("archive usage ledger is invalid");
  }
  const total = parts[0] + parts[1] + parts[2];
  if (!Number.isSafeInteger(total)) throw integrityError("archive usage ledger overflow");
  return total;
}

function assertWithinMaxUsage(db, maxUsage) {
  if (maxUsage === undefined) return;
  const used = ledgerTotal(db);
  if (used > maxUsage) throw usageLimitError(used, maxUsage);
}

function fallbackUsage(db, schema) {
  let total = 0;
  const add = (sql) => {
    const value = Number(db.prepare(sql).get()?.total || 0);
    if (!Number.isSafeInteger(value) || value < 0) throw integrityError("archive usage is invalid");
    total += value;
  };
  add("SELECT COALESCE(SUM(bytes), 0) AS total FROM raws");
  if (schema.archives) add("SELECT COALESCE(SUM(bytes), 0) AS total FROM archives");
  if (schema.decisions) add("SELECT COALESCE(SUM(bytes), 0) AS total FROM decisions");
  if (!Number.isSafeInteger(total)) throw integrityError("archive usage overflow");
  return total;
}

function splitDecisionLines(text) {
  const chunks = [];
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) {
      chunks.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

function verifyArchiveForActivation(db, root) {
  const row = db.prepare("SELECT raw_bytes, archive_bytes, decision_bytes FROM usage_ledger WHERE id = 1").get();
  if (!row) throw integrityError("archive usage ledger is missing");
  const archives = db.prepare("SELECT dir, name, body, bytes, sha256, mtime_ms FROM archives ORDER BY dir, name").iterate();
  let archiveBytes = 0;
  for (const archive of archives) {
    if (!archiveName(archive.name) || archive.name === DECISIONS_NAME) {
      throw integrityError("unknown archive row: " + archive.name);
    }
    if (archive.dir !== root && dirname(archive.dir) !== root) {
      throw integrityError("archive row is outside its root: " + archive.dir);
    }
    const buffer = verifyRowBody(archive, join(archive.dir, archive.name));
    archiveBytes += buffer.length;
  }
  const decisions = db.prepare("SELECT root, seq, body, bytes, sha256 FROM decisions ORDER BY root, seq").iterate();
  let decisionBytes = 0;
  let expected = { root: null, seq: 0 };
  for (const line of decisions) {
    if (line.root !== root) throw integrityError("decision row is outside its root");
    if (line.root !== expected.root) expected = { root: line.root, seq: 0 };
    expected.seq += 1;
    if (Number(line.seq) !== expected.seq) throw integrityError("decision line sequence is not contiguous");
    decisionBytes += verifyRowBody(line, DECISIONS_NAME + "#" + line.seq).length;
  }
  const rawBytes = Number(db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total FROM raws").get()?.total || 0);
  if (rawBytes !== Number(row.raw_bytes) || archiveBytes !== Number(row.archive_bytes) ||
      decisionBytes !== Number(row.decision_bytes)) {
    throw integrityError("archive usage ledger disagrees with stored rows");
  }
}

export function archiveReady(root) {
  if (!root || typeof root !== "string") return false;
  if (sqliteDisabledByEnv()) return false;
  const dir = cleanDir(root);
  if (completedRoot(dir)) return true;
  if (!existsSync(sqliteDbPath(dir))) return false;
  const db = openSqliteStore(dir, { create: false });
  if (!db) return false;
  if (archivesComplete(db)) return true;
  const {version, marker} = db.prepare(`SELECT
    (SELECT value FROM meta_kv WHERE key = 'schema_version') AS version,
    (SELECT value FROM meta_kv WHERE key = 'archives_ready') AS marker`).get();
  if (version === "1") {
    if (marker !== null && marker !== "0") throw integrityError("archives_ready marker conflicts with schema version 1");
    return false;
  }
  if (version !== ARCHIVE_SCHEMA_VERSION) throw integrityError("unsupported sqlite schema version: " + version);
  if (marker !== "1") throw integrityError("archive schema version 2 requires archives_ready=1");
  if (!sqliteArchiveSchema(db).complete) throw integrityError("archive schema is incomplete");
  return true;
}

export function finishArchiveMigration(root) {
  if (!archiveReady(root)) throw integrityError("archive not activated");
  const db = openSqliteStore(root, {create:false});
  withSqliteTx(db, () => {
    verifyArchiveForActivation(db, sqliteCanonicalDir(root));
    if (db.prepare("SELECT value FROM meta_kv WHERE key = 'ready'").get()?.value !== "1") throw integrityError("raw not ready");
    db.prepare("INSERT OR REPLACE INTO meta_kv(key,value) VALUES ('archives_migration_complete','1')").run();
  }, "migration-complete");
  rememberCompletion(db);
}

export function activateArchives(root) {
  if (!root || typeof root !== "string") throw invalid("root path is invalid");
  const dir = cleanDir(root);
  if (sqliteDisabledByEnv()) return false;
  const db = openSqliteStore(dir);
  const canonicalRoot = sqliteCanonicalDir(dir);
  withSqliteTx(db, () => {
    sqliteEnsureArchiveSchemaInTx(db);
    verifyArchiveForActivation(db, canonicalRoot);
    db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES ('archives_ready', '1')").run();
    db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES ('schema_version', ?)").run(ARCHIVE_SCHEMA_VERSION);
  }, "archive-activate");
  return true;
}

export function archiveRead(filePath) {
  cleanFile(filePath);
  if (!archiveName(basename(filePath))) return null;
  const loc = locate(filePath);
  if (!loc.root || loc.kind === "ignored") return null;
  const db = openExisting(loc.root);
  if (!db) return null;
  const schema = sqliteArchiveSchema(db);
  if (loc.kind === "decisions") {
    if (!schema.decisions) return null;
    const rows = db.prepare("SELECT seq, body, bytes, sha256 FROM decisions WHERE root = ? ORDER BY seq").all(loc.root);
    if (!rows.length) return null;
    const buffers = [];
    for (let index = 0; index < rows.length; index++) {
      const line = rows[index];
      if (Number(line.seq) !== index + 1) throw integrityError("decision line sequence is not contiguous");
      buffers.push(verifyRowBody(line, DECISIONS_NAME + "#" + line.seq));
    }
    return Buffer.concat(buffers);
  }
  if (!schema.archives) return null;
  const row = db.prepare("SELECT body, bytes, sha256 FROM archives WHERE dir = ? AND name = ?").get(loc.dir, loc.name);
  if (!row) return null;
  return verifyRowBody(row, filePath);
}

export function archiveStat(filePath) {
  cleanFile(filePath);
  if (!archiveName(basename(filePath))) return null;
  const loc = locate(filePath);
  if (!loc.root || loc.kind === "ignored") return null;
  const db = openExisting(loc.root);
  if (!db) return null;
  const schema = sqliteArchiveSchema(db);
  if (loc.kind === "decisions") {
    if (!schema.decisions) return null;
    const row = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS size FROM decisions WHERE root = ?").get(loc.root);
    if (!Number(row.n)) return null;
    const last = db.prepare("SELECT mtime_ms FROM decisions WHERE root = ? ORDER BY seq DESC LIMIT 1").get(loc.root);
    return rowStat(row.size, last?.mtime_ms ?? 0);
  }
  if (!schema.archives) return null;
  const row = prepareStorageStatement(db, "SELECT bytes, mtime_ms, sha256 FROM archives WHERE dir = ? AND name = ?").get(loc.dir, loc.name);
  if (!row) return null;
  return { ...rowStat(row.bytes, row.mtime_ms), sha256: row.sha256 };
}

export function archiveList(dirArg) {
  const dir = cleanDir(dirArg);
  if (sqliteDisabledByEnv()) return [];
  const canonical = sqliteCanonicalDir(dir);
  let root = null;
  let targetDir = null;
  let isRoot = false;
  if (existsSync(join(canonical, "spine.sqlite"))) {
    root = canonical;
    targetDir = canonical;
    isRoot = true;
  } else {
    const session = canonicalSessionDir(dir);
    const parent = dirname(session);
    if (existsSync(join(parent, "spine.sqlite"))) {
      root = parent;
      targetDir = session;
    }
  }
  if (!root) return [];
  const db = openExisting(root);
  if (!db) return [];
  const schema = sqliteArchiveSchema(db);
  const entries = [];
  if (schema.archives) {
    if (isRoot || dirname(targetDir) === root) {
      const rows = db.prepare("SELECT name, bytes, mtime_ms FROM archives WHERE dir = ? ORDER BY name").all(targetDir);
      for (const row of rows) {
        if (!archiveName(row.name) || row.name === DECISIONS_NAME) throw integrityError("unknown archive row: " + row.name);
        const stat = rowStat(row.bytes, row.mtime_ms);
        entries.push({ name: row.name, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }
  if (isRoot && schema.decisions) {
    const row = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS size FROM decisions WHERE root = ?").get(root);
    if (Number(row.n) > 0) {
      const last = db.prepare("SELECT mtime_ms FROM decisions WHERE root = ? ORDER BY seq DESC LIMIT 1").get(root);
      const stat = rowStat(row.size, last?.mtime_ms ?? 0);
      entries.push({ name: DECISIONS_NAME, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  return entries;
}

export function archiveDelete(filePath) {
  cleanFile(filePath);
  if (!archiveName(basename(filePath))) return false;
  const loc = locate(filePath);
  if (!loc.root || loc.kind === "ignored") return false;
  const db = openExisting(loc.root);
  if (!db) return false;
  const schema = sqliteArchiveSchema(db);
  if (loc.kind === "decisions") {
    if (!schema.decisions) return false;
    return withSqliteTx(db, () => prepareStorageStatement(db, "DELETE FROM decisions WHERE root = ?").run(loc.root).changes > 0, "archive-delete");
  }
  if (!schema.archives) return false;
  return withSqliteTx(db, () => prepareStorageStatement(db, "DELETE FROM archives WHERE dir = ? AND name = ?").run(loc.dir, loc.name).changes > 0, "archive-delete");
}

export function archiveDeleteMany(paths) {
  if (!paths || typeof paths[Symbol.iterator] !== "function" || typeof paths === "string") {
    throw invalid("paths must be an iterable of archive paths");
  }
  const list = Array.from(paths);
  if (!list.length) return 0;
  const locs = list.map((filePath) => {
    cleanFile(filePath);
    if (!archiveName(basename(filePath))) throw invalid("unrecognized archive path: " + filePath);
    const loc = locate(filePath);
    if (loc.root === null) throw missingError(filePath);
    if (loc.kind === "ignored") throw missingError(filePath);
    return { loc, filePath };
  });
  const root = locs[0].loc.root;
  for (const item of locs) {
    if (item.loc.root !== root) throw invalid("archiveDeleteMany paths must share one root");
  }
  if (sqliteDisabledByEnv()) throw disabledError();
  const db = openExisting(root);
  if (!db) throw missingError(locs[0].filePath);
  const schema = sqliteArchiveSchema(db);
  return withSqliteTx(db, () => {
    let deleted = 0;
    for (const { loc, filePath } of locs) {
      if (loc.kind === "decisions") {
        if (!schema.decisions) throw missingError(filePath);
        const changes = prepareStorageStatement(db, "DELETE FROM decisions WHERE root = ?").run(loc.root).changes;
        if (!changes) throw missingError(filePath);
      } else {
        if (!schema.archives) throw missingError(filePath);
        const changes = prepareStorageStatement(db, "DELETE FROM archives WHERE dir = ? AND name = ?").run(loc.dir, loc.name).changes;
        if (!changes) throw missingError(filePath);
      }
      deleted += 1;
    }
    return deleted;
  }, "archive-delete-many");
}

export function archivePut(filePath, body, options = {}) {
  if (!options || typeof options !== "object") throw invalid("options must be an object");
  const { mtimeMs, exclusive = true, maxUsage } = options;
  if (typeof exclusive !== "boolean") throw invalid("exclusive must be a boolean");
  const mtime = normalizeMtime(mtimeMs);
  const limit = normalizeMaxUsage(maxUsage);
  cleanFile(filePath);
  const name = basename(filePath);
  if (!archiveName(name)) throw invalid("unrecognized archive name: " + name);
  const buffer = asBuffer(body);
  if (!buffer) throw invalid("body must be a string, Buffer, Uint8Array or ArrayBuffer");
  if (sqliteDisabledByEnv()) throw disabledError();
  const loc = locate(filePath, { forWrite: true });
  if (loc.kind === "ignored") throw invalid("archive path is not a root decision: " + filePath);
  const db = openSqliteStore(loc.root, { create: false });
  if (!db) throw Object.assign(new Error("spine: archive root database is missing; open the root store first"), { code: "ENOENT" });
  const canonicalRoot = sqliteCanonicalDir(loc.root);
  if (loc.kind === "decisions") {
    const root = canonicalRoot;
    const text = Buffer.isBuffer(buffer) || buffer instanceof Uint8Array ? buffer.toString("utf8") : String(body);
    const chunks = text.length === 0 ? [""] : splitDecisionLines(text);
    return withSqliteTx(db, () => {
      sqliteEnsureArchiveSchemaInTx(db);
      const existing = db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE root = ?").get(root);
      if (Number(existing.n) > 0) {
        if (exclusive) throw Object.assign(new Error("EEXIST: archive decisions already exist"), { code: "EEXIST", path: filePath });
        db.prepare("DELETE FROM decisions WHERE root = ?").run(root);
      }
      const insert = db.prepare("INSERT INTO decisions(root, seq, body, sha256, bytes, mtime_ms) VALUES (?, ?, ?, ?, ?, ?)");
      for (let index = 0; index < chunks.length; index++) {
        const chunk = Buffer.from(chunks[index], "utf8");
        insert.run(root, index + 1, chunk, contentSha256(chunk), chunk.length, mtime);
      }
      assertWithinMaxUsage(db, limit);
      return true;
    }, "archive-put");
  }
  const rows = [[filePath, buffer], ...(options.companions ?? [])].map(([path, value]) => {
    if (path !== filePath) {
      cleanFile(path);
      if (!exclusive || dirname(path) !== dirname(filePath) || !ARCHIVE_NAME_RE.test(basename(path)))
        throw invalid("invalid companion archive");
    }
    const data = asBuffer(value);
    if (!data) throw invalid("invalid archive body");
    return {path, name: basename(path), stored: encodeBody(data), hash: contentSha256(data), bytes: data.length};
  });
  return withSqliteTx(db, () => {
    sqliteEnsureArchiveSchemaInTx(db);
    if (exclusive) {
      const insert = db.prepare(`INSERT INTO archives(dir, name, body, sha256, bytes, mtime_ms)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(dir, name) DO NOTHING`);
      for (const {path, name, stored, hash, bytes} of rows) {
        const result = insert.run(loc.dir, name, stored, hash, bytes, mtime);
        if (!result.changes) throw Object.assign(new Error("EEXIST: archive already exists"), { code: "EEXIST", path });
      }
    } else {
      const [{stored, hash, bytes}] = rows;
      db.prepare(`INSERT INTO archives(dir, name, body, sha256, bytes, mtime_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(dir, name) DO UPDATE SET body = excluded.body, sha256 = excluded.sha256,
          bytes = excluded.bytes, mtime_ms = excluded.mtime_ms`)
        .run(loc.dir, loc.name, stored, hash, bytes, mtime);
    }
    assertWithinMaxUsage(db, limit);
    return true;
  }, "archive-put");
}

export function decisionAppend(rootArg, body, options = {}) {
  const root = cleanDir(rootArg);
  if (typeof body !== "string") throw invalid("decision body must be a string");
  if (options === null || typeof options !== "object") throw invalid("options must be an object");
  const limit = normalizeMaxUsage(options.maxUsage);
  if (sqliteDisabledByEnv()) throw disabledError();
  const db = openSqliteStore(root);
  const canonicalRoot = sqliteCanonicalDir(root);
  const chunks = splitDecisionLines(body);
  return withSqliteTx(db, () => {
    sqliteEnsureArchiveSchemaInTx(db);
    const maxRow = prepareStorageStatement(db, "SELECT COALESCE(MAX(seq), 0) AS seq FROM decisions WHERE root = ?").get(canonicalRoot);
    let seq = Number(maxRow.seq);
    if (!Number.isSafeInteger(seq) || seq < 0) throw integrityError("invalid decision sequence");
    const insert = db.prepare("INSERT INTO decisions(root, seq, body, sha256, bytes, mtime_ms) VALUES (?, ?, ?, ?, ?, ?)");
    const mtime = Date.now();
    for (const chunkText of chunks) {
      seq += 1;
      if (!Number.isSafeInteger(seq)) throw integrityError("decision sequence overflow");
      const chunk = Buffer.from(chunkText, "utf8");
      insert.run(canonicalRoot, seq, chunk, contentSha256(chunk), chunk.length, mtime);
    }
    assertWithinMaxUsage(db, limit);
    return true;
  }, "decision-append");
}

export function archiveUsage(rootArg) {
  const root = cleanDir(rootArg);
  if (sqliteDisabledByEnv()) return 0;
  const canonicalRoot = sqliteCanonicalDir(root);
  const db = openExisting(canonicalRoot);
  if (!db) return 0;
  const schema = sqliteArchiveSchema(db);
  if (schema.complete) return ledgerTotal(db);
  return fallbackUsage(db, schema);
}

export function archiveEntries(rootArg) {
  const requestedRoot = cleanDir(rootArg);
  if (sqliteDisabledByEnv()) return [];
  const canonicalRoot = sqliteCanonicalDir(requestedRoot);
  const db = openExisting(canonicalRoot);
  if (!db) return [];
  const schema = sqliteArchiveSchema(db);
  const entries = [];
  // Echo the caller's root spelling (like sqliteListRaws does) while keeping
  // storage keys canonical, so migration/export paths match the legacy root.
  const entryPath = (storedDir, name) => join(requestedRoot, relative(canonicalRoot, join(storedDir, name)));
  if (schema.archives) {
    const rows = db.prepare("SELECT dir, name, bytes, mtime_ms FROM archives ORDER BY dir, name").all();
    for (const row of rows) {
      if (!archiveName(row.name) || row.name === DECISIONS_NAME) throw integrityError("unknown archive row: " + row.name);
      if (row.dir !== canonicalRoot && dirname(row.dir) !== canonicalRoot) throw integrityError("archive row is outside its root: " + row.dir);
      const stat = rowStat(row.bytes, row.mtime_ms);
      const path = entryPath(row.dir, row.name);
      entries.push({ path, name: row.name, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  if (schema.decisions) {
    const row = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS size FROM decisions WHERE root = ?").get(canonicalRoot);
    if (Number(row.n) > 0) {
      const last = db.prepare("SELECT mtime_ms FROM decisions WHERE root = ? ORDER BY seq DESC LIMIT 1").get(canonicalRoot);
      const stat = rowStat(row.size, last?.mtime_ms ?? 0);
      entries.push({ path: join(requestedRoot, DECISIONS_NAME), name: DECISIONS_NAME, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return entries;
}
