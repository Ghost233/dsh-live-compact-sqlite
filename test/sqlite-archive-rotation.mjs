import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendDecision, clearSessionCutPending, discardUnpublishedCut, listPluginShadows, listShadowEntries, rotateShadow, saveShadowTransaction } from "../shadow.js";
import { archiveBatch, readArchive } from "../penro-vault.js";
import { markSqliteStoreReady, openSqliteStore, closeAllSqliteStores } from "../sqlite-store.js";
import { activateArchives, archiveUsage, archiveRead, archiveStat, archivePut } from "../sqlite-archive.js";

test("official checkpoint recall reads SQLite and rejects an unverified marker", t => {
  const {dir, save} = setup(t);
  const id = "1798280000000-a1b2c3d4";
  const name = `official-${id}.txt`;
  assert.ok(save(name, "# spine-session current\nSQLite evidence\n").ok);
  assert.equal(existsSync(join(dir, name)), false);
  const target = `official:${id}`;
  const events = [{type:"compaction/summary", data:{summary:[{type:"text", text:`[shadow:${target}]`}]}}];
  const session = {id:"current", snapshotEvents: () => events};
  const recall = () => readArchive(session, {target, query:"evidence"}, s => s.length);
  assert.equal(recall().lines[0].text, "SQLite evidence");
  events.length = 0;
  assert.throws(recall, /Unknown or unavailable session archive/);
});

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-sql-rotation-")));
  const old = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = root;
  t.after(() => {
    closeAllSqliteStores();
    if (old === undefined) delete process.env.SPINE_SHADOW_DIR; else process.env.SPINE_SHADOW_DIR = old;
    assert.equal(realpathSync(root), root);
    assert(root.startsWith(join(realpathSync(tmpdir()), "spine-sql-rotation-")));
    rmSync(root, { recursive: true });
  });
  markSqliteStoreReady(root);
  activateArchives(root);
  const dir = join(root, "current");
  mkdirSync(dir);
  const save = (name, body, options = {}) => saveShadowTransaction({ shadow: root, file: join(dir, name), body, sessionKey: "current", cap: 4096, required: true, ...options });
  return { root, dir, save };
}

test("shared managed root meters decisions and archives without walking siblings", t => {
  const {root,dir,save} = setup(t);
  const rotationIO = { readdir() { assert.fail("full scan on ordinary write"); } };
  assert(appendDecision(root, {sid:"current", message:"中文"}, {rotationIO}));
  const log = join(root,"spine-decisions.jsonl");
  assert.equal(JSON.parse(archiveRead(log)).message, "中文");
  assert(!existsSync(log));
  const {file} = save("cut-1-aaaaaaaa.txt", "正文", {rotationIO});
  assert(!existsSync(file));
  assert.equal(archiveRead(file).toString(), "正文");
  assert.equal(archiveUsage(root), archiveStat(log).size + 6);
  assert.equal(listPluginShadows(dir).filter(x=>x.sqlArchive).length,1);
  assert.equal(listShadowEntries(root).filter(x=>x.sqlArchive).length,2);
  assert.throws(()=>save("cut-1-aaaaaaaa.txt", "覆盖"), {code:"EEXIST"});
  assert.equal(archiveRead(file).toString(), "正文");
  assert(!discardUnpublishedCut(root,file,[file]));
  assert(discardUnpublishedCut(root,file));
  assert.equal(archiveRead(file),null);
});

test("managed eviction respects pending publication and explicit protects", t => {
  const {root,dir,save}=setup(t);
  const name="official-2-bbbbbbbb.txt";
  const {file}=save(name,"abcd",{rotationIO:{markPendingCut:true}});
  const rotate=protectPaths=>rotateShadow({dir:root,sessionKey:"current",cap:4,incomingBytes:2,protectPaths});
  // Model a live worker on another pin bus while the publication is outstanding.
  writeFileSync(file+".pending", JSON.stringify({v:1,state:"inflight",pid:process.pid,bus:"another-live-bus"}));
  assert.equal(rotate([]).ok,false);
  assert(existsSync(file+".pending"));
  assert(clearSessionCutPending(dir,name,root));
  assert.equal(rotate([file]).ok,false);
  assert(rotate([]).ok);
  assert.equal(archiveUsage(root),0);
});

