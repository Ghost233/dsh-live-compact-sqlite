import { bindShadowCapacity } from "./settings.js";
import { workerData, parentPort } from "node:worker_threads";
import { DatabaseSync, backup } from "node:sqlite";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { readRequest, requestName } from "./sqlite-startup.js";
import { migrateLegacyArchivesToSqlite } from "./sqlite-migrate.js";
import { archivesComplete, closeAllSqliteStores, openSqliteStore } from "./sqlite-store.js";

bindShadowCapacity(workerData.sqliteOptions);
const root = workerData.root;
async function upgrade() {
  // This independent SQLite lock is automatically released even on a crash.
  const guard = new DatabaseSync(join(root, ".spine-archive-maintenance.sqlite"));
  try {
    guard.exec("BEGIN EXCLUSIVE");
    const db = openSqliteStore(root, {create:false});
    if (!db) return {ok:false, reason:"missing-database"};
    if (!archivesComplete(db)) {
      const req = readRequest(root);
      if (!req || req.requestedAt !== workerData.requestedAt || req.hostPid === process.pid) return {ok:false, reason:"request-changed"};
      try { process.kill(req.hostPid, 0); return {ok:false,reason:"active-writer"}; }
      catch (e) { if (e.code !== "ESRCH") throw e; }
      const folder = join(root,"backups",`before-archives-${req.requestedAt}`);
      mkdirSync(folder,{recursive:true,mode:0o700});
      const snapshot = join(folder,`snapshot-${Date.now()}.sqlite`);
      await backup(db,snapshot,{rate:128});
      const copy = new DatabaseSync(snapshot,{readOnly:true});
      try {
        if (copy.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") return {ok:false,reason:"backup-invalid"};
      } finally { copy.close(); }
    }
    const result = await migrateLegacyArchivesToSqlite(root);
    if (result.ok && result.complete) {
      renameSync(join(root,requestName),join(root,requestName+".done"));
    }
    return result;
  } finally { closeAllSqliteStores(); guard.close(); }
}

try { parentPort.postMessage(await upgrade()); }
catch (error) { parentPort.postMessage({ok:false,reason:error.code || "upgrade-failed"}); }
