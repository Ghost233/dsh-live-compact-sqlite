import { decodeBody } from "./sqlite-codec.js";
import { DatabaseSync } from "node:sqlite";
import { archiveMaintenanceBusy } from "./shadow.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { archiveEntries, archiveName, archiveRead } from "./sqlite-archive.js";
import { sqliteDbPath, sqliteDisabledByEnv } from "./sqlite-store.js";

function sanitizeKey(key) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_-]/g, "");
  return safe || "default";
}

function sha256Hex(data) {
  // Hash strings as UTF-8 and Buffers byte-for-byte; String(Buffer) would
  // round-trip binary through UTF-8 and corrupt the verification digest.
  return createHash("sha256").update(data).digest("hex");
}

function exportArchives(root, staging, verifyList) {
  const entries = archiveEntries(root) || [];
  const counts = { archiveCount: 0, decisionCount: 0 };
  for (const entry of entries) {
    if (!entry || typeof entry.path !== "string") throw new Error("invalid archive entry");
    const rel = relative(root, entry.path);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
      throw new Error("archive path outside root: " + entry.path);
    }
    const target = join(staging, rel);
    const value = archiveRead(entry.path);
    if (value == null) throw new Error("archive entry unreadable: " + rel);
    const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (body.length !== Number(entry.size)) throw new Error("archive size mismatch: " + rel);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, body, { mode: 0o600, flag: "wx" });
    const mtimeMs = Number(entry.mtimeMs);
    if (Number.isFinite(mtimeMs)) utimesSync(target, mtimeMs / 1000, mtimeMs / 1000);
    verifyList.push({ file: target, sha256: sha256Hex(body), bytes: body.length });
    if (rel === "spine-decisions.jsonl") counts.decisionCount += 1;
    else counts.archiveCount += 1;
  }
  return counts;
}

export function hasLiveWriters(root) {
  const checkPidText = (text) => {
    let pid = Number(String(text).trim());
    try { const parsed = JSON.parse(text); if (parsed?.pid) pid = Number(parsed.pid); } catch {}
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; }
  };
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === "backups" || e.name.startsWith(".")) continue;
    const ownerFile = join(root, e.name, "owner");
    try {
      const text = readFileSync(ownerFile, "utf8").trim();
      if (checkPidText(text)) return true;
      if (!/^[1-9]\d*$/.test(text)) return true; // unreadable/in-flight owner: fail closed
    } catch (err) {
      if (err?.code !== "ENOENT") return true;
    }
  }
  try {
    if (existsSync(join(root, ".spine-rotation.owner")) && checkPidText(readFileSync(join(root, ".spine-rotation.owner"), "utf8"))) return true;
  } catch { return true; }
  return false;
}

export function hasPendingSidecars(root) {
  const pending = /\.pending(?:-[0-9a-f]+\.tmp)?$/;
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "backups" || entry.name.startsWith(".")) continue;
      let children = [];
      try { children = readdirSync(path, { withFileTypes: true }); } catch { return true; }
      for (const child of children) {
        if ((child.isFile() || child.isSymbolicLink()) && pending.test(child.name)) return true;
      }
      continue;
    }
    if ((entry.isFile() || entry.isSymbolicLink()) && pending.test(entry.name)) return true;
  }
  return false;
}

const ARCHIVE_BACKUP_PREFIX = "pre-sqlite-archives-";
const RAW_NAME_RE = /^raw-[0-9a-f]{16}\.txt$/;

function isRecognizedArchiveName(name) {
  if (typeof name !== "string" || !name) return false;
  if (RAW_NAME_RE.test(name) || name.endsWith(".pending")) return false;
  try {
    const matched = archiveName(name);
    return typeof matched === "string" ? matched.length > 0 : Boolean(matched);
  } catch {
    return false;
  }
}

function findLegacyArchiveSources(root) {
  const found = [];
  const scan = (dir, isRoot) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (isRoot && name === "spine-decisions.jsonl") found.push(name);
      else if (name !== "spine-decisions.jsonl" && isRecognizedArchiveName(name)) found.push(name);
    }
  };
  scan(root, true);
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch {}
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== "backups" && !entry.name.startsWith(".")) scan(join(root, entry.name), false);
  }
  return found;
}

function hasLegacyRawSources(root) {
  const hasRaw = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    return entries.some(entry => (entry.isFile() || entry.isSymbolicLink()) && RAW_NAME_RE.test(entry.name));
  };
  if (hasRaw(root)) return true;
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== "backups" && !entry.name.startsWith(".") && hasRaw(join(root, entry.name))) return true;
  }
  return false;
}