test("managed ingress pair cannot be partially evicted", t => {
  const {root}=setup(t);
  const dead=join(root,"dead");mkdirSync(dead);
  const prefix=join(dead,"ingress-"+"a".repeat(64));
  archivePut(prefix+".raw","body");archivePut(prefix+".json","{}");
  const rotate=protectPaths=>rotateShadow({dir:root,sessionKey:"current",cap:6,incomingBytes:1,protectPaths});
  assert(!rotate([prefix+".json"]).ok);
  assert.equal(archiveUsage(root),6);
  assert.equal(rotate([]).deleted,2);
  assert.equal(archiveUsage(root),0);
});

test("managed over-cap recount refuses stray files and active sibling deletion", t => {
  const {root}=setup(t);
  const dir=join(root,"active");mkdirSync(dir);
  const name=join(dir,"cut-17-cafe1234.txt");
  const stray=join(dir,"cut-19-ddddabcd.txt");
  archivePut(name,"abc");
  writeFileSync(join(dir,"owner"),String(process.pid));
  const rotate=()=>rotateShadow({dir:root,sessionKey:"other",cap:3,incomingBytes:1});
  assert.equal(rotate().ok,false);
  assert.equal(archiveStat(name).size,3);
  writeFileSync(stray,"legacy");
  assert.equal(rotate().reason,"scan-incomplete");
  assert.equal(readFileSync(stray,"utf8"),"legacy");
  assert.equal(archiveUsage(root),3);
});

test("managed decisions are append-only on failed reservation and reclaimable on another write", t => {
  const {root,save}=setup(t);
  const path=join(root,"spine-decisions.jsonl");
  assert(appendDecision(root,{sid:"current",step:1}));
  const old=archiveRead(path);
  const original=process.env.SPINE_SHADOW_MAX_BYTES;
  try {
    process.env.SPINE_SHADOW_MAX_BYTES=String(old.length);
    assert.equal(appendDecision(root,{sid:"current",step:2}),false);
  } finally {
    if(original===undefined)delete process.env.SPINE_SHADOW_MAX_BYTES;else process.env.SPINE_SHADOW_MAX_BYTES=original;
  }
  assert.deepEqual(archiveRead(path),old);
  const published=save("cut-3-cccccccc.txt","12345",{cap:old.length});
  assert.equal(published.rotation.deleted,1);
  assert.equal(archiveUsage(root),5);
  assert.equal(archiveStat(path),null);
});

test("a worker can publish a binary archive for the main thread without a disk copy", async t => {
  const { Worker } = await import("node:worker_threads");
  const { once } = await import("node:events");
  const { root,dir }=setup(t);
  const file=join(dir,`ingress-${"9".repeat(64)}.raw`);
  const body=Buffer.from([0,255,10,7]);
  const worker=new Worker(new URL("../shadow-save-worker.mjs",import.meta.url),{
    workerData:{shadow:root,file,body,required:true,sessionKey:"current",cap:4000},
  });
  try {
    const [message]=await once(worker,"message");
    assert(message.ok, message.error?.message);
    assert(message.result.ok);
  } finally { await worker.terminate(); }
  assert(!existsSync(file));
  assert.deepEqual(archiveRead(file),body);
  assert.equal(archiveUsage(root),body.length);
});

test("busy database refuses an archive and a decision without falling back to files", async t => {
  const {DatabaseSync}=await import("node:sqlite");
  const {sqliteDbPath}=await import("../sqlite-store.js");
  const {root,dir,save}=setup(t);
  const db=new DatabaseSync(sqliteDbPath(root));
  const name="cut-10-1234abcd.txt";
  try {
    db.exec("BEGIN IMMEDIATE");
    assert.equal(appendDecision(root,{sid:"current"}),false);
    assert.throws(()=>save(name,"pending"));
    assert.equal(archiveUsage(root),0);
    for (const path of [join(root,"spine-decisions.jsonl"), join(dir,name), join(dir,name+".pending")]) assert(!existsSync(path));
  } finally { db.close(); }
  assert(save(name,"pending").ok);
  assert.equal(archiveUsage(root),7);
});

