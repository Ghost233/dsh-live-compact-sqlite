import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as archive from "../sqlite-archive.js";
import * as store from "../sqlite-store.js";
import * as shadow from "../shadow.js";
import * as search from "../shadow-search.js";
import * as vault from "../penro-vault.js";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const roots = [];
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-archive-root-")));
  roots.push(root);
  process.env.SPINE_SHADOW_DIR = root;
  return root;
}
let seq = 0;
function archiveFile(root, sessionKey, body, name = `cut-${++seq}-aaaaaaaa.txt`) {
  const dir = shadow.sessionDir(root, sessionKey);
  const path = join(dir, name);
  return { dir, path, name, body: shadow.shadowFileBody(sessionKey, body) };
}
function putAndActivate(root, items, { activate = true } = {}) {
  store.openSqliteStore(root);
  for (const item of items) archive.archivePut(item.path, item.body, { exclusive: false });
  if (activate) assert.equal(archive.activateArchives(root), true);
}

test("no database: readiness is false and reads do not create one", () => {
  const root = fixture();
  assert.equal(archive.archiveReady(root), false);
  assert.equal(archive.archiveRead(join(root, "cut-1-aaaaaaaa.txt")), null);
  assert.equal(archive.archiveStat(join(root, "cut-1-aaaaaaaa.txt")), null);
  assert.deepEqual(archive.archiveList(root), []);
  assert.deepEqual(archive.archiveEntries(root), []);
  assert.equal(archive.archiveUsage(root), 0);
  assert.equal(existsSync(join(root, "spine.sqlite")), false);
});

test("before explicit activation migration rows are never visible", () => {
  const root = fixture();
  const item = archiveFile(root, "sess-mig", "database-only-needle");
  putAndActivate(root, [item], { activate: false });
  assert.equal(archive.archiveReady(root), false, "raw readiness must not imply archive readiness");
  // Consumers select the backend through archiveReady; storage reads themselves are not a gate.
  const found = search.searchShadow({ dir: item.dir, pattern: "database-only-needle" });
  assert.equal(found.matches.length, 0, "search must not peek at migration rows");
  assert.equal(found.scanned, 0);
  const dir = shadow.sessionDir(root, "sess-mig");
  const target = "fold:12345678-1234-1234-1234-123456789abc";
  const hash = digest("x");
  assert.throws(() => vault.loadArchive({ id: "sess-mig" }, target));
  void dir; void hash;
});

test("after activation search reads database rows and suppresses stale duplicate files", () => {
  const root = fixture();
  const item = archiveFile(root, "sess-db", "database-only-needle");
  // A stale pre-migration file at the same virtual path must not shadow or duplicate the row.
  mkdirSync(item.dir, { recursive: true });
  writeFileSync(item.path, shadow.shadowFileBody("sess-db", "stale-file-needle"), "utf8");
  const dbBody = shadow.shadowFileBody("sess-db", "database-only-needle");
  putAndActivate(root, [{ ...item, body: dbBody }]);
  assert.equal(archive.archiveReady(root), true);
  const result = search.searchShadow({ dir: item.dir, pattern: "needle" });
  assert.equal(result.scanned, 1, "same path must be read exactly once");
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].sessionKey, "sess-db");
  assert.match(result.matches[0].text, /database-only-needle/);
  assert.ok(!result.matches.some((m) => m.text.includes("stale-file-needle")));
  assert.equal(search.searchShadow({ root, sessionKey: "sess-db", pattern: "database-only-needle" }).matches.length, 1);
});

test("database virtual session directory works without a physical folder", () => {
  const root = fixture();
  const item = archiveFile(root, "virtual-sess", "virtual-folder-needle");
  putAndActivate(root, [item]);
  assert.equal(existsSync(item.dir), false);
  const result = search.searchShadow({ dir: item.dir, pattern: "virtual-folder-needle" });
  assert.equal(result.matches.length, 1);
  assert.equal(result.scanned, 1);
});

test("plain file backend stays readable before and without database", () => {
  const root = fixture();
  const item = archiveFile(root, "file-sess", "file-only-needle");
  mkdirSync(item.dir, { recursive: true });
  writeFileSync(item.path, item.body, "utf8");
  assert.equal(archive.archiveReady(root), false);
  const result = search.searchShadow({ dir: item.dir, pattern: "file-only-needle" });
  assert.equal(result.matches.length, 1);
  assert.equal(result.scanned, 1);
});

test("vault loadArchive reads ingress/meta pair from the activated database only", () => {
  const root = fixture();
  const sid = "sess-vault";
  const callId = "call_12345678";
  const target = "ingress:" + callId;
  const hash = digest(JSON.stringify([sid, callId]));
  const dir = shadow.sessionDir(root, sid);
  const rawPath = join(dir, `ingress-${hash}.raw`);
  const metaPath = join(dir, `ingress-${hash}.json`);
  const text = "virtual ingress body";
  const record = JSON.stringify({ sid, target, sha256: digest(text), bytes: Buffer.byteLength(text) });
  putAndActivate(root, [
    { path: rawPath, body: text },
    { path: metaPath, body: record },
  ]);
  assert.equal(existsSync(dir), false);
  const loaded = vault.loadArchive({ id: sid }, target);
  assert.equal(loaded.text, text);
  // Once active, the database is authoritative: a missing row is unavailable.
  assert.equal(archive.archiveDelete(rawPath), true);
  assert.throws(() => vault.loadArchive({ id: sid }, target), /Unknown or unavailable session archive/);
});

test("exclusive archivePut conflicts and archiveDelete reports existence", () => {
  const root = fixture();
  const item = archiveFile(root, "sess-put", "one");
  putAndActivate(root, []);
  assert.equal(archive.archivePut(item.path, "one"), true);
  assert.throws(() => archive.archivePut(item.path, "two"), (error) => error.code === "EEXIST");
  assert.equal(archive.archiveRead(item.path).toString("utf8"), "one");
  assert.equal(archive.archiveDelete(item.path), true);
  assert.equal(archive.archiveDelete(item.path), false);
  assert.equal(archive.archiveRead(item.path), null);
});

after(() => {
  store.closeAllSqliteStores();
  for (const root of roots) {
    assert.equal(realpathSync(root),root);
    assert(root.startsWith(join(realpathSync(tmpdir()),"spine-archive-root-")));
    rmSync(root,{recursive:true});
  }
});
