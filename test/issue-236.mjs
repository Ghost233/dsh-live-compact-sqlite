import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, renameSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { getEnvironmentData, Worker } from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acquireExclusiveClaimChain, recoverTimedOutShadowWorker, releaseExclusiveClaim, shadowRawPinBusBuffer,
  attachShadowRawPinBus, registerLivePendingBackup, registerShadowParticipant,
  isLiveInProcessPendingBackup, registerActiveShadowWorkerOwner, unregisterActiveShadowWorkerOwner,
  appendDecision, CUTS_NAME, DECISIONS_NAME, flushDrainStats, MAINTENANCE_NAME, readCutStats, rotateShadow, withShadowRoot,
} from "../shadow.js";

// These recovery fixtures plant physical raw files, link markers and owner records.
process.env.SPINE_SQLITE = "0";
const dead = 999999999;
const fence = JSON.stringify({ v: 1, pid: dead, id: "c".repeat(48) }) + "\n";
const cap = 2048;

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "spine-236-")));
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  process.env.SPINE_SHADOW_MAX_BYTES = String(cap);
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const lock = join(root, ".spine-rotation.lock"), recovered = join(root, ".spine-rotation.recovered");
  writeFileSync(lock, fence);
  assert.equal(rotateShadow({ dir: root, sessionKey: "mine", cap, incomingBytes: 0 }).ok, true);
  assert.equal(readFileSync(recovered, "utf8"), fence);
  function plant(key, pid, size, name = "cut-1-abcdef12.txt") {
    const dir = join(root, key);
    mkdirSync(dir, { recursive: true });
    if (pid != null) writeFileSync(join(dir, "owner"), String(pid));
    const file = join(dir, name);
    writeFileSync(file, "a".repeat(size));
    return file;
  }
  const read = name => readFileSync(join(root, name), "utf8").trim().split("\n").map(JSON.parse);
  const append = options => appendDecision(root, { sid: "mine", phase: "step" }, options);
  const admit = (options = {}) => rotateShadow({ dir: root, sessionKey: "mine", cap, incomingBytes: 128, ...options });
  return { root, lock, recovered, plant, read, append, admit };
}

test("#236 recovery protects only the matching uncertain or live pending file", t => {
  const { plant, admit } = fixture(t);
  const pending = plant("dead", dead, 128);
  writeFileSync(pending + ".pending", "{");
  const orphan = plant("dead", dead, cap, "cut-2-abcdef12.txt");
  writeFileSync(orphan + ".pending", JSON.stringify({ v: 1, state: "orphan" }));
  const unrelated = plant("dead", dead, cap, "cut-3-abcdef12.txt");
  assert.ok(admit().ok);
  for (const path of [pending, pending + ".pending"]) assert.ok(existsSync(path));
  for (const path of [orphan, orphan + ".pending", unrelated]) assert.ok(!existsSync(path));
});

