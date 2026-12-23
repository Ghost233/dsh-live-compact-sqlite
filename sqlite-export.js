import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sqliteDbPath } from "./sqlite-store.js";

function sanitizeKey(key) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_-]/g, "");
  return safe || "default";
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

function hasLiveWriters(root) {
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

export function exportSqliteToLegacyDir({ root, outDir, force = false } = {}) {
  if (!root || !outDir) return { ok: false, reason: "missing-path" };
  root = resolve(root);
  outDir = resolve(outDir);
  if (!force && hasLiveWriters(root)) return { ok: false, reason: "active-writer" };
  if (existsSync(outDir)) {
    let names;
    try { names = readdirSync(outDir); } catch { return { ok: false, reason: "dest-unreadable" }; }
    if (names.length > 0) return { ok: false, reason: "dest-not-empty" };
  }

  const dbPath = sqliteDbPath(root);
  if (!existsSync(dbPath)) return { ok: false, reason: "no-database" };

  const staging = join(dirname(outDir), "." + basename(outDir) + ".exporting-" + process.pid);
  let db;
  let published = false;
  try {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    db.exec("BEGIN");

    const dirMap = new Map();
    const dirForRow = (dbDir) => {
      const name = basename(dbDir);
      const target = join(staging, name);
      if (dirMap.has(target) && dirMap.get(target) !== dbDir) throw new Error("session directory collision: " + name);
      dirMap.set(target, dbDir);
      return target;
    };

    const raws = db.prepare("SELECT dir, name, tool_call_id, body, sha256, bytes, meta_json, mtime_ms FROM raws ORDER BY dir, name").all();
    const verifyList = [];
    for (const row of raws) {
      const targetDir = dirForRow(row.dir);
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const body = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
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

    for (const item of verifyList) {
      const buf = readFileSync(item.file);
      if (buf.length !== item.bytes || sha256Hex(buf) !== item.sha256) {
        throw new Error("post-export verification failed: " + item.file);
      }
    }

    if (existsSync(outDir)) rmdirSync(outDir); // verified empty above
    renameSync(staging, outDir);
    published = true;
    return { ok: true, outDir, rawCount: raws.length, cursorCount: cursors.length };
  } catch (error) {
    try { db?.exec("ROLLBACK"); } catch {}
    try { db?.close(); } catch {}
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, reason: "export-failed", message: error?.message || String(error) };
  } finally {
    if (!published) rmSync(staging, { recursive: true, force: true });
  }
}