function inspectBackupPackages(root) {
  const backupsRoot = join(root, "backups");
  let entries = [];
  try { entries = readdirSync(backupsRoot, { withFileTypes: true }); } catch { return { archiveBackupNames: [], rawBackupNames: [], warnings: [] }; }
  const archiveBackupNames = [];
  const rawBackupNames = [];
  const warnings = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("pre-sqlite-")) continue;
    if (entry.name.startsWith(ARCHIVE_BACKUP_PREFIX)) archiveBackupNames.push(entry.name);
    else rawBackupNames.push(entry.name);
    const dir = join(backupsRoot, entry.name);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      if (!Array.isArray(manifest)) throw new Error("bad manifest");
    } catch {
      warnings.push({ backup: entry.name, reason: "missing-manifest" });
      continue;
    }
    let bad = null;
    for (const item of manifest) {
      if (!item || typeof item.rel !== "string" || !item.rel || isAbsolute(item.rel) ||
          item.rel.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
        bad = "<invalid>";
        break;
      }
      try {
        const body = readFileSync(join(dir, item.rel));
        if (body.length !== Number(item.bytes) || sha256Hex(body) !== item.sha256) { bad = item.rel; break; }
      } catch {
        bad = item.rel;
        break;
      }
    }
    if (bad) warnings.push({ backup: entry.name, reason: "unverified", file: bad });
  }
  return { archiveBackupNames, rawBackupNames, warnings };
}