for (const links of ["native", "constant"]) for (const order of ["sorted", "reversed", "shuffled"]) {
  test(`#236 recovery scans a retired directory a bounded number of times (${links} nlink, ${order})`, t => {
    const { root, plant, admit } = fixture(t);
    const dir = join(root, "many");
    for (let i = 0; i < 96; i++) plant("many", dead, 128, "cut-" + i + "-abcdef12.txt");
    const read = fs.readdirSync, stat = fs.lstatSync;
    let scans = 0, seed = 236;
    const listing = t.mock.method(fs, "readdirSync", (path, ...args) => {
      const names = read(path, ...args);
      if (path !== dir) return names;
      scans++;
      names.sort();
      if (order === "reversed") names.reverse();
      if (order === "shuffled") {
        for (let i = names.length - 1; i > 0; i--) {
          seed = (seed * 16807) % 2147483647;
          const j = seed % (i + 1);
          [names[i], names[j]] = [names[j], names[i]];
        }
      }
      return names;
    });
    // Removing regular files need not change directory size or link count.
    const metadata = links === "constant" && t.mock.method(fs, "lstatSync", (path, ...args) => {
      const info = stat(path, ...args);
      if (path === dir && args[0]?.bigint) Object.assign(info, { size: 4096n, nlink: 2n });
      return info;
    });
    syncBuiltinESMExports();
    try {
      const result = admit();
      assert.equal(result.ok, true);
      assert.equal(result.deleted, 85);
      t.diagnostic(`${result.deleted} deletions, ${scans} scans`);
      assert.ok(scans > 0 && scans <= 4, String(scans));
    } finally {
      listing.mock.restore();
      if (metadata) metadata.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const [count, raw] of [[16], [32], [64], [128], [32, true]]) {
  test(`#236 recovery verifies dead participants linearly across ${count} ${raw ? "raw" : "cut"} unlinks`, t => {
    const { root, plant, admit } = fixture(t);
    const dir = join(root, "retired");
    const prefix = join(dir, ".spine-participant-");
    for (let i = 1; i <= count; i++) {
      const name = raw ? `raw-${String(i).padStart(16, "0")}.txt` : `cut-${i}-abcdef12.txt`;
      plant("retired", dead, cap, name);
      writeFileSync(prefix + (dead - i), "");
    }
    let inspections = 0, probes = 0;
    const stat = fs.lstatSync;
    const mock = t.mock.method(fs, "lstatSync", (path, ...args) => {
      if (typeof path === "string" && path.startsWith(prefix)) inspections++;
      return stat(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      const result = admit({ alive(pid) {
        if (pid < dead && pid >= dead - count) probes++;
        return false;
      } });
      assert.equal(result.deleted, count);
      t.diagnostic(`${count} participants: ${inspections} identity checks, ${probes} liveness probes`);
      for (const checks of [inspections, probes]) assert.ok(checks >= count && checks <= 3 * count, String(checks));
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  });
}

for (const count of [16, 32, 64, 128]) {
  test(`#236 recovery keeps participant probes linear across ${count} metadata EBUSY failures`, t => {
    const { root, plant, admit } = fixture(t);
    const dir = join(root, "retired");
    const files = [];
    for (let i = 1; i <= count; i++) {
      const file = plant("retired", dead, cap, `raw-${String(i).padStart(16, "0")}.txt`);
      writeFileSync(file + ".meta.json", "{}");
      registerShadowParticipant(dir, dead - i);
      files.push(file);
    }
    let busy = 0, probes = 0;
    const result = admit({
      alive(pid) {
        if (pid < dead && pid >= dead - count) probes++;
        return false;
      },
      unlink(path) {
        if (path.endsWith(".meta.json")) {
          busy++;
          throw Object.assign(Error("busy"), { code: "EBUSY" });
        }
        fs.unlinkSync(path);
      },
    });
    assert.ok(result.ok);
    assert.equal(result.deleted, count);
    assert.equal(busy, count);
    assert.ok(files.every(file => !existsSync(file) && existsSync(file + ".meta.json")));
    t.diagnostic(`${count} busy sidecars: ${probes} liveness probes`);
    assert.ok(probes >= count && probes <= 2 * count, String(probes));
  });
}

for (const { pid, raw, direct, after = 1 } of [
  { pid: process.pid },
  { pid: process.ppid },
  { pid: process.pid, raw: true, direct: true },
  { pid: process.ppid, raw: true, direct: true },
  { pid: process.ppid, after: 2 },
  { pid: process.ppid, direct: true, after: 2 },
]) test(
  `#236 ${direct ? "direct marker" : "registration"} during native ${raw ? "raw" : "cut"} unlink ${after} with constant directory size and nlink (${pid === process.pid ? "self" : "peer"})`, t => {
  const { root, plant, admit } = fixture(t);
  const dir = join(root, "retired");
  const files = [1, 2, 3].map(i => plant("retired", dead, cap,
    raw ? `raw-${String(i).padStart(16, "0")}.txt` : `cut-${i}-abcdef12.txt`));
  if (raw) for (const file of files) writeFileSync(file + ".meta.json", "{}");
  if (raw) writeFileSync(join(dir, ".spine-participant-" + (dead - 1)), "");
  const stat = fs.lstatSync;
  let joined = false;
  // Leave unlinkSync native. Join between the syscall and its first directory snapshot.
  const mock = t.mock.method(fs, "lstatSync", (path, ...args) => {
    if (path !== dir || !args[0]?.bigint) return stat(path, ...args);
    if (!joined && files.filter(file => !existsSync(file)).length === after) {
      joined = true;
      if (direct) writeFileSync(join(dir, ".spine-participant-" + pid), "");
      else registerShadowParticipant(dir, pid);
    }
    const info = Object.assign(stat(path, ...args), { size: 4096n, nlink: 2n });
    // withShadowRoot serializes coordinated peers across processes, and participantEpoch tracks local joins.
    // From unlink 2 onward, detecting a lock-bypassing peer file with frozen directory stats requires O(N) readdir per unlink.
    if (after === 1 || !direct) info.mtimeNs = info.ctimeNs = 0n;
    else if (joined) info.mtimeNs += 1_000_000_000n;
    return info;
  });
  syncBuiltinESMExports();
  try {
    const result = admit();
    assert.ok(joined);
    assert.equal(result.deleted, after);
    assert.equal(result.ok, false);
    assert.equal(files.filter(file => existsSync(file)).length, files.length - after);
    if (raw) assert.ok(files.every(file => existsSync(file + ".meta.json")));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("#236 metadata EBUSY cannot preserve a proof after a participant joins", t => {
  const { root, plant, admit } = fixture(t);
  const dir = join(root, "retired");
  const files = [1, 2, 3].map(i => plant("retired", dead, cap, `raw-${String(i).padStart(16, "0")}.txt`));
  for (const file of files) writeFileSync(file + ".meta.json", "{}");
  const result = admit({ unlink(path) {
    if (!path.endsWith(".meta.json")) return fs.unlinkSync(path);
    registerShadowParticipant(dir);
    throw Object.assign(Error("busy"), { code: "EBUSY" });
  } });
  assert.equal(result.deleted, 1);
  assert.equal(result.ok, false);
  assert.equal(files.filter(file => existsSync(file)).length, 2);
});

test("#236 recovery rejects a participant snapshot that changes during liveness checks", t => {
  const { root, plant, admit } = fixture(t);
  const file = plant("retired", dead, cap);
  const prefix = join(root, "retired", ".spine-participant-");
  writeFileSync(prefix + (dead - 1), "");
  let probes = 0;
  const result = admit({ alive(pid) {
    // The first probe is discovery. Race the indexed check under the claim.
    if (pid === dead - 1 && ++probes === 2) writeFileSync(prefix + process.pid, "");
    return false;
  } });
  assert.ok(probes >= 2);
  assert.equal(result.deleted, 0);
  assert.ok(existsSync(file));
});

test("#236 recovery notices a live participant joining during the first unlink", t => {
  const { root, plant, admit } = fixture(t);
  const dir = join(root, "retired");
  const files = [1, 2, 3].map(i => plant("retired", dead, cap, `cut-${i}-abcdef12.txt`));
  writeFileSync(join(dir, ".spine-participant-" + (dead - 1)), "");
  const unlink = fs.unlinkSync;
  let joined = false;
  const mock = t.mock.method(fs, "unlinkSync", path => {
    unlink(path);
    if (!joined && files.includes(path)) {
      joined = true;
      writeFileSync(join(dir, ".spine-participant-" + process.pid), "");
    }
  });
  syncBuiltinESMExports();
  try {
    const result = admit();
    assert.ok(joined);
    assert.equal(result.deleted, 1);
    assert.equal(result.ok, false);
    assert.equal(files.filter(path => existsSync(path)).length, 2);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

for (const busy of [false, true]) test("#236 append EIO records only a bounded diagnostic, lock busy " + busy, t => {
  const { root, append, read } = fixture(t);
  assert.ok(append());
  if (busy) writeFileSync(join(root, "spine-stats.lock"), String(process.pid));
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (path, ...rest) => {
    if (path === join(root, DECISIONS_NAME)) throw Object.assign(Error("private disk path"), { code: "EIO" });
    return open(path, ...rest);
  });
  const warn = t.mock.method(console, "warn", () => {});
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 3; i++) assert.equal(appendDecision(root, { body: "private record" }), false);
    const entries = busy ? warn.mock.calls.map(c => c.arguments) : read(MAINTENANCE_NAME);
    assert.equal(entries.length, 1);
    const text = JSON.stringify(entries);
    assert.match(text, /decision-append/);
    assert.match(text, /EIO/);
    assert.doesNotMatch(text, /private|spine-236-/);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("#236 recovered fence reclaims only retired siblings and the decisions ledger resumes", t => {
  const { root, lock, recovered, plant, read, append, admit } = fixture(t);
  const retired = plant("retired", dead, cap);
  const keep = [plant("mine", dead, 128), plant("live", process.pid, 128),
    plant("missing", null, 128), plant("unknown", "invalid", 128), plant("pinned", dead, 128)];
  for (const [key, marker] of [["inflight", JSON.stringify({ v: 1, state: "inflight", pid: process.pid })],
    ["uncertain", "{"]]) {
    const file = plant(key, dead, 128);
    writeFileSync(file + ".pending", marker);
    keep.push(file, file + ".pending");
  }
  assert.equal(append(), true);
  assert.ok(existsSync(retired), "telemetry never evicts an archive");
  assert.equal(admit({ protectPaths: [keep[4]] }).ok, true);
  assert.equal(existsSync(retired), false);
  flushDrainStats(root, [{ kind: "cut", saved: 125, afterPrefix: 5 }], { sid: "mine" });
  assert.equal(read(CUTS_NAME)[0].saved, 125);
  assert.equal(readCutStats(root).cuts, 1);
  assert.equal(append(), true);
  assert.deepEqual(read(DECISIONS_NAME).map(r => r.phase), ["step", "step"]);
  for (const file of keep) assert.ok(existsSync(file), file);
  for (const file of [lock, recovered]) assert.equal(readFileSync(file, "utf8"), fence);
  assert.equal(existsSync(join(root, MAINTENANCE_NAME)), false);
});

test("#236 a full recovered archive still records decisions and retries backup admission", t => {
  const { root, plant, read, append, admit } = fixture(t);
  const file = plant("live", process.pid, cap + 7);
  for (let i = 0; i < 4; i++) assert.equal(append(), true);
  const refused = admit();
  assert.equal(refused.ok, false);
  assert.equal(refused.used, cap + 7);
  assert.equal(refused.cap, cap);
  assert.equal(refused.deleted, 0);
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(join(root, MAINTENANCE_NAME)), false);
  writeFileSync(join(root, "live", "owner"), String(dead));
  assert.equal(admit().ok, true);
  assert.equal(existsSync(file), false);
  assert.equal(append(), true);
  assert.equal(read(DECISIONS_NAME).length, 5);
});

test("#236 a concurrent process cannot publish during reclaimed-session selection", t => {
  const { root, plant, admit } = fixture(t);
  const file = plant("retired", dead, cap);
  const child = `
    import { registerShadowParticipant, withShadowRoot } from ${JSON.stringify(new URL("../shadow.js", import.meta.url))};
    for (const action of [
      () => withShadowRoot(process.argv[1], () => {}),
      () => registerShadowParticipant(process.argv[2]),
    ]) {
      try { action(); process.exitCode = 1; }
      catch (e) { if (e.code !== "ESHADOWBUSY") throw e; }
    }
  `;
  withShadowRoot(root, () => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", child, root, join(root, "retired")], {
      encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(file));
  });
  assert.equal(admit().ok, true);
  assert.ok(!existsSync(file));
});

test("#236 a dead recovery claimant cannot strand the next generation", t => {
  const { root, plant, admit } = fixture(t);
  const old = join(root, ".spine-rotation.claim-rotation");
  const record = dead + ":" + "a".repeat(48) + "\n";
  writeFileSync(old, record);
  const raw = plant("retired", dead, cap, "raw-1234567890abcdef.txt");
  assert.equal(admit().ok, true);
  assert.equal(existsSync(raw), false);
  assert.equal(readFileSync(old, "utf8"), record);
});

for (const change of ["revival", "replacement", "pending", "unknown"]) {
  test("#236 reject " + change + " between discovery and reclamation", t => {
    const { root, plant, admit } = fixture(t);
    const file = plant("retired", dead, cap);
    let probes = 0;
    const alive = () => {
      if (++probes === 3) {
        if (change === "revival") writeFileSync(join(root, "retired", "owner"), String(process.pid));
        if (change === "replacement") writeFileSync(file, "replacement");
        if (change === "pending") writeFileSync(file + ".pending", "{");
        if (change === "unknown") throw new Error("uncertain liveness");
      }
      return false;
    };
    assert.equal(admit({ alive }).ok, false);
    assert.ok(probes >= 3);
    assert.ok(existsSync(file));
    if (change === "pending") assert.ok(existsSync(file + ".pending"));
  });
}

test("#236 log admission and incomplete archive scans are independent and diagnostics omit content", t => {
  const { root, append, read, admit } = fixture(t);
  const legacy = join(root, "cut-2-abcdef12.txt");
  writeFileSync(legacy, "legacy");
  const secret = "private".repeat(cap);
  for (let i = 0; i < 4; i++) assert.equal(appendDecision(root, { sid: "mine", secret }, { logCap: cap }), false);
  const [row] = read(MAINTENANCE_NAME);
  assert.equal(row.event, "decision-write-blocked");
  assert.equal(row.cap, cap);
  assert.ok(row.incomingBytes > cap);
  assert.equal(readFileSync(legacy, "utf8"), "legacy");
  assert.ok(!readFileSync(join(root, MAINTENANCE_NAME), "utf8").includes("private"));
  assert.equal(append(), true);
  const scan = admit({ readdir() { throw Error("EIO"); } });
  assert.equal(scan.ok, false);
  assert.equal(scan.reason, "scan-incomplete");
  assert.equal(scan.deleted, 0);
  assert.equal(readFileSync(legacy, "utf8"), "legacy");
  assert.deepEqual(read(MAINTENANCE_NAME).map(r => [r.result, r.reason, r.oversize]),
    [["blocked", "oversize", true], ["resumed", undefined, undefined]]);
});

test("#236 an active recovery claim blocks rotation and reports unknown usage", t => {
  const { root, append, read } = fixture(t);
  const claim = join(root, ".spine-rotation.claim-rotation");
  const live = process.pid + ":" + "b".repeat(48) + "\n";
  writeFileSync(claim, live);
  assert.equal(append(), false);
  assert.equal(append(), false);
  const rows = read(MAINTENANCE_NAME);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, "rotation-busy");
  assert.equal(rows[0].used, null);
  assert.equal(readFileSync(claim, "utf8"), live);
});

const shadowURL = JSON.stringify(new URL("../shadow.js", import.meta.url));
const firstClaim = root => join(root, ".spine-rotation.claim-rotation");
function nextClaim(root, path) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return join(root, ".spine-rotation.claim-" + dev + "-" + ino);
}
function runHolder(root) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { withShadowRoot } from ${shadowURL};
    withShadowRoot(process.argv[1], () => process.exit(42));
  `, root], { encoding: "utf8", timeout: 10000 });
  assert.equal(child.status, 42, child.stderr);
}

test("#236 a transient identity EIO after exclusive open preserves the empty recovery claim's intent", t => {
  const { root } = fixture(t);
  const path = firstClaim(root);
  // Use a real writer exit so the next process can prove the intent is dead.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { acquireExclusiveClaimChain } from ${shadowURL};
    const [, root, path] = process.argv;
    const { openSync, fstatSync } = fs;
    let claimFd, injected = false;
    fs.openSync = (p, flags, ...args) => {
      const fd = openSync(p, flags, ...args);
      if (p === path && flags === "wx") claimFd = fd;
      return fd;
    };
    fs.fstatSync = (fd, ...args) => {
      if (fd === claimFd && !injected) {
        injected = true;
        throw Object.assign(Error("transient identity failure"), { code: "EIO" });
      }
      return fstatSync(fd, ...args);
    };
    syncBuiltinESMExports();
    assert.throws(() => acquireExclusiveClaimChain(root, "rotation", {}, root), { code: "ESHADOWBUSY" });
    assert.ok(injected);
  `, root, path], { encoding: "utf8", timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(readFileSync(path, "utf8"), "");
  const intents = fs.readdirSync(root).filter(name => join(root, name).startsWith(path + ".wx-" + child.pid + "-"));
  assert.equal(intents.length, 1);
  const claim = acquireExclusiveClaimChain(root, "rotation", {}, root, { releasable: true });
  assert.ok(claim.won);
  assert.equal(claim.path, nextClaim(root, path));
  releaseExclusiveClaim(claim);
  assert.ok(!existsSync(claim.path));
});

for (const code of ["EIO", "ENOTDIR"]) {
  test("#236 surviving host retries immediately after recovery claim " + code, t => {
    const { root } = fixture(t);
    const path = firstClaim(root);
    const { openSync } = fs;
    let claimFd, faults = 0, competing;
    const open = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
      const fd = openSync(p, flags, ...rest);
      if (p === path && flags === "wx") {
        // Probe while the publisher is still inside open, before identity verification.
        competing = acquireExclusiveClaimChain(root, "rotation", {}, root, { releasable: true });
        claimFd = fd;
      }
      return fd;
    });
    const op = code === "EIO" ? "fstatSync" : "lstatSync";
    const original = fs[op];
    const stat = t.mock.method(fs, op, (target, ...rest) => {
      if (claimFd !== undefined && (code === "EIO" ? target === claimFd && !faults : target === path)) {
        faults++;
        throw Object.assign(Error("transient claim identity failure"), { code });
      }
      return original(target, ...rest);
    });
    syncBuiltinESMExports();
    try { assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" }); }
    finally { stat.mock.restore(); open.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(competing.won, false);
    assert.equal(faults, code === "EIO" ? 1 : 2);
    assert.equal(readFileSync(path, "utf8"), "");
    const intents = fs.readdirSync(root).filter(name => join(root, name).startsWith(path + ".wx-" + process.pid + "-"));
    assert.equal(intents.length, 1);
    const next = nextClaim(root, path);
    for (let i = 0; i < 10; i++) {
      assert.equal(withShadowRoot(root, () => existsSync(next)), true);
      assert.ok(!existsSync(next));
    }
    // An inactive registration alone cannot authorize a corrupt intent.
    const marker = join(root, intents[0]);
    writeFileSync(marker, "unknown\n");
    assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" });
    assert.equal(readFileSync(marker, "utf8"), "unknown\n");
  });
}

test("#236 never pairs one inode with a different dead holder's token", t => {
  const { root } = fixture(t);
  const path = firstClaim(root);
  writeFileSync(path, process.pid + ":" + "e".repeat(48) + "\n");
  const stale = nextClaim(root, path);
  let swapped = false;
  const original = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (p, options) => {
    const result = original(p, options);
    if (p === path && !swapped) {
      swapped = true;
      renameSync(path, path + ".previous");
      runHolder(root);
    }
    return result;
  });
  syncBuiltinESMExports();
  const acquire = () => acquireExclusiveClaimChain(root, "rotation", {}, root, { releasable: true });
  try { assert.equal(acquire().won, false); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(swapped);
  assert.ok(!existsSync(stale));
  const live = acquire();
  assert.equal(live.won, true);
  assert.equal(live.path, nextClaim(root, path));
  assert.equal(acquire().won, false);
  releaseExclusiveClaim(live);
});

test("#236 a changed ancestor invalidates even a freshly published successor", t => {
  const { root } = fixture(t);
  const ancestor = firstClaim(root);
  writeFileSync(ancestor, fenceToken(dead));
  const successor = nextClaim(root, ancestor);
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (path, flags, ...rest) => {
    const fd = open(path, flags, ...rest);
    if (path === successor && flags === "wx") {
      renameSync(ancestor, ancestor + ".old");
      writeFileSync(ancestor, fenceToken(process.pid));
    }
    return fd;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" }); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(!existsSync(successor));
  assert.equal(readFileSync(ancestor, "utf8"), fenceToken(process.pid));
});

function fenceToken(pid) {
  return pid + ":" + "a".repeat(48) + "\n";
}

test("#236 70 linked claims with consecutive real holder exits never exhaust recovery", t => {
  const { root } = fixture(t);
  // On Windows, seed 69 real-inode claims and use one real holder exit at hop 70
  // to avoid PID reuse. On POSIX, keep all 70 real holder exits.
  const seeded = process.platform === "win32" ? 69 : 0;
  let path = firstClaim(root);
  for (let i = 0; i < seeded; i++) {
    writeFileSync(path, fenceToken(dead), { flag: "wx" });
    path = nextClaim(root, path);
  }
  for (let i = seeded; i < 70; i++) runHolder(root);
  assert.equal(withShadowRoot(root, () => "recovered"), "recovered");
  assert.equal(fs.readdirSync(root).filter(n => n.startsWith(".spine-rotation.claim-")).length, 70);
});

test("#236 / #114 ineligible marked raw bytes cannot subsidize an impossible admission", t => {
  const { root, plant } = fixture(t);
  const cut = plant("retired", dead, 500);
  const raw = plant("retired", dead, 2500, "raw-0123456789abcdef.txt");
  const marker = raw + ".wx-" + dead + "-" + "d".repeat(48);
  writeFileSync(marker, "");
  const result = rotateShadow({ dir: root, cap: 2048, sessionKey: "mine", incomingBytes: 100 });
  assert.deepEqual([result.ok, result.deleted, result.freed, result.used], [false, 0, 0, 3000]);
  for (const path of [cut, raw, marker]) assert.ok(existsSync(path));
});

const newOwner = () => randomBytes(24).toString("hex");
const tokenTag = token => createHash("sha256").update(token).digest().readBigInt64BE();
const ownerTag = owner => (tokenTag(owner) & 0xffffffffffn) || 1n;
const ownerKey = (owner, tid) => BigInt.asIntN(64, (ownerTag(owner) << 24n) | (tid > 0 ? BigInt(tid) : 0xffffffn));
const recoveryWorkerSource = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { workerData as d, parentPort, threadId } from "node:worker_threads";
    import { recoverTimedOutShadowWorker, withShadowRoot, writeShadowFile } from ${shadowURL};
    const competing = d.phase === "compete" || d.phase === "retry";
    const pause = () => {
      parentPort.postMessage("paused");
      Atomics.wait(new Int32Array(d.resume), 0, 0, 30000);
    };
    if (d.phase === "unpublished") {
      const store = Atomics.store;
      Atomics.store = (view, i, value) => {
        if (view.buffer === d.rawPinBus && i > 1 && (view[i + 1] & 0xffffffn) === BigInt(threadId)) pause();
        return store(view, i, value);
      };
    }
    fs.linkSync = () => { throw Object.assign(Error("linkless"), { code: "ENOTSUP" }); };
    const open = fs.openSync;
    fs.openSync = (p, flags, ...rest) => {
      if ((competing || d.phase === "before-intent") && flags === "wx" && p.startsWith(d.path + ".wx-")) pause();
      if (p === d.path && flags === "wx" && d.phase === "intent") pause();
      if (p === d.path && flags === "wx" && competing) {
        parentPort.postMessage("intent");
        Atomics.wait(new Int32Array(d.resume), 0, 1, 30000);
        try { return open(p, flags, ...rest); }
        catch (error) {
          if (d.phase === "compete") parentPort.postMessage(error.code);
          throw error;
        }
      }
      const fd = open(p, flags, ...rest);
      if (p === d.path && flags === "wx" && d.phase !== "held" && d.phase !== "probe") {
        if (d.phase === "partial") fs.writeSync(fd, process.pid + ":" + d.spineOwner.slice(0, 2));
        pause();
      }
      return fd;
    };
    syncBuiltinESMExports();
    if (d.phase === "file") {
      writeShadowFile(d.path, "body", {}, {
        root: d.root, exclusive: true, trackLinklessMarker: true,
        onLinklessWriteToken(token) {
          parentPort.postMessage(token);
          Atomics.wait(new Int32Array(d.resume), 0, 0, 30000);
        },
      });
    } else if (competing) {
      // B observed an absent head before A opened it. Pause before B publishes its intent.
      try { withShadowRoot(d.root, pause); }
      catch (error) {
        if (error.code !== "ESHADOWBUSY") throw error;
        if (d.phase === "retry") parentPort.postMessage("lost");
      }
    } else if (d.phase === "probe") parentPort.postMessage("paused");
    else withShadowRoot(d.root, pause);
    if (d.phase === "probe" || d.phase === "retry") parentPort.on("message", ({ owner, path, foreignFirst }) => {
      if (owner) return parentPort.postMessage(recoverTimedOutShadowWorker(d.root, owner));
      if (typeof foreignFirst === "boolean") {
        const readdir = fs.readdirSync, prefix = ".spine-rotation.claim-rotation.wx-" + process.ppid + "-";
        fs.readdirSync = (...args) => {
          const names = readdir(...args);
          if (args[0] === d.root && !args[1])
            names.sort((a, b) => (foreignFirst ? -1 : 1) * (Number(a.startsWith(prefix)) - Number(b.startsWith(prefix))));
          return names;
        };
        syncBuiltinESMExports();
      }
      try {
        const held = withShadowRoot(d.root, () => fs.readFileSync(path, "utf8"));
        parentPort.postMessage(held);
      } catch (error) {
        if (error.code !== "ESHADOWBUSY") throw error;
        parentPort.postMessage(error.code);
      }
    });
`;

async function pausedRecoveryWorker(t, root, path, owner, phase, resume = new SharedArrayBuffer(4),
  rawPinBus = new SharedArrayBuffer(shadowRawPinBusBuffer().byteLength)) {
  const worker = new Worker(recoveryWorkerSource, { eval: true, workerData: { root, path, phase, resume, spineWorker: 1, spineOwner: owner, rawPinBus } });
  t.after(() => { if (worker.threadId !== -1) return worker.terminate(); });
  assert.deepEqual(await once(worker, "message"), ["paused"]);
  return worker;
}

async function probe(worker, request) {
  const reply = once(worker, "message");
  worker.postMessage(request);
  return (await reply)[0];
}

function privateBus() {
  const bus = new SharedArrayBuffer(shadowRawPinBusBuffer().byteLength);
  // spineOwner workers use only the bus ID and [write tag, owner key] pairs.
  const view = new BigInt64Array(bus);
  const slots = () => [...view.subarray(2).filter(word => word !== 0n)];
  return { bus, slots };
}

function intentFor(root, owner, path = firstClaim(root)) {
  const prefix = path + ".wx-" + process.pid + "-" + owner + "-";
  const names = fs.readdirSync(root).filter(name => join(root, name).startsWith(prefix));
  assert.equal(names.length, 1);
  return join(root, names[0]);
}

test("#236 early-worker and sync-busy-peer reconcile before yielding to the event loop", t => {
  const { root } = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { once } from "node:events";
    import { Worker } from "node:worker_threads";
    const root = process.argv[1], path = process.argv[2];
    const rawPinBus = new SharedArrayBuffer(${shadowRawPinBusBuffer().byteLength});
    const slots = () => [...new BigInt64Array(rawPinBus).subarray(2).filter(Boolean)];
    const resume = new SharedArrayBuffer(4), gate = new Int32Array(resume);
    const peer = new Worker(\`
      import { parentPort, workerData } from "node:worker_threads";
      import { withShadowRoot } from ${shadowURL};
      parentPort.postMessage("ready");
      Atomics.wait(new Int32Array(workerData.resume), 0, 0, 10000);
      parentPort.postMessage(withShadowRoot(workerData.root, () => "won"));
    \`, { eval: true, workerData: { root, resume, rawPinBus, spineOwner: "${newOwner()}" } });
    assert.deepEqual(await once(peer, "message"), ["ready"]);
    const { recoverTimedOutShadowWorker } = await import(${shadowURL});
    const owner = "${newOwner()}";
    const writer = new Worker(${JSON.stringify(recoveryWorkerSource)}, { eval: true,
      workerData: { root, path, rawPinBus, spineOwner: owner, phase: "intent", resume } });
    assert.deepEqual(await once(writer, "message"), ["paused"]);
    await writer.terminate();
    assert.equal(slots().length, 2);
    assert.equal(recoverTimedOutShadowWorker(root, owner), true);
    assert.ok(!fs.readdirSync(root).some(name => name.includes(owner)));
    assert.equal(slots().length, 2, "peer is still blocked");
    const result = once(peer, "message");
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    assert.deepEqual(await result, ["won"]);
    assert.deepEqual(slots(), []);
  `, root, firstClaim(root)], { encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});

for (const phase of ["intent", "before-intent", "unpublished"]) {
  test("#236 late-peer reconciles at import after termination at " + phase, async t => {
    const { root } = fixture(t), { bus, slots } = privateBus();
    const path = firstClaim(root), owner = newOwner(), peer = newOwner();
    const writer = await pausedRecoveryWorker(t, root, path, owner, phase, undefined, bus);
    const before = slots();
    assert.equal(before.length, phase === "unpublished" ? 1 : 2);
    assert.equal(before.at(-1), ownerKey(owner, writer.threadId));
    const claims = () => fs.readdirSync(root).filter(name => name.startsWith(".spine-rotation.claim-"));
    assert.equal(claims().length, phase === "intent" ? 1 : 0);
    await writer.terminate();
    // The return value reports on-disk work only. No file is required for slot recovery.
    assert.equal(recoverTimedOutShadowWorker(root, owner), phase === "intent");
    assert.deepEqual(claims(), []);
    assert.deepEqual(slots(), before, "no remaining isolate has this private bus");
    const late = await pausedRecoveryWorker(t, root, path, peer, "probe", undefined, bus);
    assert.deepEqual(slots(), [], "already clean before the first request");
    for (let i = 0; i < 3; i++) {
      assert.equal(await probe(late, { path }), process.pid + ":" + peer + "\n");
      assert.deepEqual(slots(), []);
    }
  });
}

test("#236 released-before-inspect leaves no private slot when the claim disappears", async t => {
  const { root } = fixture(t), { bus, slots } = privateBus();
  const path = firstClaim(root), owner = newOwner(), peer = newOwner();
  const writer = await pausedRecoveryWorker(t, root, path, owner, "intent", undefined, bus);
  const marker = intentFor(root, owner);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const live = await pausedRecoveryWorker(t, root, path, newOwner(), "empty", gate.buffer);
  await writer.terminate();
  assert.equal(recoverTimedOutShadowWorker(root, owner), true);
  assert.equal(readFileSync(marker, "utf8"), "terminated\n");
  const exited = once(live, "exit");
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  assert.deepEqual(await exited, [0]);
  assert.ok(!existsSync(path));
  assert.equal(slots().length, 2);
  const survivor = await pausedRecoveryWorker(t, root, path, peer, "probe", undefined, bus);
  for (let i = 0; i < 3; i++) {
    assert.equal(await probe(survivor, { path }), process.pid + ":" + peer + "\n");
    assert.deepEqual(slots(), []);
    assert.equal(readFileSync(marker, "utf8"), "terminated\n");
  }
});

test("#236 a late peer without inherited state syncs once and reconciles a second bus on attach", async t => {
  const { root } = fixture(t), path = firstClaim(root);
  const first = privateBus(), second = privateBus();
  for (const { bus, slots } of [first, second]) {
    const owner = newOwner();
    const writer = await pausedRecoveryWorker(t, root, path, owner, "before-intent", undefined, bus);
    await writer.terminate();
    recoverTimedOutShadowWorker(root, owner);
    assert.equal(slots().length, 2);
  }
  const peer = new Worker(`
    import { parentPort, setEnvironmentData, workerData } from "node:worker_threads";
    // Simulate a branch spawned before its parent imported shadow.js.
    setEnvironmentData("dsh-live-compact.terminatedOwners.v1", undefined);
    const { attachShadowRawPinBus } = await import(${shadowURL});
    const first = new BigInt64Array(workerData.rawPinBus).subarray(2);
    const deadline = Date.now() + 5000;
    while (first.some(Boolean)) {
      if (Date.now() >= deadline) throw Error("missing termination sync");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const second = new BigInt64Array(workerData.second).subarray(2);
    const before = second.filter(Boolean).length;
    attachShadowRawPinBus(workerData.second);
    parentPort.postMessage([before, second.filter(Boolean).length]);
  `, { eval: true, workerData: { rawPinBus: first.bus, second: second.bus, spineOwner: newOwner() } });
  t.after(() => peer.terminate());
  assert.deepEqual(await once(peer, "message"), [[2, 0]]);
  assert.deepEqual(first.slots(), []);
  assert.deepEqual(second.slots(), []);
});

for (const foreignFirst of [true, false]) {
  test("#236 live foreign-PID intent " + (foreignFirst ? "before" : "after") + " a terminated sibling", async t => {
    const { root } = fixture(t), { bus, slots } = privateBus();
    const path = firstClaim(root), owner = newOwner(), peer = newOwner();
    const writer = await pausedRecoveryWorker(t, root, path, owner, "empty", undefined, bus);
    const marker = intentFor(root, owner);
    await writer.terminate();
    // Plant only the disk evidence. A ledger entry or broadcast would mask an early return.
    writeFileSync(marker, "terminated\n");
    const foreign = path + ".wx-" + process.ppid + "-" + newOwner() + "-01234567";
    writeFileSync(foreign, "");
    const reader = await pausedRecoveryWorker(t, root, path, peer, "probe", undefined, bus);
    assert.equal(slots().length, 2);
    assert.equal(await probe(reader, { path, foreignFirst }), "ESHADOWBUSY");
    assert.deepEqual(slots(), []);
    assert.equal(readFileSync(foreign, "utf8"), "");
    assert.equal(readFileSync(path, "utf8"), "");
    assert.ok(!existsSync(nextClaim(root, path)));
    fs.unlinkSync(foreign);
    assert.equal(await probe(reader, { path: nextClaim(root, path) }), process.pid + ":" + peer + "\n");
    assert.deepEqual(slots(), []);
  });
}

test("#236 260 deaths between reservation and publication leave no private-bus slots", async t => {
  const { root } = fixture(t), { bus, slots } = privateBus();
  const path = firstClaim(root);
  const survivor = await pausedRecoveryWorker(t, root, path, newOwner(), "probe", undefined, bus);
  for (let i = 0; i < 260; i++) {
    const owner = newOwner();
    const writer = await pausedRecoveryWorker(t, root, path, owner, "unpublished", undefined, bus);
    const key = ownerKey(owner, writer.threadId);
    await writer.terminate();
    assert.deepEqual(slots(), [key]);
    assert.equal(await probe(survivor, { owner }), false, "no disk intent was published");
    assert.deepEqual(slots(), [], "leaked reservation after termination " + i);
  }
});

test("#236 a late worker recovers private-bus entry #1 after 4,105 retirements", t => {
  const { root } = fixture(t), first = "1".padStart(48, "0");
  // Start with an empty ledger, independent of test order and previous recoveries.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { getEnvironmentData, Worker } from "node:worker_threads";
    import { recoverTimedOutShadowWorker, shadowRawPinBusBuffer } from ${shadowURL};
    const ledger = () => getEnvironmentData("dsh-live-compact.terminatedOwners.v1").ring;
    const root = process.argv[1], path = process.argv[2];
    const rawPinBus = new SharedArrayBuffer(shadowRawPinBusBuffer().byteLength);
    const slots = () => [...new BigInt64Array(rawPinBus).subarray(2).filter(Boolean)];
    const start = (phase, spineOwner) => new Worker(${JSON.stringify(recoveryWorkerSource)}, {
      eval: true, workerData: { root, path, phase, spineOwner, rawPinBus, resume: new SharedArrayBuffer(4) },
    });
    const writer = start("before-intent", "${first}");
    assert.deepEqual(await once(writer, "message"), ["paused"]);
    await writer.terminate();
    const before = slots();
    assert.equal(before.length, 2);
    assert.equal(ledger().length, 4097);
    for (let i = 1; i <= 4105; i++)
      recoverTimedOutShadowWorker(root, i.toString(16).padStart(48, "0"));
    assert.equal(ledger().length, 8193);
    assert.equal(ledger()[0], 4105n);
    assert.equal(ledger()[1], ${tokenTag(first)}n);
    assert.deepEqual(slots(), before);
    const late = start("probe", "${newOwner()}");
    assert.deepEqual(await once(late, "message"), ["paused"]);
    assert.deepEqual(slots(), []);
    await late.terminate();
  `, root, firstClaim(root)], { encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});

test("#236 a worker spawned before growth registers on its first try while the parent is sync-busy", async t => {
  const { root } = fixture(t), { bus, slots } = privateBus();
  const path = firstClaim(root), view = new BigInt64Array(bus);
  const owners = Array.from({ length: 4096 + 256 }, (_, i) => (i + 1).toString(16).padStart(48, "0"));
  // Locate slot zero via a real reservation, then fill the entire private table
  // with owners whose retirements will all be beyond the initial ledger.
  const writer = await pausedRecoveryWorker(t, root, path, owners[4096], "before-intent", undefined, bus);
  const tid = writer.threadId, offset = view.indexOf(ownerKey(owners[4096], tid)) - 1;
  await writer.terminate();
  assert.ok(offset > 1 && view[offset] !== 0n);
  for (let i = 1; i < 256; i++) {
    view.set([BigInt(i), ownerKey(owners[4096 + i], tid)], offset + 2 * i);
  }
  const gate = new Int32Array(new SharedArrayBuffer(4)), spineOwner = newOwner();
  const ledgerKey = "dsh-live-compact.terminatedOwners.v1";
  const inherited = getEnvironmentData(ledgerKey).ring;
  const peer = new Worker(`
    import { readFileSync } from "node:fs";
    import { getEnvironmentData, parentPort, workerData as d } from "node:worker_threads";
    const ring = getEnvironmentData(d.ledgerKey).ring;
    parentPort.postMessage(ring.length);
    Atomics.wait(d.gate, 0, 0, 15000);
    try {
      const { withShadowRoot } = await import(${shadowURL});
      const claim = withShadowRoot(d.root, () => readFileSync(d.path, "utf8"));
      parentPort.postMessage([claim, ring.length, Atomics.load(ring, 0)]);
    } finally {
      Atomics.store(d.gate, 0, 2);
      Atomics.notify(d.gate, 0);
    }
  `, { eval: true, workerData: { root, path, rawPinBus: bus, spineOwner, gate, ledgerKey } });
  t.after(() => peer.terminate());
  assert.deepEqual(await once(peer, "message"), [4097]);
  const result = once(peer, "message");
  for (const owner of owners) recoverTimedOutShadowWorker(root, owner);
  assert.equal(slots().length, 512);
  // No event-loop turn to answer a sync request until the first attempt finishes.
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  assert.notEqual(Atomics.wait(gate, 0, 1, 10000), "timed-out");
  assert.deepEqual(await result, [[process.pid + ":" + spineOwner + "\n", 8193, Atomics.load(inherited, 0)]]);
  assert.equal(getEnvironmentData(ledgerKey).ring, inherited);
  assert.deepEqual(slots(), []);
});

test("#236 a linkless file write carries its rotation owner until private-bus recovery", async t => {
  const { root } = fixture(t), { bus, slots } = privateBus();
  const owner = newOwner(), path = join(root, "raw-0123456789abcdef.txt");
  const writer = new Worker(recoveryWorkerSource, { eval: true, workerData: {
    root, path, phase: "file", spineOwner: owner, rawPinBus: bus, resume: new SharedArrayBuffer(4),
  } });
  t.after(() => writer.terminate());
  const [token] = await once(writer, "message");
  assert.match(token, /^w[0-9a-f]{48}$/);
  const active = [tokenTag(token), ownerKey(owner, writer.threadId)];
  assert.deepEqual(slots(), active);
  await writer.terminate();
  recoverTimedOutShadowWorker(root, owner);
  assert.deepEqual(slots(), active, "parent cannot see this bus");
  await pausedRecoveryWorker(t, root, path, newOwner(), "probe", undefined, bus);
  assert.deepEqual(slots(), []);
});

test("#236 300 sequential terminations on one untracked private bus never saturate it", async t => {
  const { root } = fixture(t), { bus, slots } = privateBus();
  const path = firstClaim(root), peer = newOwner();
  const survivor = await pausedRecoveryWorker(t, root, path, peer, "probe", undefined, bus);
  for (let i = 0; i < 300; i++) {
    const owner = newOwner(), phase = i % 2 ? "before-intent" : "intent";
    const writer = await pausedRecoveryWorker(t, root, path, owner, phase, undefined, bus);
    const active = slots();
    assert.equal(active.length, 2);
    assert.equal(active[1], ownerKey(owner, writer.threadId));
    await writer.terminate();
    assert.equal(recoverTimedOutShadowWorker(root, owner), phase === "intent");
    assert.equal(await probe(survivor, { path }), process.pid + ":" + peer + "\n", "retry " + i);
    assert.deepEqual(slots(), [], "leaked registration after termination " + i);
    assert.ok(!fs.readdirSync(root).some(name => name.startsWith(".spine-rotation.claim-")));
  }
});

test("#236 a surviving private-bus contender retries after the parent marks a terminated publisher", async t => {
  const { bus, slots } = privateBus();
  const { root } = fixture(t);
  let path = firstClaim(root);
  for (let round = 0; round < 5; round++) {
    const owner = newOwner(), peer = newOwner();
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const b = await pausedRecoveryWorker(t, root, path, peer, "retry", gate.buffer, bus);
    const a = await pausedRecoveryWorker(t, root, path, owner, "empty", undefined, bus);
    const marker = intentFor(root, owner, path), key = ownerKey(owner, a.threadId);
    const advance = async value => {
      const reply = once(b, "message");
      Atomics.store(gate, 0, value);
      Atomics.notify(gate, 0);
      return (await reply)[0];
    };
    await a.terminate();
    assert.equal(slots().at(-1), key);
    assert.equal(await advance(1), "intent");
    assert.equal(recoverTimedOutShadowWorker(root, owner), true);
    assert.equal(readFileSync(marker, "utf8"), "terminated\n");
    assert.equal(readFileSync(path, "utf8"), "");
    assert.equal(slots().at(-1), key, "the peer is blocked inside open");
    assert.equal(await advance(2), "lost");
    path = nextClaim(root, path);
    for (let retry = 0; retry < 4; retry++) {
      assert.equal(await probe(b, { path }), process.pid + ":" + peer + "\n");
      assert.deepEqual(slots(), [], "both words of the stale registration must be freed");
      assert.ok(!existsSync(path));
    }
    await b.terminate();
  }
});

test("#236 a live private-bus publisher blocks its peer without verified termination", async t => {
  const { root } = fixture(t);
  const path = firstClaim(root), { bus, slots } = privateBus();
  const owner = newOwner();
  const a = await pausedRecoveryWorker(t, root, path, owner, "empty", undefined, bus);
  const b = await pausedRecoveryWorker(t, root, path, "b".repeat(48), "probe", undefined, bus);
  const marker = intentFor(root, owner), before = slots();
  assert.equal(before.length, 2);
  assert.equal(before[1], ownerKey(owner, a.threadId));
  assert.equal(await probe(b, { owner: "c".repeat(48) }), false);
  for (let i = 0; i < 20; i++) assert.equal(await probe(b, { path }), "ESHADOWBUSY");
  assert.deepEqual(slots(), before);
  assert.equal(readFileSync(marker, "utf8"), "");
  assert.equal(readFileSync(path, "utf8"), "");
  assert.ok(!existsSync(nextClaim(root, path)));
});

for (const phase of ["intent", "empty"]) {
  test("#236 direct private-bus recovery releases the exact slot at " + phase, async t => {
    const { root } = fixture(t);
    const path = firstClaim(root), { bus, slots } = privateBus();
    const owner = newOwner(), peer = newOwner();
    const a = await pausedRecoveryWorker(t, root, path, owner, phase, undefined, bus);
    const b = await pausedRecoveryWorker(t, root, path, peer, "probe", undefined, bus);
    const marker = intentFor(root, owner), before = slots();
    await a.terminate();
    assert.deepEqual(slots(), before);
    for (const text of ["term", "terminated", "terminated\nX", "unknown\n"]) {
      writeFileSync(marker, text);
      assert.equal(await probe(b, { owner }), false);
      if (phase === "empty") assert.equal(await probe(b, { path }), "ESHADOWBUSY");
      assert.deepEqual(slots(), [], "confirmed death frees memory even if the marker is corrupt");
      assert.equal(readFileSync(marker, "utf8"), text);
    }
    writeFileSync(marker, "");
    assert.equal(await probe(b, { owner }), true);
    assert.deepEqual(slots(), []);
    assert.ok(!existsSync(marker));
    if (phase === "empty") assert.equal(readFileSync(path, "utf8"), "released\n");
    else assert.ok(!existsSync(path));
    const target = phase === "empty" ? nextClaim(root, path) : path;
    assert.equal(await probe(b, { path: target }), process.pid + ":" + peer + "\n");
    assert.deepEqual(slots(), []);
  });
}

for (const phase of ["intent", "empty", "partial"]) {
  test("#236 a private-bus peer frees a slot after parent unlink at " + phase, async t => {
    const { root } = fixture(t);
    const path = firstClaim(root), { bus, slots } = privateBus();
    const owner = newOwner(), peer = newOwner();
    const a = await pausedRecoveryWorker(t, root, path, owner, phase, undefined, bus);
    const b = await pausedRecoveryWorker(t, root, path, peer, "probe", undefined, bus);
    const marker = intentFor(root, owner);
    await a.terminate();
    assert.equal(slots().length, 2);
    assert.equal(recoverTimedOutShadowWorker(root, owner), true);
    assert.ok(!existsSync(marker));
    const target = phase === "intent" ? path : nextClaim(root, path);
    assert.equal(await probe(b, { path: target }), process.pid + ":" + peer + "\n");
    assert.deepEqual(slots(), []);
  });
}

test("#236 recovering a dead private-bus contender preserves the live writer's slot and claim", async t => {
  const { root } = fixture(t);
  const path = firstClaim(root), { bus, slots } = privateBus();
  const owner = newOwner(), peer = newOwner(), writer = newOwner();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const a = await pausedRecoveryWorker(t, root, path, owner, "intent", undefined, bus);
  const b = await pausedRecoveryWorker(t, root, path, peer, "probe", undefined, bus);
  const c = await pausedRecoveryWorker(t, root, path, writer, "empty", gate.buffer, bus);
  const deadMarker = intentFor(root, owner), liveMarker = intentFor(root, writer);
  const live = slots().slice(2);
  assert.equal(live.length, 2);
  assert.equal(live[1], ownerKey(writer, c.threadId));
  await a.terminate();
  assert.equal(recoverTimedOutShadowWorker(root, owner), true);
  assert.equal(readFileSync(deadMarker, "utf8"), "terminated\n");
  assert.equal(await probe(b, { path }), "ESHADOWBUSY");
  assert.deepEqual(slots(), live);
  // Replaying recovery must not clear the other writer.
  await probe(b, { owner });
  assert.deepEqual(slots(), live);
  assert.equal(await probe(b, { path }), "ESHADOWBUSY");
  assert.equal(readFileSync(liveMarker, "utf8"), "");
  assert.equal(readFileSync(path, "utf8"), "");
  assert.ok(!existsSync(nextClaim(root, path)));
  const exited = once(c, "exit");
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  assert.deepEqual(await exited, [0]);
  assert.deepEqual(slots(), []);
  assert.equal(await probe(b, { path }), process.pid + ":" + peer + "\n");
});

test("#236 a reused worker slot keeps the live replacement's pending backup", async t => {
  const { root } = fixture(t), path = join(root, "cut-1-abcdef12.txt");
  const bus = shadowRawPinBusBuffer(), view = new BigInt64Array(bus);
  const owner = newOwner(), replacement = newOwner();
  const exiting = await pausedRecoveryWorker(t, root, firstClaim(root), owner, "probe", undefined, bus);
  const state = liveWorkerState(owner, exiting.threadId);
  assert.ok(registerActiveShadowWorkerOwner(owner, exiting.threadId));
  const offset = view.indexOf(tokenTag(owner));
  assert.ok(offset > 1 && view[offset + 1] === state);
  const live = new Worker(`
    import { parentPort, workerData } from "node:worker_threads";
    import { registerLivePendingBackup } from ${shadowURL};
    parentPort.postMessage(registerLivePendingBackup(workerData.path));
    parentPort.once("message", () => {});
  `, { eval: true, workerData: { rawPinBus: bus, spineOwner: replacement, path } });
  t.after(async () => {
    await live.terminate();
    unregisterActiveShadowWorkerOwner(owner);
    unregisterActiveShadowWorkerOwner(replacement);
  });
  assert.deepEqual(await once(live, "message"), [true]);
  assert.equal(isLiveInProcessPendingBackup(path), true);
  const load = Atomics.load;
  let reused = false;
  const mock = t.mock.method(Atomics, "load", (array, i) => {
    const value = load(array, i);
    if (!reused && array.buffer === bus && i === offset + 1 && value === state) {
      // The exit hook saw the old thread ID but has yet to read the owner tag.
      reused = true;
      unregisterActiveShadowWorkerOwner(owner);
      assert.ok(registerActiveShadowWorkerOwner(replacement, live.threadId));
    }
    return value;
  });
  try {
    await exiting.terminate();
  } finally {
    mock.mock.restore();
  }
  assert.ok(reused);
  assert.deepEqual([...view.slice(offset, offset + 2)], [tokenTag(replacement), liveWorkerState(replacement, live.threadId)]);
  assert.equal(isLiveInProcessPendingBackup(path), true);
});

const primary = 5 + 4096 * 2 + 2 * 2048 + 1024 * 3;
const overflow = primary + 512 * 3;
const workerStart = overflow + 512 * 2 + 64;
const cleanerStart = shadowRawPinBusBuffer().byteLength / 8 - 256 * 2;

function liveWorkerState(owner, tid = 0) {
  const bits = (tokenTag(owner) & 0x3fffffffffn) || 1n;
  const tag = bits === 0x3fffffffffn ? bits - 1n : bits;
  return (tag << 24n) | BigInt(tid);
}

function workerClaim(owner, tid) {
  return -(1n << 63n) + liveWorkerState(owner, tid);
}

function workerPublish(owner, tid) {
  return workerClaim(owner, tid) | (1n << 62n);
}

test("#236 a delayed fresh bind cannot overwrite a replacement after retirement", async t => {
  const { root } = fixture(t), path = join(root, "cut-1-abcdef12.txt");
  const previous = shadowRawPinBusBuffer(), { bus, slots } = privateBus(), view = new BigInt64Array(bus);
  attachShadowRawPinBus(bus);
  t.after(() => attachShadowRawPinBus(previous));
  const owner = newOwner(), publisher = newOwner(), replacement = newOwner();
  const exiting = new Worker(idleChildSource, { eval: true });
  t.after(() => exiting.terminate());
  await once(exiting, "message");
  const tid = exiting.threadId, gate = new Int32Array(new SharedArrayBuffer(4));
  const delayed = new Worker(`
    import { parentPort, workerData as d } from "node:worker_threads";
    import { registerActiveShadowWorkerOwner } from ${shadowURL};
    const cas = Atomics.compareExchange;
    function pause(step) {
      parentPort.postMessage(step);
      if (Atomics.wait(d.gate, 0, step, 10000) === "timed-out") throw Error("bind timed out");
    }
    Atomics.compareExchange = (v, i, expected, value) => {
      if (v.buffer !== d.rawPinBus || i !== d.workerStart + 1 || expected !== 0n)
        return cas(v, i, expected, value);
      Atomics.compareExchange = cas;
      pause(0); // Passed the retirement check, but A can still retire before reservation.
      const old = cas(v, i, expected, value);
      if (old !== 0n) throw Error("reservation failed");
      pause(1); // Reserved word 1, still before the tag store.
      return old;
    };
    parentPort.postMessage(registerActiveShadowWorkerOwner(d.owner, d.tid));
  `, { eval: true, workerData: { rawPinBus: bus, spineOwner: publisher, owner, tid, workerStart, gate } });
  t.after(() => delayed.terminate());
  const resume = async step => {
    const reply = once(delayed, "message");
    Atomics.store(gate, 0, step);
    Atomics.notify(gate, 0);
    return (await reply)[0];
  };
  assert.deepEqual(await once(delayed, "message"), [0]);
  await exiting.terminate();
  recoverTimedOutShadowWorker(root, owner);
  assert.equal(await resume(1), 1);
  const reserved = [0n, workerPublish(publisher, delayed.threadId)];
  const pair = offset => [...view.slice(offset, offset + 2)];
  const before = pair(workerStart);
  recoverTimedOutShadowWorker(root, owner); // Reconcile while the registering thread is paused.
  const after = pair(workerStart);
  const live = new Worker(`
    import { parentPort, workerData as d, threadId } from "node:worker_threads";
    import { registerActiveShadowWorkerOwner, registerLivePendingBackup } from ${shadowURL};
    parentPort.postMessage(registerActiveShadowWorkerOwner(d.spineOwner, threadId) && registerLivePendingBackup(d.path));
    parentPort.once("message", () => {});
  `, { eval: true, workerData: { rawPinBus: bus, spineOwner: replacement, path } });
  t.after(() => live.terminate());
  assert.deepEqual(await once(live, "message"), [true]);
  const offset = view.indexOf(tokenTag(replacement), workerStart);
  assert.ok(offset >= workerStart);
  const registration = pair(offset);
  const pending = view.slice(primary, overflow + 512 * 2);
  assert.ok(pending.includes(tokenTag(replacement)));
  assert.equal(isLiveInProcessPendingBackup(path), true);
  const exited = once(delayed, "exit");
  const registered = await resume(2);
  assert.deepEqual(await exited, [0]);
  assert.deepEqual(pair(offset), registration, "the resumed tag store must never overwrite B");
  assert.deepEqual(registration, [tokenTag(replacement), liveWorkerState(replacement, live.threadId)]);
  assert.equal(registered, false);
  assert.deepEqual(before, reserved);
  assert.deepEqual(after, reserved);
  assert.equal(offset, workerStart + 2);
  assert.deepEqual(pair(workerStart), [0n, 0n]);
  assert.equal(registerActiveShadowWorkerOwner(owner, tid), false);
  assert.deepEqual(view.slice(primary, overflow + 512 * 2), pending);
  assert.equal(isLiveInProcessPendingBackup(path), true);
  await live.terminate();
  assert.equal(isLiveInProcessPendingBackup(path), false);
  assert.deepEqual(slots(), []);
});

test("#236 a stale unbound cleaner cannot claim a replacement's unbound slot", t =>
  checkUnboundReuse(t, "clean"));

test("#236 a stale unbound-to-bound upgrade cannot bind a replacement to the exiting thread", t =>
  checkUnboundReuse(t, "bind"));

async function checkUnboundReuse(t, operation) {
  const { root } = fixture(t), path = join(root, "cut-1-abcdef12.txt");
  const previous = shadowRawPinBusBuffer(), { bus } = privateBus(), view = new BigInt64Array(bus);
  attachShadowRawPinBus(bus);
  t.after(() => attachShadowRawPinBus(previous));
  const owner = newOwner(), replacement = newOwner(), bind = operation === "bind";
  assert.ok(registerActiveShadowWorkerOwner(owner));
  assert.equal(view[workerStart], tokenTag(owner));
  const unbound = view[workerStart + 1], gate = new Int32Array(new SharedArrayBuffer(4));
  const stale = new Worker(`
    import { parentPort, workerData as d, threadId } from "node:worker_threads";
    import { recoverTimedOutShadowWorker, registerActiveShadowWorkerOwner } from ${shadowURL};
    const cas = Atomics.compareExchange;
    let claimed;
    Atomics.compareExchange = (v, i, expected, value) => {
      if (v.buffer !== d.rawPinBus || i !== d.workerStart + 1 || expected !== d.unbound)
        return cas(v, i, expected, value);
      Atomics.compareExchange = cas;
      parentPort.postMessage("before CAS");
      if (Atomics.wait(d.gate, 0, 0, 10000) === "timed-out") throw Error("reuse timed out");
      const old = cas(v, i, expected, value);
      claimed = old === expected;
      if (!d.bind) {
        // Die immediately after the CAS, before the cleaner can recheck word 0.
        parentPort.postMessage({ claimed });
        Atomics.wait(d.gate, 0, 1, 10000);
        throw Error("cleaner was not terminated");
      }
      return old;
    };
    if (d.bind) {
      const registered = registerActiveShadowWorkerOwner(d.owner, threadId);
      parentPort.postMessage({ claimed, registered });
    } else {
      recoverTimedOutShadowWorker(d.root, d.owner);
      throw Error("cleaner never attempted the claim");
    }
  `, { eval: true, workerData: {
    rawPinBus: bus, spineOwner: bind ? owner : newOwner(), owner, root, workerStart, unbound, gate, bind,
  } });
  t.after(() => { if (stale.threadId !== -1) return stale.terminate(); });
  assert.deepEqual(await once(stale, "message"), ["before CAS"]);
  if (bind) unregisterActiveShadowWorkerOwner(owner);
  else recoverTimedOutShadowWorker(root, owner);
  assert.deepEqual([...view.slice(workerStart, workerStart + 2)], [0n, 0n]);
  const live = new Worker(`
    import { parentPort, workerData as d } from "node:worker_threads";
    import { registerActiveShadowWorkerOwner, registerLivePendingBackup } from ${shadowURL};
    parentPort.postMessage(registerActiveShadowWorkerOwner(d.spineOwner) && registerLivePendingBackup(d.path));
    parentPort.once("message", () => {});
  `, { eval: true, workerData: { rawPinBus: bus, spineOwner: replacement, path } });
  t.after(() => live.terminate());
  assert.deepEqual(await once(live, "message"), [true]);
  assert.equal(view[workerStart], tokenTag(replacement));
  const pending = view.slice(primary, overflow + 512 * 2);
  assert.ok(pending.includes(tokenTag(replacement)));
  assert.equal(isLiveInProcessPendingBackup(path), true);
  const result = once(stale, "message"), exited = once(stale, "exit");
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  const [{ claimed, registered }] = await result;
  if (!bind) await stale.terminate();
  await exited;
  assert.equal(claimed, false);
  if (bind) assert.equal(registered, false);
  assert.equal(unbound, liveWorkerState(owner));
  assert.deepEqual([...view.slice(workerStart, workerStart + 2)], [tokenTag(replacement), liveWorkerState(replacement)]);
  assert.deepEqual(view.slice(primary, overflow + 512 * 2), pending);
  assert.equal(isLiveInProcessPendingBackup(path), true);
}

const idleChildSource = `
  import { parentPort } from "node:worker_threads";
  parentPort.postMessage("ready");
  parentPort.once("message", () => {});
`;

function nestedExitParent(t, bus, spineOwner, childOwner, run, data = {}) {
  const parent = new Worker(`
    import { once } from "node:events";
    import { parentPort, Worker, workerData as d } from "node:worker_threads";
    import { registerActiveShadowWorkerOwner, unregisterActiveShadowWorkerOwner } from ${shadowURL};
    const view = new BigInt64Array(d.rawPinBus);
    const child = new Worker(d.source, { eval: true });
    await once(child, "message");
    const tid = BigInt(child.threadId);
    const bound = d.unbound | tid;
    if (!registerActiveShadowWorkerOwner(d.childOwner) || view[d.workerStart + 1] !== d.unbound ||
        !registerActiveShadowWorkerOwner(d.childOwner, child.threadId) || view[d.workerStart + 1] !== bound)
      throw Error("worker registration did not upgrade in place");
    const cas = Atomics.compareExchange;
    ${run}
  `, { eval: true, workerData: {
    rawPinBus: bus, spineOwner, childOwner, unbound: liveWorkerState(childOwner),
    source: idleChildSource, workerStart, cleanerStart, ...data,
  } });
  t.after(() => { if (parent.threadId !== -1) return parent.terminate(); });
  return parent;
}

test("#236 nested exit never publishes a reused worker's tag before claiming the slot", async t => {
  const { root } = fixture(t), path = join(root, "cut-1-abcdef12.txt");
  const previous = shadowRawPinBusBuffer(), { bus } = privateBus(), view = new BigInt64Array(bus);
  attachShadowRawPinBus(bus);
  t.after(() => attachShadowRawPinBus(previous));
  const replacement = newOwner();
  const live = new Worker(`
    import { parentPort, workerData } from "node:worker_threads";
    import { registerLivePendingBackup } from ${shadowURL};
    parentPort.postMessage(registerLivePendingBackup(workerData.path));
    parentPort.once("message", () => {});
  `, { eval: true, workerData: { rawPinBus: bus, spineOwner: replacement, path } });
  t.after(() => live.terminate());
  assert.deepEqual(await once(live, "message"), [true]);
  const pending = view.slice(primary, overflow);
  assert.ok(pending.includes(tokenTag(replacement)));
  const parent = nestedExitParent(t, bus, newOwner(), newOwner(), `
    const load = Atomics.load, store = Atomics.store, published = [];
    Atomics.load = (array, i) => {
      const state = load(array, i);
      if (array.buffer === d.rawPinBus && i === d.workerStart + 1 && state === bound) {
        Atomics.load = load;
        unregisterActiveShadowWorkerOwner(d.childOwner);
        if (!registerActiveShadowWorkerOwner(d.replacement, d.replacementTid)) throw Error("reuse failed");
        // The exit hook still has the old tid and will now read the replacement tag.
        Atomics.store = (v, j, value) => {
          if (v.buffer === d.rawPinBus && j >= d.cleanerStart) published.push(value);
          return store(v, j, value);
        };
        Atomics.compareExchange = (v, j, expected, value) => {
          if (v.buffer === d.rawPinBus && j === d.workerStart + 1 && expected === bound) {
            parentPort.postMessage(published);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
            throw Error("parent was not terminated");
          }
          return cas(v, j, expected, value);
        };
      }
      return state;
    };
    await child.terminate();
    throw Error("parent never attempted the stale claim");
  `, { replacement, replacementTid: live.threadId });
  assert.deepEqual(await once(parent, "message"), [[]]);
  assert.ok(!view.subarray(cleanerStart).some(Boolean));
  const registration = [tokenTag(replacement), liveWorkerState(replacement, live.threadId)];
  assert.deepEqual([...view.slice(workerStart, workerStart + 2)], registration);
  await parent.terminate();
  assert.deepEqual([...view.slice(workerStart, workerStart + 2)], registration);
  assert.deepEqual(view.slice(primary, overflow), pending);
  assert.equal(isLiveInProcessPendingBackup(path), true);
});

test("#236 nested worker cleanup needs only the last cleaner slot and retains targets when full", async t => {
  const { root } = fixture(t), path = join(root, "cut-1-abcdef12.txt");
  const previous = shadowRawPinBusBuffer();
  t.after(() => attachShadowRawPinBus(previous));
  for (const full of [false, true]) {
    const { bus } = privateBus(), view = new BigInt64Array(bus), last = cleanerStart + 255 * 2;
    const parentOwner = newOwner(), childOwner = newOwner(), childTag = tokenTag(childOwner);
    attachShadowRawPinBus(bus);
    for (let i = cleanerStart; i < last; i += 2)
      view.set([tokenTag(newOwner()), ownerKey(newOwner(), 0)], i);
    const occupied = view.slice(cleanerStart, last);
    view.set([tokenTag(path), 1n, childTag], primary);
    view.set([childTag, 1n], overflow);
    const parent = nestedExitParent(t, bus, parentOwner, childOwner, `
      // At 256/256 the child also left a cleaner reservation to reclaim.
      if (d.full) view.set([d.childTag, d.childKeyPrefix | tid], d.last);
      const reservations = [];
      Atomics.compareExchange = (v, i, expected, value) => {
        const old = cas(v, i, expected, value);
        if (v.buffer === d.rawPinBus && i >= d.cleanerStart && expected === 0n && old === 0n)
          reservations.push([i, value]);
        return old;
      };
      await child.terminate();
      parentPort.postMessage(reservations);
      parentPort.once("message", () => {});
    `, { full, last, childTag, childKeyPrefix: BigInt.asIntN(64, ownerTag(childOwner) << 24n) });
    const [reservations] = await once(parent, "message");
    const key = ownerKey(parentOwner, parent.threadId);
    assert.deepEqual(reservations, full ? [] : [[last + 1, key]]);
    assert.deepEqual(view.slice(cleanerStart, last), occupied);
    const probes = () => [isLiveInProcessPendingBackup(path), isLiveInProcessPendingBackup(path + ".other")];
    if (full) {
      assert.deepEqual([...view.slice(workerStart, workerStart + 2)], [childTag, workerClaim(parentOwner, parent.threadId)]);
      assert.deepEqual([...view.slice(last)], [childTag, key]);
      assert.deepEqual(probes(), [true, true]);
      await parent.terminate();
    }
    // With one free slot the parent must finish before its own exit hook can help.
    assert.deepEqual(probes(), [false, false]);
    assert.ok(!view.subarray(primary, workerStart + 256 * 2).some(Boolean));
    assert.deepEqual([...view.slice(last)], [0n, 0n]);
    assert.deepEqual(view.slice(cleanerStart, last), occupied);
    if (!full) await parent.terminate();
  }
});

function pendingPeer(t, bus) {
  const peer = new Worker(`
    import { parentPort, workerData } from "node:worker_threads";
    import { attachShadowRawPinBus, isLiveInProcessPendingBackup } from ${shadowURL};
    attachShadowRawPinBus(workerData.bus);
    parentPort.on("message", path => parentPort.postMessage(isLiveInProcessPendingBackup(path)));
  `, { eval: true, workerData: { spineOwner: newOwner(), bus } });
  t.after(() => peer.terminate());
  return peer;
}

// A managed owner token suppresses standalone ACTIVE_WORKERS registration.
// Stop immediately after the selected successful CAS, before the next store.
const interruptedCleanerSource = `
  import { parentPort, workerData as d } from "node:worker_threads";
  import { recoverTimedOutShadowWorker } from ${shadowURL};
  const cas = Atomics.compareExchange;
  Atomics.compareExchange = (view, i, expected, value) => {
    const previous = cas(view, i, expected, value);
    if (view.buffer === d.rawPinBus && i === d.ownerWord && previous === expected && expected === d.expected) {
      parentPort.postMessage(value);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
      throw Error("cleaner was not terminated");
    }
    return previous;
  };
  recoverTimedOutShadowWorker(d.root, d.deadOwner);
  throw Error("cleaner never claimed the pending slot");
`;

// Only the automatic case lets the immediate parent's exit hook see the bus.
// The test thread never attaches it, so explicit recovery needs a surviving peer.
function nestedInterruptionParent(t, automatic, source, child) {
  const parent = new Worker(`
    import { once } from "node:events";
    import { parentPort, Worker, workerData as d } from "node:worker_threads";
    import ${shadowURL};
    const child = new Worker(d.source, { eval: true, workerData: d.child });
    const [tag] = await once(child, "message");
    parentPort.postMessage([tag, BigInt(child.threadId)]);
    await once(parentPort, "message");
    await child.terminate();
  `, { eval: true, workerData: {
    spineOwner: newOwner(), rawPinBus: automatic ? child.rawPinBus : undefined, source, child,
  } });
  t.after(() => { if (parent.threadId !== -1) return parent.terminate(); });
  return parent;
}

for (const automatic of [true, false]) {
  const mode = automatic ? "automatic nested worker exit" : "explicit recovery on an untracked private bus";
  test("#236 interrupted publisher is reclaimed without sweeping a live target by " + mode, async t => {
    const { root } = fixture(t), path = join(root, "cut-1-abcdef12.txt");
    const { bus, slots } = privateBus(), view = new BigInt64Array(bus);
    const target = newOwner(), targetTag = tokenTag(target), publisher = newOwner();
    const liveTarget = new Worker(`
      import { parentPort, workerData as d } from "node:worker_threads";
      import { registerLivePendingBackup, isLiveInProcessPendingBackup } from ${shadowURL};
      parentPort.postMessage(registerLivePendingBackup(d.path));
      parentPort.on("message", path => parentPort.postMessage(isLiveInProcessPendingBackup(path)));
    `, { eval: true, workerData: { rawPinBus: bus, spineOwner: target, path } });
    t.after(() => liveTarget.terminate());
    assert.deepEqual(await once(liveTarget, "message"), [true]);
    const pending = view.slice(primary, overflow + 512 * 2);
    assert.ok(pending.includes(targetTag));

    const parent = nestedInterruptionParent(t, automatic, `
      import { parentPort, workerData as d } from "node:worker_threads";
      import { registerActiveShadowWorkerOwner } from ${shadowURL};
      const store = Atomics.store;
      Atomics.store = (v, i, value) => {
        const result = store(v, i, value);
        if (v.buffer === d.rawPinBus && i === d.workerStart) {
          parentPort.postMessage(value);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
          throw Error("publisher was not terminated");
        }
        return result;
      };
      registerActiveShadowWorkerOwner(d.target, d.targetTid);
      throw Error("publisher never stored the target tag");
    `, { rawPinBus: bus, spineOwner: publisher, workerStart, target, targetTid: liveTarget.threadId });
    const [[tag, tid]] = await once(parent, "message");
    const pair = () => [...view.slice(workerStart, workerStart + 2)];
    const publishing = [targetTag, workerPublish(publisher, tid)];
    assert.equal(tag, targetTag);
    assert.deepEqual(pair(), publishing);
    const exited = once(parent, "exit");
    parent.postMessage("terminate");
    assert.deepEqual(await exited, [0]);
    if (automatic) {
      assert.deepEqual(pair(), [0n, 0n], "the exit hook alone must release the slot");
    } else {
      assert.deepEqual(pair(), publishing, "the private bus must await explicit recovery");
      recoverTimedOutShadowWorker(root, publisher);
    }
    assert.equal(await probe(liveTarget, path), true);
    assert.deepEqual(pair(), [0n, 0n]);
    assert.deepEqual(view.slice(primary, overflow + 512 * 2), pending);
    assert.deepEqual(slots(), [...pending.filter(Boolean)]);
  });

  test("#236 interrupted pending cleaner is reclaimed by " + mode, async t => {
    const { root } = fixture(t), { bus, slots } = privateBus();
    const view = new BigInt64Array(bus), cleaners = view.subarray(cleanerStart);
    const peer = pendingPeer(t, bus);
    const unrelated = join(root, "unrelated");
    assert.equal(await probe(peer, unrelated), false);

    // Each synchronous sweep can be stopped at only one of its two claims.
    for (const offset of [primary, overflow]) {
      const deadOwner = newOwner(), deadTag = tokenTag(deadOwner), cleanerOwner = newOwner();
      const cleanerTag = tokenTag(cleanerOwner), ownerWord = offset === primary ? offset + 2 : offset;
      view.set(offset === primary ? [123n, 1n, deadTag] : [deadTag, 1n], offset);
      const parent = nestedInterruptionParent(t, automatic, interruptedCleanerSource, {
        root, rawPinBus: bus, spineOwner: cleanerOwner, ownerWord, deadOwner, expected: deadTag,
      });
      const [[claimed, tid]] = await once(parent, "message");
      assert.equal(claimed, cleanerTag);
      assert.equal(view[ownerWord], cleanerTag);
      assert.equal(view[offset + 1], 1n);
      const key = ownerKey(cleanerOwner, tid);
      assert.deepEqual([...cleaners.filter(Boolean)], [cleanerTag, key]);
      assert.equal(await probe(peer, unrelated), offset === overflow);
      const exited = once(parent, "exit");
      parent.postMessage("terminate");
      assert.deepEqual(await exited, [0]);
      if (!automatic) {
        assert.equal(view[ownerWord], cleanerTag);
        assert.deepEqual([...cleaners.filter(Boolean)], [cleanerTag, key]);
        recoverTimedOutShadowWorker(root, cleanerOwner);
      }
      assert.equal(await probe(peer, unrelated), false);
      assert.deepEqual([...view.slice(primary, primary + 3)], [0n, 0n, 0n]);
      assert.deepEqual([...view.slice(overflow, overflow + 2)], [0n, 0n]);
      assert.ok(!cleaners.some(Boolean));
      assert.deepEqual(slots(), []);
    }
  });
}

test("#236 a fresh peer reclaims private cleaner reservations before publication and after clearing", async t => {
  const { root } = fixture(t);
  for (const offset of [primary, overflow]) {
    for (const beforePublish of [true, false]) {
      const { bus, slots } = privateBus(), view = new BigInt64Array(bus);
      const deadOwner = newOwner(), spineOwner = newOwner();
      const pending = offset === primary ? [123n, 1n, tokenTag(deadOwner)] : [tokenTag(deadOwner), 1n];
      view.set(pending, offset);
      const cleaner = new Worker(interruptedCleanerSource, { eval: true, workerData: {
        root, rawPinBus: bus, spineOwner, deadOwner,
        ownerWord: beforePublish ? cleanerStart + 1 : cleanerStart,
        expected: beforePublish ? 0n : tokenTag(spineOwner),
      } });
      t.after(() => { if (cleaner.threadId !== -1) return cleaner.terminate(); });
      const key = ownerKey(spineOwner, cleaner.threadId);
      const [published] = await once(cleaner, "message");
      await cleaner.terminate();
      assert.equal(published, beforePublish ? key : 0n);
      assert.deepEqual([...view.slice(cleanerStart, cleanerStart + 2)], [0n, key]);
      const stranded = beforePublish ? [...pending, key] : [key];
      assert.deepEqual(slots(), stranded);
      recoverTimedOutShadowWorker(root, spineOwner);
      assert.deepEqual(slots(), stranded, "the host never attached this bus");
      const peer = pendingPeer(t, bus);
      assert.equal(await probe(peer, join(root, "unrelated")), false);
      assert.deepEqual(slots(), []);
      await peer.terminate();
    }
  }
});

test("#236 a grandparent recovers a parent interrupted during a child cleaner or worker handoff", async t => {
  await checkGrandparentRecovery(t, [cleanerStart + 1, primary + 2]);
});

test("#236 grandparent recovers both a claimed worker and a cleared tag awaiting state release", async t => {
  await checkGrandparentRecovery(t, [workerStart + 1, workerStart]);
});

async function checkGrandparentRecovery(t, stopWords) {
  const { root } = fixture(t), previous = shadowRawPinBusBuffer();
  for (const automatic of [true, false]) {
    for (const stopAt of stopWords) {
      const fromWorker = stopAt !== cleanerStart + 1;
      const { bus, slots } = privateBus(), view = new BigInt64Array(bus);
      const parentOwner = newOwner(), childOwner = newOwner(), deadOwner = newOwner();
      const childTag = tokenTag(childOwner);
      // The child already owns overflow. In the cleaner case it also takes
      // the primary slot mid-sweep. Never put childTag in the retirement ledger.
      view.set([123n, 1n, fromWorker ? childTag : tokenTag(deadOwner)], primary);
      view.set([childTag, 1n], overflow);
      if (automatic) attachShadowRawPinBus(bus);
      try {
        const parent = new Worker(`
          import { once } from "node:events";
          import { parentPort, Worker, workerData as d } from "node:worker_threads";
          import { registerActiveShadowWorkerOwner } from ${shadowURL};
          const child = new Worker(d.source, { eval: true, workerData: d.child });
          await once(child, "message");
          if (d.fromWorker && !registerActiveShadowWorkerOwner(d.child.spineOwner, child.threadId))
            throw Error("worker registration failed");
          const cas = Atomics.compareExchange;
          Atomics.compareExchange = (view, i, expected, value) => {
            const old = cas(view, i, expected, value);
            if (view.buffer === d.rawPinBus && i === d.stopAt && old === expected && expected !== 0n) {
              parentPort.postMessage("handoff");
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
              throw Error("parent was not terminated");
            }
            return old;
          };
          await child.terminate();
          throw Error("parent never took over the child slot");
        `, { eval: true, workerData: {
          rawPinBus: bus, spineOwner: parentOwner, fromWorker, stopAt,
          source: fromWorker ? idleChildSource : interruptedCleanerSource,
          child: { root, rawPinBus: bus, spineOwner: childOwner, deadOwner,
            ownerWord: primary + 2, expected: tokenTag(deadOwner) },
        } });
        t.after(() => { if (parent.threadId !== -1) return parent.terminate(); });
        assert.deepEqual(await once(parent, "message"), ["handoff"]);
        const key = ownerKey(parentOwner, parent.threadId), claim = workerClaim(parentOwner, parent.threadId);
        const midSweep = stopAt === primary + 2, cleared = stopAt === workerStart;
        const pendingOwner = midSweep ? tokenTag(parentOwner) : childTag;
        const worker = fromWorker ? [cleared ? 0n : childTag, claim] : [0n, 0n];
        const cleaner = midSweep || !fromWorker ? [pendingOwner, key] : [0n, 0n];
        const pending = cleared ? [] : [123n, 1n, pendingOwner, childTag, 1n];
        const stranded = [...pending, ...worker, ...cleaner].filter(Boolean);
        assert.ok(claim < 0n);
        assert.deepEqual([...view.slice(workerStart, workerStart + 2)], worker);
        assert.deepEqual([...view.slice(cleanerStart, cleanerStart + 2)], cleaner);
        assert.deepEqual(slots(), stranded);
        await parent.terminate();
        if (automatic) {
          assert.deepEqual(slots(), [], "exit hook alone must recover the child");
          assert.equal(isLiveInProcessPendingBackup(join(root, "unrelated")), false);
        } else {
          assert.deepEqual(slots(), stranded);
          recoverTimedOutShadowWorker(root, parentOwner);
          assert.deepEqual(slots(), stranded, "private bus awaits a fresh peer");
          const peer = pendingPeer(t, bus);
          assert.equal(await probe(peer, join(root, "unrelated")), false);
          assert.deepEqual(slots(), []);
          await peer.terminate();
        }
        assert.deepEqual([...view.slice(workerStart, workerStart + 2)], [0n, 0n]);
        assert.deepEqual([...view.slice(primary, primary + 3)], [0n, 0n, 0n]);
        assert.deepEqual([...view.slice(overflow, overflow + 2)], [0n, 0n]);
      } finally {
        if (automatic) attachShadowRawPinBus(previous);
      }
    }
  }
}

// Pause the first cleaner just before it writes the slot. Intercept both
// guarded and unconditional writes so the same schedule exercises a regression.
function beforeFirstSlotWrite(t, view, offset, width, reuse) {
  const mocks = ["compareExchange", "store"].map(method => {
    const original = Atomics[method];
    return t.mock.method(Atomics, method, (array, i, ...args) => {
      if (array.buffer === view.buffer && i >= offset && i < offset + width) {
        for (const mock of mocks) mock.mock.restore();
        reuse();
      }
      return original(array, i, ...args);
    });
  });
}

test("#236 nested recovery can collect dead buses without invalidating the outer visit", t => {
  const { root } = fixture(t), previous = shadowRawPinBusBuffer();
  t.after(() => attachShadowRawPinBus(previous));
  const stale = new Set([privateBus().bus, privateBus().bus]);
  for (const buffer of stale) attachShadowRawPinBus(buffer);
  const { bus } = privateBus();
  attachShadowRawPinBus(bus);

  // As in the delayed exit hook below, interrupt the first slot write with
  // explicit recovery. Make two prior registrations expire without timing GC.
  const owner = newOwner(), path = join(root, "cut-1-abcdef12.txt");
  const view = new BigInt64Array(bus), before = view.slice();
  assert.ok(registerLivePendingBackup(path));
  const offset = view.findIndex((word, i) => word !== before[i]);
  assert.ok(offset > 1);
  view[offset + 2] = tokenTag(owner);
  const deref = WeakRef.prototype.deref;
  t.mock.method(WeakRef.prototype, "deref", function () {
    const target = deref.call(this);
    return stale.has(target) ? undefined : target;
  });
  let nested = 0;
  beforeFirstSlotWrite(t, view, offset, 3, () => {
    nested++;
    recoverTimedOutShadowWorker(root, owner);
  });
  recoverTimedOutShadowWorker(root, owner);
  assert.equal(nested, 1);
  assert.equal(isLiveInProcessPendingBackup(path), false);
});

for (const overflow of [false, true]) {
  const table = overflow ? "LIVE_PENDING_OVERFLOW" : "LIVE_PENDING";
  test("#236 a delayed exit hook preserves a replacement's reused " + table + " slot", async t => {
    const { root } = fixture(t), path = join(root, "cut-1-abcdef12.txt");
    const previous = shadowRawPinBusBuffer(), { bus } = privateBus();
    attachShadowRawPinBus(bus);
    t.after(() => attachShadowRawPinBus(previous));
    const view = new BigInt64Array(bus), owner = newOwner();
    const exiting = await pausedRecoveryWorker(t, root, firstClaim(root), owner, "probe", undefined, bus);
    assert.ok(registerActiveShadowWorkerOwner(owner, exiting.threadId));
    if (overflow) {
      for (let i = 0; i < 512; i++) assert.ok(registerLivePendingBackup(join(root, "fill-" + i)));
    }

    // Seed the dead registration in the exact slot the replacement will pick,
    // including the owner-dependent starting bucket for overflow.
    const before = view.slice();
    assert.ok(registerLivePendingBackup(path));
    const offset = view.findIndex((word, i) => word !== before[i]);
    const width = overflow ? 2 : 3;
    const replacement = view.slice(offset, offset + width);
    assert.equal(replacement[1], 1n);
    assert.equal(isLiveInProcessPendingBackup(path + ".other"), overflow);
    view[offset + (overflow ? 0 : 2)] = tokenTag(owner);

    beforeFirstSlotWrite(t, view, offset, width, () => {
      recoverTimedOutShadowWorker(root, owner);
      assert.equal(isLiveInProcessPendingBackup(path), false);
      assert.ok(registerLivePendingBackup(path));
      assert.deepEqual(view.slice(offset, offset + width), replacement);
    });
    await exiting.terminate();
    assert.equal(isLiveInProcessPendingBackup(path), true);
    assert.deepEqual(view.slice(offset, offset + width), replacement);
  });
}

test("#236 a delayed unregister preserves both words of a reused ACTIVE_WORKERS slot", t => {
  const view = new BigInt64Array(shadowRawPinBusBuffer());
  const owner = newOwner(), replacement = newOwner();
  t.after(() => {
    unregisterActiveShadowWorkerOwner(owner);
    unregisterActiveShadowWorkerOwner(replacement);
  });
  assert.ok(registerActiveShadowWorkerOwner(owner, 101));
  const offset = view.indexOf(tokenTag(owner));
  assert.ok(offset > 1 && view[offset + 1] === liveWorkerState(owner, 101));
  beforeFirstSlotWrite(t, view, offset, 2, () => {
    unregisterActiveShadowWorkerOwner(owner);
    assert.ok(registerActiveShadowWorkerOwner(replacement, 102));
  });
  unregisterActiveShadowWorkerOwner(owner);
  assert.deepEqual([...view.slice(offset, offset + 2)], [tokenTag(replacement), liveWorkerState(replacement, 102)]);
});

test("#236 a delayed exit hook cannot erase a slot reused after explicit recovery", async t => {
  const { root } = fixture(t);
  const bus = shadowRawPinBusBuffer(), view = new BigInt64Array(bus), owner = newOwner();
  const worker = await pausedRecoveryWorker(t, root, firstClaim(root), owner, "intent", undefined, bus);
  const key = ownerKey(owner, worker.threadId), index = view.indexOf(key);
  const replacement = ownerKey(newOwner(), 0);
  assert.ok(index > 1 && view[index - 1] !== 0n);
  const load = Atomics.load;
  let reused = false;
  const mock = t.mock.method(Atomics, "load", (array, i) => {
    const value = load(array, i);
    if (!reused && array.buffer === bus && i === index && value === key) {
      // Interleave recovery and the next reservation just after the hook reads the old owner key.
      reused = true;
      recoverTimedOutShadowWorker(root, owner);
      assert.equal(Atomics.compareExchange(view, index, 0n, replacement), 0n);
      Atomics.store(view, index - 1, 123n);
    }
    return value;
  });
  try {
    await worker.terminate();
    assert.ok(reused);
    assert.deepEqual([...view.slice(index - 1, index + 1)], [123n, replacement]);
  } finally {
    mock.mock.restore();
    if (view[index] === replacement) view.fill(0n, index - 1, index + 1);
  }
});

test("#236 a delayed cleaner cannot zero a reused owner after clearing the old write tag", async t => {
  const { root } = fixture(t), bus = shadowRawPinBusBuffer(), owner = newOwner();
  const writer = await pausedRecoveryWorker(t, root, firstClaim(root), owner, "before-intent", undefined, bus);
  const view = new BigInt64Array(bus), index = view.indexOf(ownerKey(owner, writer.threadId)) - 1;
  const replacement = ownerKey(newOwner(), 0);
  assert.ok(index > 1);
  const cas = Atomics.compareExchange;
  let reused = false;
  const mock = t.mock.method(Atomics, "compareExchange", (array, i, expected, value) => {
    const previous = cas(array, i, expected, value);
    if (!reused && array.buffer === bus && i === index && previous === expected && value === 0n) {
      reused = true;
      recoverTimedOutShadowWorker(root, owner);
      assert.equal(cas(view, index + 1, 0n, replacement), 0n);
      Atomics.store(view, index, 123n);
    }
    return previous;
  });
  try {
    await writer.terminate();
    assert.ok(reused);
    assert.deepEqual([...view.slice(index, index + 2)], [123n, replacement]);
  } finally {
    mock.mock.restore();
    if (view[index + 1] === replacement) view.fill(0n, index, index + 2);
  }
});

for (const shared of [false, true]) {
  test("#236 live publisher blocks retries until normal exit on a " + (shared ? "shared" : "private") + " bus", async t => {
    const { root } = fixture(t);
    const path = firstClaim(root), gate = new Int32Array(new SharedArrayBuffer(4));
    const worker = await pausedRecoveryWorker(t, root, path, "b".repeat(48), "empty", gate.buffer,
      shared ? shadowRawPinBusBuffer() : undefined);
    for (let i = 0; i < 10; i++) {
      assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" });
    }
    assert.equal(readFileSync(path, "utf8"), "");
    const exited = once(worker, "exit");
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    assert.deepEqual(await exited, [0]);
    assert.equal(withShadowRoot(root, () => "acquired"), "acquired");
  });
}

test("#236 a losing competitor cannot strand a terminated worker's empty claim", async t => {
  const { root } = fixture(t);
  const path = firstClaim(root), owner = newOwner(), peer = newOwner();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const b = await pausedRecoveryWorker(t, root, path, peer, "compete", gate.buffer);
  const a = await pausedRecoveryWorker(t, root, path, owner, "empty");
  await a.terminate();
  const advance = value => { Atomics.store(gate, 0, value); Atomics.notify(gate, 0); };
  const intent = once(b, "message");
  advance(1);
  assert.deepEqual(await intent, ["intent"]);
  assert.equal(readFileSync(path, "utf8"), "");
  assert.equal(fs.readdirSync(root).filter(name => name.includes(".wx-")).length, 2);
  recoverTimedOutShadowWorker(root, owner);
  assert.equal(readFileSync(path, "utf8"), "");
  assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" });
  const lost = once(b, "message"), exited = once(b, "exit");
  advance(2);
  assert.deepEqual(await lost, ["EEXIST"]);
  assert.deepEqual(await exited, [0]);
  assert.ok(!fs.readdirSync(root).some(name => name.includes(peer)));
  assert.equal(withShadowRoot(root, () => "C acquired"), "C acquired");
});

for (const successor of [false, true]) {
  test("#236 terminated pre-open intent is cleaned " + (successor ? "after a successor dies empty" : "without a claim"), async t => {
    const { root } = fixture(t);
    const path = firstClaim(root), owner = newOwner();
    const worker = await pausedRecoveryWorker(t, root, path, owner, "intent");
    const intents = () => fs.readdirSync(root).filter(name => name.includes(".wx-" + process.pid + "-" + owner + "-"));
    assert.equal(intents().length, 1);
    assert.ok(!existsSync(path));
    await worker.terminate();
    if (successor) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { withShadowRoot } from ${shadowURL};
        const open = fs.openSync;
        fs.openSync = (p, flags, ...rest) => {
          const fd = open(p, flags, ...rest);
          if (p === process.argv[2] && flags === "wx") process.exit(42);
          return fd;
        };
        syncBuiltinESMExports();
        withShadowRoot(process.argv[1], () => {});
      `, root, path], { encoding: "utf8", timeout: 10000 });
      assert.equal(child.status, 42, child.stderr);
      assert.equal(readFileSync(path, "utf8"), "");
      assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" });
    }
    const peer = path + ".wx-" + process.pid + "-" + "e".repeat(48) + "-01234567";
    if (!successor) writeFileSync(peer, "");
    assert.equal(recoverTimedOutShadowWorker(root, owner), true);
    assert.deepEqual(intents(), []);
    assert.equal(recoverTimedOutShadowWorker(root, owner), false);
    if (!successor) assert.equal(readFileSync(peer, "utf8"), "");
    assert.equal(withShadowRoot(root, () => "recovered"), "recovered");
  });
}

