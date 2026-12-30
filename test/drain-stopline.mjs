import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cutCrossesNewerCheckpoint, selectCutIndexes } from "../plan.js";
import { appendDecision, DECISIONS_NAME, drainRewrite, flushDrainStats, isPluginShadowName, readCutStats, rotateShadow, withShadowRoot } from "../shadow.js";

const user = (tokens = 100) => ({ type: "user", tokens, checkpoint: false, balancedAfter: true, balancedBefore: true });
const round = (tokens, type = "tool") => ({ type, tokens, checkpoint: false, balancedAfter: true, balancedBefore: true });
const card = (tokens = 200) => ({ type: "other", tokens, checkpoint: true, balancedAfter: true, balancedBefore: true });

test("walkOffTail stops at a checkpoint and does not cut older history", () => {
  const items = [
    user(),
    round(20000),
    card(),
    user(),
    round(8000),
    user(),
    round(100),
    round(100),
    round(100),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 200000, maxEnd: 4 });
  assert.equal(cut.start > 2, true);
  assert.equal(cut.end, 4);
  assert.equal(cutCrossesNewerCheckpoint(items, cut.end), false);
});

test("a maxEnd left of a newer checkpoint is not a cut", () => {
  const items = [
    user(),
    round(20000),
    card(),
    user(),
    round(8000),
  ];
  assert.equal(selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 200000, maxEnd: 1 }), null);
});

