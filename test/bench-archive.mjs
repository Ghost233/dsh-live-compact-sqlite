// Synthetic fixture only. Run with node test/bench-archive.mjs [files|sqlite] [rounds].
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
const managed = process.argv[2] === "sqlite";
const rounds = Number(process.argv[3] || 50);
assert(Number.isInteger(rounds) && rounds > 0 && rounds <= 1000);
const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "spine-archive-bench-")));
process.env.SPINE_SHADOW_DIR = root;
process.env.SPINE_SQLITE = "1";
process.env.SPINE_SHADOW_MAX_BYTES = "268435456";
delete process.env.SPINE_SHADOW_SINGLE_PROCESS;
let scans = 0;
const original = fs.readdirSync;
fs.readdirSync = function(dir, ...args) { if (String(dir).startsWith(root)) scans++; return original(dir,...args); };
syncBuiltinESMExports();
const { appendDecision, saveShadowTransaction } = await import("../shadow.js");
const { markSqliteStoreReady, closeAllSqliteStores } = await import("../sqlite-store.js");
try {
  markSqliteStoreReady(root);
  const sql = managed ? await import("../sqlite-archive.js") : null;
  for (let n = 0; n < 360; n++) {
    const dir = join(root, `s${n}`);
    fs.mkdirSync(dir);
    for (let i = 0; i < 12; i++) {
      const path = join(dir, `cut-${100+i}-abcd0123.txt`);
      if (sql) sql.archivePut(path, "abc");
      else fs.writeFileSync(path, "abc");
    }
  }
  if (sql) sql.activateArchives(root);
  function measure(label, action) {
    const values = [];
    action(0);
    scans = 0;
    for(let i=1; i<=rounds; i++){
      const t = performance.now();
      action(i);
      values.push(performance.now()-t);
    }
    values.sort((a,b)=>a-b);
    const pct = n => Number(values[Math.ceil(values.length*n)-1].toFixed(2));
    console.log(JSON.stringify({ managed,label,rounds,scans,p50:pct(.5),p95:pct(.95),p99:pct(.99) }));
    if (managed) assert.equal(scans, 0);
  }
  measure("decision", i=>assert.equal(appendDecision(root,{sid:"active", i}), true));
  measure("ingress", i=>assert(saveShadowTransaction({shadow:root,file:join(root,"active",`ingress-${String(i).padStart(64,"0")}.raw`),body:"x".repeat(4096),sessionKey:"active",cap:268435456,required:true}).ok));
} finally {
  fs.readdirSync = original;
  syncBuiltinESMExports();
  closeAllSqliteStores();
  assert.equal(fs.realpathSync(root), root);
  assert(root.startsWith(join(fs.realpathSync(tmpdir()), "spine-archive-bench-")));
  fs.rmSync(root,{recursive:true,force:true});
}