function probeDbMeta(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    const hasMeta = db.prepare("SELECT 1 AS x FROM sqlite_schema WHERE type = 'table' AND name = 'meta_kv'").get();
    const meta = {};
    if (hasMeta) for (const row of db.prepare("SELECT key, value FROM meta_kv").all()) meta[row.key] = row.value;
    return { schemaVersion: meta.schema_version ?? null, archivesReady: meta.archives_ready === "1", rawReady: meta.ready === "1" };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function exportSqliteToLegacyDir({ root, outDir, force = false } = {}) {
  if (!root || !outDir) return { ok: false, reason: "missing-path" };
  root = resolve(root);
  outDir = resolve(outDir);
  if (archiveMaintenanceBusy(root) || (!force && hasLiveWriters(root))) return { ok: false, reason: "active-writer" };
  // Unresolved pending sidecars protect cut/official backups on disk. Exporting
  // only database rows would silently drop that protection, so refuse instead.
  if (hasPendingSidecars(root)) return { ok: false, reason: "pending-archive" };
  if (existsSync(outDir)) {
    let names;
    try { names = readdirSync(outDir); } catch { return { ok: false, reason: "dest-unreadable" }; }
    if (names.length > 0) return { ok: false, reason: "dest-not-empty" };
  }

  const dbPath = sqliteDbPath(root);
  if (!existsSync(dbPath)) return { ok: false, reason: "no-database" };

  let meta;
  try {
    meta = probeDbMeta(dbPath);
  } catch (error) {
    return { ok: false, reason: "export-failed", message: error?.message || String(error) };
  }
  if (meta.schemaVersion !== null && meta.schemaVersion !== "1" && meta.schemaVersion !== "2") {
    return { ok: false, reason: "unsupported-schema", message: "unsupported sqlite schema version: " + meta.schemaVersion };
  }
  if (meta.archivesReady && meta.schemaVersion !== "2") {
    return { ok: false, reason: "archive-schema-invalid", message: "archives_ready requires schema version 2" };
  }
  if (meta.schemaVersion === "2" && !meta.archivesReady) {
    return { ok: false, reason: "archive-migration-incomplete", message: "v2 database is missing the archives_ready marker" };
  }
  if (meta.schemaVersion === "2" && sqliteDisabledByEnv()) {
    return { ok: false, reason: "sqlite-disabled", message: "SPINE_SQLITE=0 disables archive reads; refusing to export v2 archives as empty" };
  }
  const legacySources = findLegacyArchiveSources(root);
  const backups = inspectBackupPackages(root);
  const archivesReady = meta.schemaVersion === "2";
  if (!meta.rawReady && (hasLegacyRawSources(root) || backups.rawBackupNames.length > 0)) {
    return { ok: false, reason: "migration-incomplete",
      message: "检测到未完成接管的原始数据或半迁备份，请先完成 raw 迁移后再导出。" };
  }
  if (!archivesReady && (legacySources.length > 0 || backups.archiveBackupNames.length > 0)) {
    return { ok: false, reason: "archive-migration-incomplete",
      message: "检测到尚未完成接管的归档或半迁备份，请先停止旧进程并运行 bin/migrate-sqlite-archives.mjs 后再导出。" };
  }
  if (!archivesReady && backups.warnings.length > 0) {
    return { ok: false, reason: "backup-unverified", warnings: backups.warnings,
      message: "存在未验或半迁备份，请检查 backups 目录后再导出。" };
  }
  const warnings = backups.warnings.map(item => ({ ...item }));
  if (archivesReady && legacySources.length > 0) {
    warnings.push({ reason: "archive-cleanup-pending", files: legacySources.length });
  }

  let staging;
  let db;
  let published = false;
  try {
    mkdirSync(dirname(outDir), { recursive: true, mode: 0o700 });
    staging = mkdtempSync(join(dirname(outDir), "." + basename(outDir) + ".exporting-"));
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    db.exec("BEGIN");

    // Raw-only v1 databases never open the archive API (which could upgrade
    // their schema). v2 is the archive-takeover schema.
    const hasMeta = db.prepare("SELECT 1 AS x FROM sqlite_schema WHERE type = 'table' AND name = 'meta_kv'").get();
    const schemaVersion = hasMeta ? (db.prepare("SELECT value FROM meta_kv WHERE key = 'schema_version'").get()?.value ?? null) : null;
    if (schemaVersion !== meta.schemaVersion) {
      throw new Error("database changed during export preflight");
    }

    const dirMap = new Map();
    const dirForRow = (dbDir) => {
      const name = basename(dbDir);
      if (!name || name === "." || name === "..") throw new Error("invalid session directory");
      const target = join(staging, name);
      if (dirMap.has(target) && dirMap.get(target) !== dbDir) throw new Error("session directory collision: " + name);
      dirMap.set(target, dbDir);
      return target;
    };

    const raws = db.prepare("SELECT dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms FROM raws ORDER BY dir, name").iterate();
    let rawCount = 0;
    const verifyList = [];
    for (const row of raws) {
      if (!RAW_NAME_RE.test(row.name)) throw new Error("invalid raw name");
      rawCount++;
      const targetDir = dirForRow(row.dir);
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const body = decodeBody(row);
      if (body.length !== Number(row.bytes) || sha256Hex(body) !== row.sha256) {
        throw new Error("database row failed hash verification: " + row.name);
      }
      const file = join(targetDir, row.name);
      writeFileSync(file, body, { mode: 0o600, flag: "wx" });
      utimesSync(file, row.mtime_ms / 1000, row.mtime_ms / 1000);
      writeFileSync(file + ".meta.json", String(row.meta_json), { mode: 0o600, flag: "wx" });
      verifyList.push({ file, sha256: row.sha256, bytes: Number(row.bytes) });
    }

    const pinStates = db.prepare("SELECT dir, seq, floor_seq FROM pin_state").all();
    for (const state of pinStates) {
      const targetDir = dirForRow(state.dir);
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const pins = {};
      let maxSeq = Number(state.seq) || 0;
      for (const p of db.prepare("SELECT name, seq FROM pins WHERE dir = ?").all(state.dir)) {
        const s = Number(p.seq);
        if (s >= 1 && Number.isSafeInteger(s)) { pins[p.name] = s; if (s > maxSeq) maxSeq = s; }
      }
      const floor = Math.min(maxSeq, Math.max(0, Number(state.floor_seq) || 0));
      const payload = { v: 1, seq: maxSeq, ...(floor > 0 ? { floorSeq: floor } : {}), pins };
      writeFileSync(join(targetDir, ".spine-raw-pins.json"), JSON.stringify(payload), { mode: 0o600, flag: "wx" });
    }

    const cursors = db.prepare("SELECT key, cursor FROM cursors").all();
    for (const row of cursors) {
      const targetDir = join(staging, sanitizeKey(row.key));
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const file = join(targetDir, "spine-capture-" + sha256Hex(row.key) + ".json");
      writeFileSync(file, JSON.stringify({ v: 1, key: row.key, cursor: Number(row.cursor) }), { mode: 0o600, flag: "wx" });
    }

    db.exec("COMMIT");
    db.close();
    db = undefined;

    const archiveCounts = schemaVersion === "2"
      ? exportArchives(dirname(dbPath), staging, verifyList)
      : { archiveCount: 0, decisionCount: 0 };

    for (const item of verifyList) {
      const buf = readFileSync(item.file);
      if (buf.length !== item.bytes || sha256Hex(buf) !== item.sha256) {
        throw new Error("post-export verification failed: " + item.file);
      }
    }

    if (existsSync(outDir)) rmdirSync(outDir); // verified empty above
    renameSync(staging, outDir);
    published = true;
    return { ok: true, outDir, rawCount, cursorCount: cursors.length,
      archiveCount: archiveCounts.archiveCount, decisionCount: archiveCounts.decisionCount, warnings };
  } catch (error) {
    try { db?.exec("ROLLBACK"); } catch {}
    try { db?.close(); } catch {}
    return { ok: false, reason: error?.reason || "export-failed", message: error?.message || String(error) };
  } finally {
    if (staging && !published) rmSync(staging, { recursive: true, force: true });
  }
}