test("empty legacy source does not reactivate stale rows from an interrupted import",async t=>{
  const { migrateLegacyArchivesToSqlite } = await import("../sqlite-migrate.js");
  const { archiveReady } = await import("../sqlite-archive.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-empty-retry-")));
  t.after(()=>{
    closeAllSqliteStores();
    assert.equal(realpathSync(root), root);
    assert(root.startsWith(join(realpathSync(tmpdir()), "spine-empty-retry-")));
    rmSync(root,{recursive:true});
  });
  markSqliteStoreReady(root);
  archivePut(join(root,"cut-1-abcd1234.txt"),"interrupted");
  const result = await migrateLegacyArchivesToSqlite(root);
  assert.equal(result.ok,false);
  assert.equal(archiveReady(root),false);
});

test("offline maintenance refuses an occupied rotation lock",async t=>{
  const {migrateLegacyArchivesToSqlite}=await import("../sqlite-migrate.js");
  const {exportSqliteToLegacyDir}=await import("../sqlite-export.js");
  const {root}=setup(t);
  writeFileSync(join(root,".spine-rotation.lock"),"locked");
  assert.equal((await migrateLegacyArchivesToSqlite(root)).reason,"active-writer");
  assert.equal(exportSqliteToLegacyDir({root,outDir:join(root,"out")}).reason,"active-writer");
});

