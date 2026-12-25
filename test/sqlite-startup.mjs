import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {startArchiveUpgrade,requestNextStart,requestName} from "../sqlite-startup.js";
import {archiveReady,archiveRead,activateArchives} from "../sqlite-archive.js";
import {sqliteMigrationHold,migrateLegacyArchivesToSqlite} from "../sqlite-migrate.js";
import {markSqliteStoreReady,openSqliteStore,closeAllSqliteStores} from "../sqlite-store.js";
import {appendDecision} from "../shadow.js";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"spine-next-")));
  t.after(()=>{closeAllSqliteStores();assert.equal(realpathSync(root),root);assert(root.startsWith(join(realpathSync(tmpdir()),"spine-next-")));rmSync(root,{recursive:true});});
  markSqliteStoreReady(root);
  mkdirSync(join(root,"session"));
  return root;
}
function priorPid(){const r=spawnSync(process.execPath,["-e",""]);assert.equal(r.status,0);return r.pid;}
function bit(root){return openSqliteStore(root).prepare("SELECT value FROM meta_kv WHERE key='archives_migration_complete'").get()?.value;}

test("next-start request is deferred in the requesting Host", t=>{
  const root=fixture(t);
  assert.equal(startArchiveUpgrade(root),null);
  requestNextStart(root,process.pid);
  assert.equal(startArchiveUpgrade(root),null);
  assert.equal(bit(root),undefined);
});

test("multi-batch upgrade runs once; reopen bypasses compatibility checks",async t=>{
  const root=fixture(t);
  const file=i=>join(root,"session",`cut-${i}-abcdef01.txt`);
  for(let i=1;i<=69;i++)writeFileSync(file(i),`content-${i}`);
  assert(appendDecision(root,{sid:"session"}));
  requestNextStart(root,priorPid());
  const job=startArchiveUpgrade(root);assert(job.hold);assert.equal(startArchiveUpgrade(root),job);
  const result=await job.done;assert(result.ok,JSON.stringify(result));
  assert.equal(job.hold,false);assert.equal(result.cleaned,70);assert.equal(bit(root),"1");
  assert.equal(archiveRead(file(69)).toString(),"content-69");assert(!existsSync(file(69)));
  assert(readdirSync(join(root,"backups")).some(n=>n.startsWith("before-archives-")));
  closeAllSqliteStores();
  writeFileSync(join(root,requestName),"stale request");
  writeFileSync(file(70),"unmanaged");
  assert.equal(startArchiveUpgrade(root),null);
  const db=openSqliteStore(root), spy=t.mock.method(db,"prepare");
  for(let i=0;i<10;i++){assert.equal(sqliteMigrationHold(root),false);assert.equal(archiveReady(root),true);}
  assert.equal(spy.mock.callCount(),0);
  assert(appendDecision(root,{sid:"session",test:true}));
  assert.equal(archiveRead(file(1)).toString(),"content-1");
  assert.equal(spy.mock.calls.some(c=>/meta_kv|sqlite_schema/i.test(c.arguments[0])),false);
  assert((await migrateLegacyArchivesToSqlite(root)).complete);
  assert.equal(readFileSync(file(70),"utf8"),"unmanaged");
});

test("active writer blocks activation without losing the request",async t=>{
  const root=fixture(t);
  writeFileSync(join(root,"session","owner"),String(process.ppid));
  requestNextStart(root,priorPid());
  const job=startArchiveUpgrade(root);const result=await job.done;
  assert.equal(result.reason,"active-writer");assert(job.hold);assert(existsSync(join(root,requestName)));assert.equal(bit(root),undefined);
});

test("activated but conflicting source cannot set final completion flag",async t=>{
  const root=fixture(t);activateArchives(root);
  writeFileSync(join(root,"session","cut-9-abcdef01.txt"),"orphan");
  requestNextStart(root,priorPid());
  const job=startArchiveUpgrade(root);assert.equal((await job.done).reason,"cleanup-incomplete");
  assert(job.hold);assert.equal(bit(root),undefined);
});

test("real engine pauses archive work until its startup worker verifies the flag",async t=>{
  const {runtime}=await import("./helpers/runtime.mjs");
  const h=runtime(t);markSqliteStoreReady(h.root);
  requestNextStart(h.root,priorPid());
  const {engine}=h.engine();
  assert.equal(engine.standDown(),true);
  assert.equal(engine.recordDecision({key:"during"}),false);
  const result=await engine.archiveUpgrade.done;assert(result.ok,JSON.stringify(result));
  assert.equal(bit(h.root),"1");assert.equal(engine.standDown(),false);
  assert.equal(engine.recordDecision({key:"after"}),true);
});
