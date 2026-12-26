#!/usr/bin/env node
import { DatabaseSync, backup } from "node:sqlite";
import { createHash } from "node:crypto";
import * as zlib from "node:zlib";
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { bindShadowCapacity } from "../settings.js";
import { encodeBody, decodeBody } from "../sqlite-codec.js";
import { archiveMaintenanceBusy } from "../shadow.js";
import { hasLiveWriters, hasPendingSidecars } from "../sqlite-export.js";

function offline(root) {
  if (archiveMaintenanceBusy(root) || hasLiveWriters(root) || hasPendingSidecars(root))
    throw Error("active writer, maintenance or pending archive");
}

function open(path) {
  if (!lstatSync(path).isFile()) throw Error("expected regular SQLite file");
  const db = new DatabaseSync(path, {readOnly:true});
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
  return db;
}

// Scan in primary key order. Only the physical body representation may differ.
function inspectStore(db, dest) {
  if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw Error("quick_check failed");
  const meta = Object.fromEntries(db.prepare("SELECT key,value FROM meta_kv").all().map(r => [r.key,r.value]));
  if (meta.schema_version !== "2" || meta.archives_ready !== "1" || meta.ready !== "1") throw Error("requires ready v2 store");
  const ledger = db.prepare("SELECT * FROM usage_ledger WHERE id=1").get();
  const hash = createHash("sha256");
  const stats = { records:0, eligible:0, changed:0, logical:0, stored:0, projected:0 };
  const tables = {meta_kv:"key", pins:"dir,name", pin_state:"dir", cursors:"key", usage_ledger:"id",
    raws:"dir,name", archives:"dir,name", decisions:"root,seq"};
  for (const [table, order] of Object.entries(tables)) {
    hash.update(table);
    const update = dest && (table === "raws" || table === "archives")
      ? dest.prepare(`UPDATE ${table} SET body=? WHERE dir=? AND name=?`) : null;
    let bytes = 0;
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).iterate()) {
      if (Object.hasOwn(row,"body")) {
        const body = table === "decisions" ? Buffer.from(row.body) : decodeBody(row);
        if (body.length !== row.bytes || createHash("sha256").update(body).digest("hex") !== row.sha256)
          throw Error(`invalid ${table} body`);
        bytes += body.length;
        stats.records++; stats.logical += body.length; stats.stored += row.body.length;
        const packed = table !== "decisions" && body.length === row.body.length ? encodeBody(body) : row.body;
        stats.projected += packed.length;
        if (packed.length < row.body.length) {
          stats.eligible++;
          if (update) stats.changed += update.run(packed,row.dir,row.name).changes;
        }
        delete row.body;
      }
      hash.update(JSON.stringify(row) + "\n");
    }
    const field = {raws:"raw_bytes", archives:"archive_bytes", decisions:"decision_bytes"}[table];
    if (field && ledger?.[field] !== bytes) throw Error(`invalid ${table} ledger`);
  }
  return {stats, digest:hash.digest("hex")};
}

function verify(path, expected) {
  const copy = open(path);
  try {
    if (copy.prepare("PRAGMA auto_vacuum").get().auto_vacuum !== 2 || inspectStore(copy).digest !== expected.digest)
      throw Error("copy verification failed");
  } finally { copy.close(); }
}

async function optimize(mode, input, output, ...extra) {
  if (!["--analyze","--compress","--verify"].includes(mode) || !input || extra.length || (mode === "--analyze" ? output : !output))
    throw Error("--analyze ROOT | --compress ROOT NEW_DIR | --verify ROOT COPY_DIR");
  if (!zlib.zstdCompressSync || !zlib.zstdDecompressSync) throw Error("Node with zstd support required");
  const root = realpathSync(input);
  offline(root);
  const source = open(join(root,"spine.sqlite"));
  bindShadowCapacity({sqliteZstd:true});
  try {
    if (mode === "--analyze") return inspectStore(source).stats;
    const dir = resolve(output), path = join(dir,"spine.sqlite");
    if (mode === "--verify") {
      verify(path, inspectStore(source));
      return {verified:true};
    }
    const parent = realpathSync(dirname(dir));
    if (parent === root || parent.startsWith(root + sep)) throw Error("destination must be outside source");
    mkdirSync(dir,{mode:0o700});
    const stage = join(dir,".building.sqlite");
    try {
      await backup(source,stage);
      const copy = new DatabaseSync(stage);
      let result;
      try {
        copy.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE");
        result = inspectStore(source,copy);
        if (result.stats.changed !== result.stats.eligible) throw Error("partial rewrite");
        copy.exec("COMMIT; PRAGMA auto_vacuum=INCREMENTAL; VACUUM; PRAGMA journal_mode=WAL");
      } finally { copy.close(); }
      verify(stage,result);
      offline(root);
      renameSync(stage,path);
      return result.stats;
    } finally {
      for (const suffix of ["", "-journal", "-shm", "-wal"]) rmSync(stage + suffix,{force:true});
    }
  } finally { source.close(); }
}

try { console.log(JSON.stringify({ok:true,...await optimize(...process.argv.slice(2))})); }
catch (error) { console.error(error.message); process.exitCode = 1; }