test("archive batch publishes body and metadata in one commit and rolls back on metadata failure", t => {
  const { root } = setup(t);
  const db = openSqliteStore(root);
  const agent = {session:{id:"current"}};
  const engine = {stateFor: () => ({}), shadowProtection: () => ({})};
  const save = () => archiveBatch(engine, agent, [{target:"ingress:test-batch", text:"content", extra:{}}]);
  const exec = db.exec.bind(db);
  let commits = 0;
  t.mock.method(db, "exec", sql => { if (sql === "COMMIT") commits++; return exec(sql); });
  db.exec("CREATE TRIGGER reject_meta BEFORE INSERT ON archives WHEN NEW.name LIKE '%.json' BEGIN SELECT RAISE(ABORT, 'reject meta'); END");
  assert.throws(save, /reject meta/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM archives").get().n, 0);
  assert.equal(commits, 0);
  db.exec("DROP TRIGGER reject_meta");
  const [{file, meta}] = save();
  assert.equal(commits, 1);
  assert.equal(archiveRead(file).toString(), "content");
  assert.equal(JSON.parse(archiveRead(meta)).bytes, 7);
  assert.throws(save, {code:"EEXIST"});
  assert.equal(archiveRead(file).toString(), "content");
});

test("a failed post-write verification retracts both SQLite rows atomically", t => {
  const {root} = setup(t);
  const db = openSqliteStore(root);
  const exec = db.exec.bind(db);
  let commits = 0;
  t.mock.method(db, "exec", sql => { if (sql === "COMMIT") commits++; return exec(sql); });
  const engine = {stateFor: () => ({}), shadowProtection: () => ({})};
  assert.throws(() => archiveBatch(engine, {session:{id:"current"}},
    [{target:"ingress:verify", text:"content", extra:{}}], () => { throw Error("stale surface"); }), /stale surface/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM archives").get().n, 0);
  assert.equal(archiveUsage(root), 0);
  assert.equal(commits, 2, "one publish and one atomic retraction");
});

test("a rejected SQLite retraction cannot leave a single orphan or mask the verification error", t => {
  const {root} = setup(t);
  const db = openSqliteStore(root);
  db.exec("CREATE TRIGGER refuse_second BEFORE DELETE ON archives WHEN (SELECT COUNT(*) FROM archives) = 1 BEGIN SELECT RAISE(ABORT, 'busy cleanup'); END");
  const engine = {stateFor: () => ({}), shadowProtection: () => ({})};
  assert.throws(() => archiveBatch(engine, {session:{id:"current"}},
    [{target:"ingress:rollback", text:"kept", extra:{}}], () => { throw Error("original failure"); }), /original failure/);
  const {n, bytes} = db.prepare("SELECT COUNT(*) n, SUM(bytes) bytes FROM archives").get();
  assert.equal(n, 2);
  assert.equal(archiveUsage(root), bytes);
});

function decisionFixture(t, recovery = false) {
  const ctx = setup(t);
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  process.env.SPINE_SHADOW_MAX_BYTES = "2048";
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });
  const lock = join(ctx.root, ".spine-rotation.lock");
  if (recovery) writeFileSync(lock, JSON.stringify({ v: 1, pid: 999999999, id: "c".repeat(48) }) + "\n");
  const alerts = () => readFileSync(join(ctx.root, "spine-maintenance.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const append = (message, options) => appendDecision(ctx.root, { sid: "current", message }, options);
  return { ...ctx, lock, alerts, append };
}

test("oversized decisions never evict SQLite backups and warnings are rate limited", t => {
  const { save, append, alerts, root } = decisionFixture(t);
  const { file } = save("cut-1-aaaaaaaa.txt", "x".repeat(2000));
  for (let i = 0; i < 2; i++) assert.equal(append("界".repeat(1000)), false);
  assert.equal(archiveUsage(root), 2000);
  assert.equal(archiveRead(file).length, 2000);
  assert.deepEqual(alerts().map(a => [a.event, a.reason, a.used, a.cap]),
    [["decision-write-blocked", "oversize", 2000, 2048]]);
});

test("recovered SQLite decision writes resume without replacing the dead holder fence", t => {
  const { root, lock, append } = decisionFixture(t, true);
  const fence = readFileSync(lock);
  for (let i = 0; i < 3; i++) assert.equal(append(i), true);
  assert.deepEqual(readFileSync(lock), fence);
  const log = archiveRead(join(root, "spine-decisions.jsonl")).toString();
  assert.deepEqual(log.trim().split("\n").map(line => JSON.parse(line).message), [0, 1, 2]);
});

for (const owner of ["dead", "live", "missing", "current", "protected", "pending"]) {
  test(`recovered SQLite decisions only reclaim verified retired siblings: ${owner}`, t => {
    const { root, append, alerts } = decisionFixture(t, true);
    const dir = join(root, owner === "current" ? "current" : "sibling");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "cut-1-aaaaaaaa.txt");
    archivePut(file, "x".repeat(2000));
    if (owner !== "missing") writeFileSync(join(dir, "owner"), String(owner === "live" ? process.pid : 999999999));
    if (owner === "pending") writeFileSync(file + ".pending", "pending");
    const ok = append("a".repeat(120), { protectPaths: owner === "protected" ? [file] : [] });
    assert.equal(ok, owner === "dead");
    assert.equal(!!archiveStat(file), !ok);
    if (!ok) assert.equal(alerts()[0].used, 2000);
  });
}

test("recovered SQLite decisions preserve both ingress rows when either is protected", t => {
  const { root, append } = decisionFixture(t, true);
  const dir = join(root, "sibling");
  mkdirSync(dir);
  writeFileSync(join(dir, "owner"), "999999999");
  const prefix = join(dir, "ingress-" + "a".repeat(64));
  archivePut(prefix + ".raw", "x".repeat(2000));
  archivePut(prefix + ".json", "{}");
  for (const suffix of [".raw", ".json"]) {
    assert.equal(append("x".repeat(120), { protectPaths: [prefix + suffix] }), false);
    assert.equal(archiveUsage(root), 2002);
  }
  assert.equal(append("x".repeat(120)), true);
  for (const suffix of [".raw", ".json"]) assert.equal(archiveStat(prefix + suffix), null);
});