test("drain batch charges rewrite once", () => {
  const notes = [
    { kind: "cut", saved: 8000, afterPrefix: 200000 },
    { kind: "cut", saved: 7000, afterPrefix: 190000 },
    { kind: "cut", saved: 6000, afterPrefix: 180000 },
    { kind: "cut", saved: 5000, afterPrefix: 170000 },
  ];
  assert.equal(drainRewrite(notes), 200000 - 18000);
  const dir = mkdtempSync(join(tmpdir(), "spine-drain-"));
  try {
    flushDrainStats(dir, notes, { sid: "s", drain: true });
    const stats = readCutStats(dir);
    assert.equal(stats.cuts, 4);
    assert.equal(stats.drains, 1);
    assert.equal(stats.savedTokens, 26000);
    assert.equal(stats.rewriteTokens, 182000);
    const lines = readFileSync(join(dir, "spine-cuts.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 4);
    const parsed = lines.map((line) => JSON.parse(line));
    assert.equal(parsed.filter((line) => line.rewriteCharged > 0).length, 1);
    assert.equal(parsed.some((line) => JSON.stringify(line).includes("必须")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maintenance decisions append only inside an existing shadow directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decisions-"));
  const missing = join(dir, "missing");
  try {
    assert.equal(appendDecision(missing, { phase: "engine", engine: "cloud" }), false);
    assert.equal(appendDecision(dir, { sid: "s", phase: "cut-skip", reason: "no-legal-span" }), true);
    const line = JSON.parse(readFileSync(join(dir, "spine-decisions.jsonl"), "utf8"));
    assert.equal(line.v, 1);
    assert.equal(line.sid, "s");
    assert.equal(line.reason, "no-legal-span");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision journal: its own capacity rotates complete UTF-8 records without evicting backups", t => {
  const root = mkdtempSync(join(tmpdir(), "spine-ledger-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (original == null) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = original;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = "1024";
  const log = join(root, DECISIONS_NAME);
  const old = join(root, "cut-1-12345678.txt");
  writeFileSync(old, "a".repeat(1500));
  for (let i = 0; i < 32; i++) {
    assert.equal(appendDecision(root, { i, detail: "坐标📐".repeat(12) }, { logCap: 640 }), true);
    const bytes = readFileSync(log);
    assert.ok(bytes.length <= 640);
    const lines = bytes.toString("utf8").trimEnd().split("\n").map(JSON.parse);
    assert.equal(lines.at(-1).i, i);
    assert.deepEqual(lines.map(r => r.i), Array.from({ length: lines.length }, (_, n) => i - lines.length + 1 + n));
    for (const row of lines) assert.equal(row.detail, "坐标📐".repeat(12));
  }
  assert.equal(readFileSync(old, "utf8"), "a".repeat(1500));
  assert.equal(rotateShadow({ dir: root, cap: 1600, incomingBytes: 80 }).used, 1500);
  assert.ok(existsSync(old), "backup admission cannot charge or delete the decision journal");
});

test("decision journal: crash tail is discarded, linked files and oversized records stay untouched", t => {
  const root = mkdtempSync(join(tmpdir(), "spine-ledger-tail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, DECISIONS_NAME);
  writeFileSync(log, '{"i":1}\n{"incomplete":');
  assert.equal(appendDecision(root, { i: 2 }, { logCap: 256 }), true);
  const text = readFileSync(log, "utf8");
  assert.deepEqual(text.trimEnd().split("\n").map(line => JSON.parse(line).i), [1, 2]);
  assert.equal(appendDecision(root, { huge: "x".repeat(300) }, { logCap: 256 }), false);
  assert.equal(readFileSync(log, "utf8"), text);
  linkSync(log, join(root, "outside"));
  assert.equal(appendDecision(root, { i: 3 }, { logCap: 75 }), false);
  assert.equal(readFileSync(log, "utf8"), text);
});

test("decision append refuses a single over-limit entry without sacrificing the previous log", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-cap-"));
  const file = join(dir, DECISIONS_NAME);
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  const original = "x".repeat(180);
  try {
    process.env.SPINE_SHADOW_MAX_BYTES = "200";
    writeFileSync(file, original);
    assert.equal(appendDecision(dir, { phase: "over-cap", text: "x".repeat(200) }, { logCap: 200 }), false);
    assert.equal(readFileSync(file, "utf8"), original);
  } finally {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision capacity rotation protects active raw backups", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-raw-protect-"));
  const decision = join(dir, DECISIONS_NAME);
  const raw = join(dir, "raw-0123456789abcdef.txt");
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  try {
    process.env.SPINE_SHADOW_MAX_BYTES = "200";
    writeFileSync(decision, "d".repeat(100));
    writeFileSync(raw, "r".repeat(100));
    assert.equal(appendDecision(dir, { phase: "protect-raw" }, { protectPaths: [raw] }), true);
    assert.equal(JSON.parse(readFileSync(decision, "utf8")).phase, "protect-raw");
    assert.equal(existsSync(raw), true);
    assert.equal(readFileSync(raw, "utf8"), "r".repeat(100));
  } finally {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision capacity rotation protects the committed card backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-card-protect-"));
  const decision = join(dir, DECISIONS_NAME);
  const card = join(dir, "cut-1-12345678.txt");
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  try {
    process.env.SPINE_SHADOW_MAX_BYTES = "200";
    writeFileSync(decision, "d".repeat(100));
    writeFileSync(card, "c".repeat(100));
    assert.equal(appendDecision(dir, { phase: "protect-card" }, { protectPaths: [card] }), true);
    assert.equal(JSON.parse(readFileSync(decision, "utf8")).phase, "protect-card");
    assert.equal(existsSync(card), true);
    assert.equal(readFileSync(card, "utf8"), "c".repeat(100));
  } finally {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared decision writes cannot evict live siblings or hide their bytes from backup rotation", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-decision-shared-cap-"));
  const first = join(root, "first");
  const sibling = join(root, "sibling");
  const previousDir = process.env.SPINE_SHADOW_DIR;
  const previousSingle = process.env.SPINE_SHADOW_SINGLE_PROCESS;
  const previousCap = process.env.SPINE_SHADOW_MAX_BYTES;
  try {
    mkdirSync(first, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "owner"), String(process.pid));
    process.env.SPINE_SHADOW_DIR = root;
    delete process.env.SPINE_SHADOW_SINGLE_PROCESS;
    process.env.SPINE_SHADOW_MAX_BYTES = "256";
    assert.equal(appendDecision(root, { sid: "first", phase: "before-sibling" }), true);
    // The sibling directory already exists, so this write does not change the
    // root mtime. Shared/default roots must still remeasure its bytes.
    writeFileSync(join(sibling, "raw-0123456789abcdef.txt"), "r".repeat(200));
    assert.equal(appendDecision(root, { sid: "first", phase: "after-sibling" }), true);
    const result = rotateShadow({ dir: root, sessionKey: "first", incomingBytes: 100, cap: 256 });
    assert.equal(result.ok, false);
    assert.equal(result.used, 200);
    assert.equal(readFileSync(join(sibling, "raw-0123456789abcdef.txt"), "utf8"), "r".repeat(200));
  } finally {
    if (previousDir === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = previousDir;
    if (previousSingle === undefined) delete process.env.SPINE_SHADOW_SINGLE_PROCESS;
    else process.env.SPINE_SHADOW_SINGLE_PROCESS = previousSingle;
    if (previousCap === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previousCap;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stats recovers a dead-PID lock and decisions remain a recognized plugin file", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-stats-lock-"));
  try {
    writeFileSync(join(dir, "spine-stats.lock"), "99999999");
    flushDrainStats(dir, [{ kind: "cut", saved: 4200, afterPrefix: 10000 }], { sid: "s1", drain: true });
    assert.equal(readCutStats(dir).cuts, 1);
    assert.equal(isPluginShadowName(DECISIONS_NAME), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stats recovers a stale empty legacy lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-stats-empty-lock-"));
  const lock = join(dir, "spine-stats.lock");
  try {
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 5000);
    utimesSync(lock, old, old);
    flushDrainStats(dir, [{ kind: "cut", saved: 1800, afterPrefix: 9000 }], { sid: "s2", drain: true });
    assert.equal(readCutStats(dir).cuts, 1);
    assert.equal(existsSync(lock), false, "legacy lock is removed after recovery");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision append respects the root transaction and never scans archives", t => {
  const root = mkdtempSync(join(tmpdir(), "spine-decision-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = join(root, ".spine-rotation.lock");
  const options = { rotationIO: { readdir() { throw Error("archive scan is forbidden"); } } };
  withShadowRoot(root, () => assert.equal(appendDecision(root, { n: 1 }, options), true));
  writeFileSync(lock, JSON.stringify({ v: 1, pid: process.pid, id: "f".repeat(48) }) + "\n");
  assert.equal(appendDecision(root, { n: 2 }, options), false);
  assert.equal(JSON.parse(readFileSync(join(root, DECISIONS_NAME), "utf8")).n, 1);
});

test("decision append rejects symlink and hardlink targets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-links-"));
  const outside = join(dir, "outside.jsonl");
  const target = join(dir, DECISIONS_NAME);
  try {
    writeFileSync(outside, "outside\n");
    if (process.platform !== "win32") {
      symlinkSync(outside, target);
      assert.equal(appendDecision(dir, { phase: "symlink" }), false);
      rmSync(target);
    }
    linkSync(outside, target);
    assert.equal(appendDecision(dir, { phase: "hardlink" }), false);
    assert.equal(readFileSync(outside, "utf8"), "outside\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