test("#236 timed-out intent cleanup rejects a displaced descriptor and nonempty lookalike", t => {
  const { root } = fixture(t);
  const owner = "e".repeat(48), prefix = firstClaim(root) + ".wx-" + process.pid + "-" + owner + "-";
  const path = prefix + "12345678", other = prefix + "fedcba98";
  writeFileSync(path, "");
  writeFileSync(other, fenceToken(process.pid));
  const open = fs.openSync;
  let replaced = false;
  const mock = t.mock.method(fs, "openSync", (p, ...args) => {
    const fd = open(p, ...args);
    if (p === path && !replaced) {
      replaced = true;
      renameSync(path, path + ".old");
      writeFileSync(path, "");
    }
    return fd;
  });
  syncBuiltinESMExports();
  try { recoverTimedOutShadowWorker(root, owner); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(replaced);
  assert.ok(existsSync(path));
  assert.equal(readFileSync(other, "utf8"), fenceToken(process.pid));
});

test("#236 a release interrupted before truncation retains its inode and admits a successor", t => {
  const { root } = fixture(t);
  const path = firstClaim(root);
  const marker = path + ".wx-" + dead + "-" + "a".repeat(48) + "-12345678";
  writeFileSync(marker, "");
  for (const malformed of ["release", "releaseX\n", "unrelated bytes", "123:abc"]) {
    writeFileSync(path, malformed);
    assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" });
  }
  fs.unlinkSync(marker);
  for (const previous of [fenceToken(process.pid), fence]) {
    writeFileSync(path, previous);
    const successor = nextClaim(root, path);
    const fd = fs.openSync(path, "r+");
    try { fs.writeSync(fd, "released\n", 0, "utf8"); }
    finally { fs.closeSync(fd); }
    assert.equal(readFileSync(path, "utf8"), "released\n" + previous.slice(9));
    withShadowRoot(root, () => assert.ok(existsSync(successor)));
    assert.equal(nextClaim(root, path), successor);
  }
});

for (const phase of ["empty", "partial", "held"]) {
  test("#236 private-bus linkless worker is live until termination: " + phase, async t => {
    const { root } = fixture(t);
    const predecessor = firstClaim(root);
    writeFileSync(predecessor, fenceToken(dead));
    const path = nextClaim(root, predecessor);
    const owner = "ff" + newOwner().slice(2);
    const worker = await pausedRecoveryWorker(t, root, path, owner, phase);
    const contents = readFileSync(path, "utf8");
    assert.equal(contents, phase === "empty" ? "" : process.pid + ":" + (phase === "partial" ? "ff" : owner + "\n"));
    assert.equal(recoverTimedOutShadowWorker(root, "d".repeat(48)), false);
    assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" });
    assert.equal(readFileSync(path, "utf8"), contents);
    await worker.terminate();
    assert.throws(() => withShadowRoot(root, assert.fail), { code: "ESHADOWBUSY" });
    assert.equal(recoverTimedOutShadowWorker(root, owner), true);
    assert.equal(readFileSync(predecessor, "utf8"), fenceToken(dead));
    assert.equal(readFileSync(path, "utf8"), "released\n");
    assert.ok(!fs.readdirSync(root).some(name => name.includes(".wx-" + process.pid + "-" + owner + "-")));
    withShadowRoot(root, () => {
      const live = nextClaim(root, path);
      const token = readFileSync(live, "utf8");
      assert.equal(recoverTimedOutShadowWorker(root, owner), false);
      assert.equal(readFileSync(live, "utf8"), token);
    });
  });
}

test("#236 a committed co-writer outlives the recorded owner, then retires", async t => {
  const { root, plant } = fixture(t);
  const session = "shared";
  const dir = join(root, session);
  const file = join(dir, "cut-2-01234567.txt");
  const child = async source => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", source + `
      process.send("ready");
      process.on("message", () => process.exit(0));
    `], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    t.after(() => { if (proc.exitCode == null) proc.kill(); });
    const [ready] = await Promise.race([
      once(proc, "message"),
      once(proc, "exit").then(([status]) => { throw Error("writer exited before ready: " + status); }),
    ]);
    assert.equal(ready, "ready");
    return async () => {
      const done = once(proc, "exit");
      proc.send("exit");
      assert.deepEqual(await done, [0, null]);
    };
  };
  const stopA = await child(`
    import { mkdirSync, writeFileSync } from "node:fs";
    mkdirSync(${JSON.stringify(dir)}, {mode:0o700});
    writeFileSync(${JSON.stringify(join(dir, "owner"))}, String(process.pid));
  `);
  const recorded = readFileSync(join(dir, "owner"), "utf8");
  const stopB = await child(`
    import { saveShadowTransaction } from ${shadowURL};
    import { captureOwnedToolResult } from ${JSON.stringify(new URL("../raw.js", import.meta.url))};
    const args = ${JSON.stringify({ shadow: root, file, sessionKey: session, cap: 1024 * 1024, required: true })};
    if (!saveShadowTransaction({ ...args, body: "b".repeat(2048) }).ok) throw Error("save");
    if (!captureOwnedToolResult({ root: args.shadow, dir: ${JSON.stringify(dir)}, toolCallId: "writer", text: "raw" }).ok)
      throw Error("capture");
  `);
  assert.equal(readFileSync(join(dir, "owner"), "utf8"), recorded);
  const raw = join(dir, fs.readdirSync(dir).find(n => n.startsWith("raw-") && n.endsWith(".txt")));
  await stopA();
  const retired = plant("gone", dead, cap);
  const rotate = limit => rotateShadow({ dir: root, sessionKey: "other", cap: limit, incomingBytes: 100 });
  assert.equal(rotate(3000).ok, true);
  assert.ok(!existsSync(retired));
  assert.equal(rotate(cap).ok, false);
  for (const path of [file, raw]) assert.ok(existsSync(path));
  await stopB();
  assert.equal(rotate(100).deleted, 2);
  for (const path of [file, raw]) assert.ok(!existsSync(path));
});
