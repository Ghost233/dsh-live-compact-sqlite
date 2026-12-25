import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureToolResult, hasPruneMarker, prunedTextContradictsOriginal, PRUNE_MARKER } from "../raw.js";
import { backupClaimOk } from "../plan.js";
import Spine from "../index.js";
import { releaseRootStockCompaction } from "../shell.js";
import { STOCK_ENGINE } from "../adapter.js";

const indexSource = readFileSync(new URL("../index.js", import.meta.url), "utf8");

test("#62 starts the shadow worker through an eval import bootstrap", () => {
  assert.match(indexSource, /const workerBootstrap = `import\(/);
  assert.match(indexSource, /eval: true/);
  assert.match(indexSource, /worker\.unref\?\.\(\)/);
  assert.match(indexSource, /entry\.worker\.ref\?\.\(\)/);
  assert.match(indexSource, /entry\.removeEntry\?\.\(\)/);
  assert.doesNotMatch(indexSource, /execArgv: process\.execArgv\.filter/);
});

test("#62 already-pruned capture is unrecoverable and does not retry", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-already-pruned-"));
  const result = captureToolResult({ dir, toolCallId: "call-pruned", text: `x\n${PRUNE_MARKER}\ny` });
  assert.deepEqual(result, { ok: false, reason: "already-pruned", toolCallId: "call-pruned", unrecoverable: true });
});

test("#163 a quoted prune marker is not a host prune", () => {
  assert.equal(hasPruneMarker(PRUNE_MARKER), true);
  assert.equal(hasPruneMarker(`const doc = "${PRUNE_MARKER}";`), false);
  assert.equal(hasPruneMarker(`const doc = "\\n\\n${PRUNE_MARKER}\\n\\n";`), false);
  assert.equal(hasPruneMarker(`head\n${PRUNE_MARKER}\ntail`), true);
  assert.equal(prunedTextContradictsOriginal(`const doc = "${PRUNE_MARKER}";`, "unrelated"), false);
});

test("#163 a tool result that quotes the prune marker still gets a raw backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-quoted-prune-"));
  const text = `const doc = "\\n\\n${PRUNE_MARKER}\\n\\n";`;
  const result = captureToolResult({ dir, toolCallId: "call-quoted", text });
  assert.equal(result.ok, true);
  assert.equal(readFileSync(result.path, "utf8"), text);
});

test("#163 backupClaimOk ignores quoted markers and reports host-pruned results", () => {
  const quoted = { content: [{ type: "text", text: `const doc = "${PRUNE_MARKER}";` }] };
  const pruned = { content: [{ type: "text", text: `head\n${PRUNE_MARKER}\ntail` }] };
  assert.equal(backupClaimOk([quoted]), true);
  assert.equal(backupClaimOk([pruned]), false);
});

test("#62 advances past an already-pruned result and captures later results", () => {
  const engine = Object.create(Spine.prototype);
  engine.rawSeen = new Map();
  engine.callIndex = new Map();
  engine.captureCursor = new Map([["session-pruned", 0]]);
  engine.persistCapture = false;
  engine.writeCaptureCursor = () => {};
  engine.noteEvent = () => {};
  const captured = [];
  engine.captureOne = (_session, event) => {
    captured.push(event.seq);
    return event.seq === 0 ? { ok: false, reason: "already-pruned", unrecoverable: true } : { ok: true };
  };
  const session = { id: "session-pruned", surface: { nodes: [] }, eventAt() { return undefined; } };
  const events = [0, 1].map((seq) => ({ seq, type: "tool/result", data: { message: { toolCallId: `call-${seq}` } } }));
  const result = engine.captureNewBatch(session, events, { keepRounds: 3 }, { eventLimit: 128, resultLimit: 128 });
  assert.equal(result.done, true);
  assert.deepEqual(captured, [0, 1]);
  assert.equal(engine.captureCursor.get("session-pruned"), 2);
});

test("#62 blocks a new body after an unrecoverable duplicate ID", () => {
  const engine = Object.create(Spine.prototype);
  engine.rawSeen = new Map([["session-pruned\0call-0", {
    ok: false, reason: "already-pruned", toolCallId: "call-0", unrecoverable: true,
  }]]);
  engine.callIndex = new Map();
  engine.captureCursor = new Map([["session-pruned", 0]]);
  engine.persistCapture = false;
  engine.writeCaptureCursor = () => {};
  engine.noteEvent = () => {};
  engine.captureOne = () => { throw new Error("must not recapture an unrecoverable duplicate"); };
  const session = { id: "session-pruned", surface: { nodes: [] }, eventAt() { return undefined; } };
  const events = [
    { seq: 0, type: "tool/result", data: { message: { toolCallId: "call-0", content: [{ type: "text", text: "new body" }] } } },
  ];
  const result = engine.captureNewBatch(session, events, { keepRounds: 3 }, { eventLimit: 128, resultLimit: 128 });
  assert.equal(result.blocked, true);
  assert.equal(engine.captureCursor.get("session-pruned"), 0);
});

test("#62 merges maintenanceRequested when reusing an in-flight catch-up", () => {
  const engine = Object.create(Spine.prototype);
  const task = {
    key: "session-reused",
    agent: null,
    session: null,
    events: [],
    settings: {},
    freezeSnapshot: false,
    maintenanceRequested: false,
  };
  engine.pendingCatchups = new Map([[task.key, task]]);
  engine.pendingCatchupJobs = new Set();
  engine.pendingCuts = new Set();
  engine.surfaceToolIds = () => [];
  engine.queueCaptureCatchup = () => {};
  const agent = { session: { id: task.key, surface: { nodes: [] } } };
  assert.equal(engine.scheduleCaptureCatchup(agent, [], {}, { maintenanceRequested: true }), task);
  assert.equal(task.maintenanceRequested, true);
});

test("desktop bundle fallback releases only the root official engine", () => {
  const isolate = Symbol.for("cordis.isolate");
  const key = Symbol("compaction");
  const store = {};
  const root = { [isolate]: { compaction: key }, reflect: { store }, fiber: {} };
  const stockFiber = {
    entry: { options: { name: STOCK_ENGINE } },
    dispose() { delete store[key]; },
  };
  store[key] = { ctx: { fiber: stockFiber } };
  assert.equal(releaseRootStockCompaction(root), true);
  assert.equal(store[key], undefined);

  const thirdPartyFiber = {
    entry: { options: { id: "compaction-basic", name: "dsh-hypercompact-qq" } },
    dispose() { delete store[key]; },
  };
  store[key] = { ctx: { fiber: thirdPartyFiber } };
  assert.equal(releaseRootStockCompaction(root), false);
  assert.equal(store[key]?.ctx.fiber, thirdPartyFiber);
});

test("desktop bundle fallback detaches a stock service while async disposal settles", () => {
  const isolate = Symbol.for("cordis.isolate");
  const key = Symbol("compaction");
  const store = {};
  const root = { [isolate]: { compaction: key }, reflect: { store }, fiber: {} };
  let release;
  const stock = { ctx: { fiber: {
    entry: { options: { name: STOCK_ENGINE } },
    store: { compaction: null },
    dispose() { return new Promise((resolve) => { release = resolve; }); },
  } } };
  stock.ctx.fiber.store.compaction = stock;
  store[key] = stock;
  assert.equal(releaseRootStockCompaction(root), true);
  assert.equal(store[key], undefined);
  release();
});

test("desktop bundle fallback restores stock when replacement construction fails", () => {
  const isolate = Symbol.for("cordis.isolate");
  const key = Symbol("compaction");
  const store = {};
  const root = { [isolate]: { compaction: key }, reflect: { store }, fiber: {} };
  let disposed = false;
  const stock = { ctx: { fiber: {
    entry: { options: { name: STOCK_ENGINE } },
    store: { compaction: null },
    dispose() { disposed = true; },
  } } };
  stock.ctx.fiber.store.compaction = stock;
  store[key] = stock;
  const replacement = releaseRootStockCompaction(root, { deferDispose: true });
  assert.equal(typeof replacement.rollback, "function");
  assert.equal(store[key], undefined);
  assert.equal(replacement.rollback(), true);
  assert.equal(store[key], stock);
  assert.equal(stock.ctx.fiber.store.compaction, stock);
  assert.equal(disposed, false);
});

test("legacy rollback refuses an original provider that moved to a different scope", () => {
  const isolate = Symbol.for("cordis.isolate");
  const key = Symbol("compaction");
  const store = {};
  const root = { [isolate]: { compaction: key }, reflect: { store }, fiber: {} };
  const fiber = {
    ctx: { [isolate]: { compaction: key } },
    entry: { options: { name: STOCK_ENGINE } },
    store: {},
  };
  const stock = { fiber };
  store[key] = fiber.store.compaction = stock;
  const replacement = releaseRootStockCompaction(root, { deferDispose: true });
  assert.equal(replacement.rollback(), true);
  // Cordis 4.0 clears this slot when the failed provider unwinds.
  delete store[key];
  fiber.ctx[isolate].compaction = Symbol("new scope");
  assert.equal(replacement.rollback(), false);
  assert.equal(store[key], undefined);
});
