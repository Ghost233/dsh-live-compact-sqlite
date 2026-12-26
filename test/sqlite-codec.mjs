import test from "node:test";
import assert from "node:assert/strict";
import { join, basename } from "node:path";
import { readFileSync } from "node:fs";
import { runtime } from "./helpers/runtime.mjs";
import { bindShadowCapacity } from "../settings.js";
import { openSqliteStore, sqliteCaptureRaw, sqliteReadRawByPath, sqliteDeleteRaw, closeAllSqliteStores, markSqliteStoreReady } from "../sqlite-store.js";
import { activateArchives, archivePut, archiveRead } from "../sqlite-archive.js";
import { exportSqliteToLegacyDir } from "../sqlite-export.js";

const text = "历史归档🙂".repeat(40000);
test("mixed raw and archive storage survives disable, reopen and offline export", t => {
  const {root} = runtime(t);
  const dir = join(root, "mixed");
  const db = openSqliteStore(root);
  markSqliteStoreReady(root);
  activateArchives(root);
  const original = Buffer.concat([Buffer.from("28b52ffd", "hex"), Buffer.from(text)]);
  const file = join(dir, "official-1-12345678.txt");
  archivePut(file, original);
  const cfg = {sqliteZstd:true, sqliteReclaim:true};
  t.after(bindShadowCapacity(cfg));
  assert.equal(db.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
  const raw = sqliteCaptureRaw({dir, toolCallId:"zip", text});
  const zipped = join(dir, "official-2-12345678.txt");
  archivePut(zipped, text);
  for (const table of ["raws", "archives"]) {
    const row = db.prepare(`SELECT bytes,length(body) AS n FROM ${table} WHERE bytes > length(body)`).get();
    assert.equal(row.bytes, Buffer.byteLength(text));
    assert.ok(row.n < row.bytes);
  }
  cfg.sqliteZstd = false;
  closeAllSqliteStores();
  assert.deepEqual(archiveRead(file), original);
  assert.equal(archiveRead(zipped).toString(), text);
  assert.equal(sqliteReadRawByPath(raw.path, {includeText:true}).text, text);
  const outDir = join(root,"exported");
  const exported = exportSqliteToLegacyDir({root,outDir});
  assert.ok(exported.ok, JSON.stringify(exported));
  for (const p of [raw.path,zipped]) assert.equal(readFileSync(join(outDir,"mixed",basename(p)),"utf8"), text);
  const reopened = openSqliteStore(root);
  reopened.exec("UPDATE raws SET body=substr(body,1,9)");
  assert.equal(sqliteReadRawByPath(raw.path).ok, false);
});

test("incremental vacuum releases at most 32 pages and stops on disable", t => {
  const {root} = runtime(t);
  const cfg = {sqliteReclaim:true};
  t.after(bindShadowCapacity(cfg));
  const db = openSqliteStore(root);
  assert.equal(db.prepare("PRAGMA auto_vacuum").get().auto_vacuum,2);
  const pages = () => db.prepare("PRAGMA page_count").get().page_count;
  for (const enabled of [true,false]) {
    cfg.sqliteReclaim = enabled;
    const raw = sqliteCaptureRaw({dir:join(root,"active"),toolCallId:String(enabled),text});
    const before = pages();
    assert.ok(sqliteDeleteRaw(raw.path));
    const delta = before - pages();
    assert.ok(enabled ? delta > 0 && delta <= 32 : delta === 0, String(delta));
  }
});
