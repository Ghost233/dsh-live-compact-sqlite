import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";

// This subprocess controls the real index.js pool through the builtin Worker
// seam. Production code and public exports need no test-only hooks.
const require = createRequire(import.meta.url);
const threads = require("node:worker_threads");
const NativeWorker = threads.Worker;
const workers = [];
let retired;
class FakeWorker extends EventEmitter {
  constructor() { super(); this.posts = []; workers.push(this); }
  postMessage(message) { this.posts.push(message); }
  terminate() { this.terminated = true; retired?.(); return Promise.resolve(1); }
  complete(index) {
    const request = this.posts[index];
    this.emit("message", { id: request.id, ok: true, result: { ok: true, file: request.payload.file } });
  }
}
// Keep the actual worker's FIFO and disk transactions, but release its replies
// to the pool only at the same checkpoints as the controlled exit cases.
class HeldWorker extends FakeWorker {
  replies = new Map();
  constructor(...args) {
    super();
    this.native = new NativeWorker(...args);
    this.native.on("message", reply => this.replies.get(reply.id).resolve(reply));
    this.native.on("error", error => this.emit("error", error));
    this.native.on("exit", code => this.emit("exit", code));
  }
  postMessage(message, transfer) {
    super.postMessage(message);
    this.replies.set(message.id, Promise.withResolvers());
    this.native.postMessage(message, transfer);
  }
  async acknowledge(index) {
    const { id, payload } = this.posts[index];
    enter(`HeldWorker.acknowledge(${index}) ${payload.operation}`);
    const reply = await this.replies.get(id).promise;
    assert.equal(reply.ok, true, `${payload.operation} ${index}: ${reply.error?.code ?? "worker failed"}`);
    assert.ok(reply.result);
    this.emit("message", reply);
  }
  terminate() { this.terminated = true; return this.native.terminate(); }
}
threads.Worker = FakeWorker;
syncBuiltinESMExports();
// One budget covers cold imports, Windows ACL setup for fresh roots and the native worker.
const deadlineMs = process.platform === "win32" ? 15_000 : 8_000;
const startedAt = performance.now();
let phase;
let overduePhase = null;
function enter(nextPhase) {
  const elapsedMs = performance.now() - startedAt;
  // Synchronous work can cross the deadline before the timer gets a turn.
  if (!overduePhase && elapsedMs >= deadlineMs) overduePhase = phase;
  phase = nextPhase;
  fs.writeSync(2, `[lifecycle +${Math.round(elapsedMs)}ms] ${nextPhase}\n`);
}
function checkDeadline(timerFired = false) {
  const elapsedMs = Math.round(performance.now() - startedAt);
  if (timerFired || overduePhase || elapsedMs >= deadlineMs) {
    throw new Error(`worker lifecycle did not settle within ${deadlineMs} ms (elapsed: ${elapsedMs} ms, phase: ${overduePhase ?? phase})`);
  }
}
const deadline = setTimeout(() => checkDeadline(true), deadlineMs);
try {
  enter("import index.js");
  const { default: Engine } = await import("../../index.js");
  const root = join(tmpdir(), `spine-pool-lifecycle-${process.pid}`);
  process.env.SPINE_SHADOW_DIR = root;
  const host = { ctx: { logger: { warn() {}, info() {} } } };
  const save = (name) => Engine.prototype.saveShadowAsync.call(host, [], true, join(root, name), "test");
  enter("idle retirement");
  const first = save("first.txt");
  const old = workers[0];
  // Advance only the idle timer, preserving the actual retirement callback.
  const timer = globalThis.setTimeout;
  try {
    const idle = process.platform === "win32" ? 60000 : 500;
    globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === idle ? 10 : ms, ...args);
    old.complete(0);
  } finally {
    globalThis.setTimeout = timer;
  }
  await first;
  await new Promise((resolve) => { retired = resolve; });
  retired = null;

  enter("replacement after idle retirement");
  const second = save("second.txt");
  const replacement = workers[1];
  old.emit("exit", 1);
  const third = save("third.txt");
  assert.equal(workers.length, 2, "old worker exit must preserve its replacement");
  assert.equal(replacement.posts.length, 2);
  replacement.complete(0);
  replacement.complete(1);
  await Promise.all([second, third]);

  enter("exit with a pending save and replacement");
  replacement.emit("exit", 0);
  const pending = save("pending.txt");
  assert.equal(workers.length, 3, "an idle exited worker must be replaced");
  workers[2].emit("exit", 0);
  await assert.rejects(pending, { code: "ESHADOWWORKER" });
  const final = save("final.txt");
  assert.equal(workers.length, 4, "a failed worker must be replaced");
  workers[3].complete(0);
  await final;
  workers[3].emit("exit", 0);

  // The fake worker never clones the views. Exercise the real byte accounting
  // without encoding or writing hundreds of MiB.
  enter("FIFO byte limit");
  const MiB = 1024 * 1024;
  const bytes = new Uint8Array(129 * MiB);
  const submit = (id, size) => Engine.prototype.saveShadowBodyAsync.call(
    host, bytes.subarray(0, size * MiB), true, join(root, id + ".txt"), id,
  );
  const batch = [submit("A", 90), submit("B", 45), submit("C", 1)];
  const worker = workers[4];
  const order = () => worker.posts.map(request => request.payload.sessionKey);
  assert.deepEqual(order(), ["A"], "C must wait behind B despite fitting alongside A");
  worker.complete(0);
  assert.deepEqual(order(), ["A", "B", "C"]);
  worker.complete(1);
  worker.complete(2);
  await Promise.all(batch);

  enter("oversized FIFO head");
  const oversized = [submit("D", 1), submit("E", 129), submit("F", 1)];
  assert.deepEqual(order().slice(3), ["D"]);
  worker.complete(3);
  assert.deepEqual(order().slice(3), ["D", "E"], "an oversized head runs alone");
  worker.complete(4);
  assert.deepEqual(order().slice(3), ["D", "E", "F"]);
  worker.complete(5);
  await Promise.all(oversized);
  worker.emit("exit", 0);
  // Exit after adoption but before the deferred metrics head can dispatch.
  enter("deferred metrics setup");
  const { setup } = await import("../helpers/hybrid.mjs");
  const { archiveIngress } = await import("../../penro-vault.js");
  const { shadowFileStamp } = await import("../../shadow.js");
  const { pendingIngressMetrics } = await import("../../penro-ingress.js");
  const ingress = (x, callId) => x.tools.ctx.waterfall("tools/post-execute", {
    agent: x.agent, callId, name: "bash", arguments: { command: "pwd" }, signal: x.signal,
  }, { content: [{ type: "text", text: "archived line\n".repeat(14000) }], isError: false }, () => ({ kind: "accept" }));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  function acknowledgeArchive(x, worker, index) {
    const { id, payload } = worker.posts[index];
    assert.equal(payload.operation, "ingress");
    const pair = archiveIngress(x.session, payload, () => payload.protection);
    const file = shadowFileStamp(pair.file), meta = shadowFileStamp(pair.meta);
    worker.emit("message", { id, ok: true, result: {
      ...pair, fileId: file.identity, size: file.size, mtimeNs: file.mtimeNs,
      metaId: meta.identity, metaSize: meta.size, metaMtimeNs: meta.mtimeNs,
    } });
  }
  let dispose;
  const x = await setup({ after(fn) { dispose = fn; } });
  x.begin();
  enter("archive before deferred metrics");
  const hook = ingress(x, "exit");
  await tick();
  const exiting = workers.at(-1);
  acknowledgeArchive(x, exiting, 0);
  assert.match((await hook).content[0].text, /shadow:ingress:exit/);
  const metrics = pendingIngressMetrics();
  assert.ok(metrics);
  const read = x.context({ action: "read", target: "ingress:exit#L1-L1" });
  const queued = saveArchive(x, exiting, "ingress:queued");
  assert.equal(x.engine.inflightSessionSaves.get(x.session.id), 1);
  assert.equal(exiting.posts.length, 1, "only the acknowledged archive was dispatched");
  enter("exit with deferred metrics");
  exiting.emit("exit", 0);
  await assert.rejects(queued, { code: "ESHADOWWORKER" });
  await metrics;
  assert.equal(pendingIngressMetrics(), undefined);
  assert.equal(x.engine.inflightSessionSaves.size, 0);
  assert.equal((await read).lines[0].text, "archived line");
  await dispose();
  assert.equal(exiting.posts.length, 1);

  function saveArchive(x, worker, target) {
    const { body, extra } = worker.posts[0].payload;
    return x.engine.saveIngressAsync(x.agent, { body, extra, target });
  }

  async function siblingDisposal(exitCode) {
    const scenario = exitCode === undefined ? "HeldWorker" : `FakeWorker exit=${exitCode}`;
    enter(`${scenario} sibling setup`);
    let disposeOwner, disposeSibling;
    const owner = await setup({ after(fn) { disposeOwner = fn; } });
    const sibling = await setup({ after(fn) { disposeSibling = fn; } }, {}, undefined, process.env.SPINE_SHADOW_DIR);
    owner.begin();
    enter(`${scenario} first ingress`);
    const preview = ingress(owner, "first");
    await tick();
    const active = workers.at(-1);
    const held = active instanceof HeldWorker;
    const second = saveArchive(owner, active, "ingress:second");
    assert.equal(owner.engine.inflightSessionSaves.get(owner.session.id), 2);
    const closing = disposeSibling();
    await tick(); // Let the sibling enter disposal before either acknowledgement.
    if (held) await active.acknowledge(0);
    else acknowledgeArchive(owner, active, 0);
    enter(`${scenario} preview and metrics dispatch`);
    assert.match((await preview).content[0].text, /shadow:ingress:first/);
    const metrics = pendingIngressMetrics();
    assert.ok(metrics);
    const recallsBefore = owner.engine.stateFor(owner.agent).recallCount ?? 0;
    const read = owner.context({ action: "read", target: "ingress:first#L1-L1" });
    const queued = saveArchive(owner, active, "ingress:queued");
    assert.equal(active.posts.length, 2);
    await tick();
    assert.deepEqual(active.posts.map(p => p.payload.operation), ["ingress", "ingress", "ingress-metrics", "ingress"]);
    if (held) await active.acknowledge(1);
    else active.complete(1);
    enter(`${scenario} second archive`);
    const archived = await second;
    if (held) assert.ok(archived.current());
    enter(`${scenario} sibling disposal`);
    await closing;
    assert.ok(sibling.engine.disposed);
    assert.ok(!active.terminated, "sibling disposal must not terminate the owner's worker");
    assert.equal(owner.engine.inflightSessionSaves.get(owner.session.id), 1);
    assert.equal(pendingIngressMetrics(), metrics);
    if (held) {
      await active.acknowledge(2);
      // The queued writer may already own the lock when the metrics receipt
      // wakes the reader. Keep its receipt held through a full event-loop turn.
      await tick();
      assert.equal(owner.engine.stateFor(owner.agent).recallCount ?? 0, recallsBefore,
        "recall must not write decisions while a later ingress is still pending");
      await active.acknowledge(3);
      enter(`${scenario} queued archive`);
      assert.ok((await queued).current());
    } else {
      enter(`${scenario} queued rejection`);
      active.emit("exit", exitCode);
      await assert.rejects(queued, { code: "ESHADOWWORKER" });
    }
    enter(`${scenario} metrics`);
    await metrics;
    assert.equal(pendingIngressMetrics(), undefined);
    enter(`${scenario} archive read`);
    assert.equal((await read).lines[0].text, "archived line");
    assert.equal(owner.engine.stateFor(owner.agent).recallCount, recallsBefore + 1);
    assert.equal(owner.engine.inflightSessionSaves.size, 0);
    enter(`${scenario} owner disposal`);
    await disposeOwner();
    assert.ok(owner.engine.disposed);
    assert.ok(active.terminated);
  }
  await siblingDisposal(0);
  await siblingDisposal(1);

  // The last owner closes admission even when the only work is a deferred
  // metrics head and a save queued behind it. A new owner gets a fresh FIFO.
  enter("last owner setup and adoption");
  let disposeNext, disposeLast;
  const next = await setup({ after(fn) { disposeNext = fn; } });
  const last = await setup({ after(fn) { disposeLast = fn; } }, {}, undefined, process.env.SPINE_SHADOW_DIR);
  last.begin();
  const adopting = ingress(last, "last");
  await tick();
  const draining = workers.at(-1);
  acknowledgeArchive(last, draining, 0);
  assert.match((await adopting).content[0].text, /shadow:ingress:last/);
  const accepted = pendingIngressMetrics();
  assert.ok(accepted);
  const waiting = saveArchive(last, draining, "ingress:waiting");
  assert.equal(draining.posts.length, 1);
  let closed = false;
  enter("last owner drain and successor creation");
  const closing = disposeLast().then(() => { closed = true; });
  await tick();
  assert.deepEqual(draining.posts.slice(1).map(p => p.payload.operation), ["ingress-metrics", "ingress"]);
  const fresh = saveArchive(next, draining, "ingress:fresh");
  const successor = workers.at(-1);
  assert.notEqual(successor, draining);
  draining.complete(1);
  await accepted;
  assert.equal(pendingIngressMetrics(), undefined);
  assert.ok(!closed && !draining.terminated);
  draining.complete(2);
  await waiting;
  await closing;
  assert.ok(draining.terminated);
  assert.equal(last.engine.inflightSessionSaves.size, 0);
  draining.emit("exit", 1);
  // Both engines have now submitted work on the successor. Releasing one
  // waits for its own save, without waiting for or terminating the other's.
  enter("successor peer disposal");
  let disposePeer;
  const peer = await setup({ after(fn) { disposePeer = fn; } }, {}, undefined, process.env.SPINE_SHADOW_DIR);
  const peerSave = saveArchive(peer, successor, "ingress:peer");
  const tail = saveArchive(next, successor, "ingress:tail");
  assert.equal(successor.posts.length, 3);
  let peerClosed = false;
  const leaving = disposePeer().then(() => { peerClosed = true; });
  successor.complete(0);
  await fresh;
  await tick();
  assert.equal(peerClosed, false);
  successor.complete(1);
  await Promise.all([peerSave, leaving]);
  assert.equal(peer.engine.inflightSessionSaves.size, 0);
  assert.ok(!successor.terminated);
  enter("successor final disposal");
  successor.complete(2);
  await tail;
  await disposeNext();
  assert.ok(successor.terminated);

  // A receipt queued by a previous owner must finish before the successor's
  // watermark or retirement, even when disposal and reopen overlap.
  enter("prefix receipt handoff");
  {
    let disposeOld, disposeNew;
    const oldOwner = await setup({ after(fn) { disposeOld = fn; } });
    const newOwner = await setup({ after(fn) { disposeNew = fn; } }, {}, undefined, process.env.SPINE_SHADOW_DIR);
    const receipt = (owner, value) => owner.engine.writePrefixReceipt(process.env.SPINE_SHADOW_DIR, "shared", value);
    const first = receipt(oldOwner, { through: 55 });
    const queue = workers.at(-1);
    const leavingOld = disposeOld();
    await tick();
    assert.ok(oldOwner.engine.disposed);
    const latest = receipt(newOwner, { through: 65 });
    const invalidation = receipt(newOwner, { order: "" });
    assert.equal(workers.at(-1), queue);
    assert.deepEqual(queue.posts.map(p => p.payload.receipt), [{ through: 55 }, { through: 65 }, { order: "" }]);
    queue.complete(0);
    await Promise.all([first, leavingOld]);
    assert.ok(!queue.terminated);
    queue.complete(1);
    queue.complete(2);
    await Promise.all([latest, invalidation]);
    await disposeNew();
    assert.ok(queue.terminated);
  }

  enter("prefix timeout cannot release an ingress write");
  {
    let dispose;
    const owner = await setup({ after(fn) { dispose = fn; } });
    owner.begin();
    const { engine, agent } = owner;
    const timers = [];
    globalThis.setTimeout = (fn, ms, ...args) => [30000, 60000].includes(ms)
      ? (timers.push(fn), { unref() {} }) : timer(fn, ms, ...args);
    try {
      const receipt = engine.writePrefixReceipt(process.env.SPINE_SHADOW_DIR, "shared", { through: 55 });
      const save = () => engine.saveIngressAsync(agent, { target: "ingress:pending", body: "pending" });
      const write = save();
      const queue = workers.at(-1);
      async function stillBlocked() {
        const pending = engine.pendingIngressWrites();
        assert.ok(pending, "unacknowledged ingress must block recall");
        const released = await Promise.race([pending.then(() => true), tick().then(() => false)]);
        assert.equal(released, false);
      }
      try {
        assert.deepEqual(queue.posts.map(p => p.payload.operation), ["prefix-receipt", "ingress"]);
        timers.shift()();
        await assert.rejects(receipt, { code: "ESHADOWWORKER" });
        queue.complete(0);
        await stillBlocked();
      } finally {
        queue.complete(1);
        await write;
      }
      assert.equal(engine.pendingIngressWrites(), undefined);

      timers.length = 0;
      const late = save();
      timers.shift()();
      await assert.rejects(late, { code: "ESHADOWWORKER" });
      await stillBlocked();
      queue.complete(2);
      assert.equal(engine.pendingIngressWrites(), undefined);

      timers.length = 0;
      const stalled = save();
      timers.shift()();
      await assert.rejects(stalled, { code: "ESHADOWWORKER" });
      const exit = Promise.withResolvers();
      queue.terminate = () => exit.promise;
      timers.shift()();
      await stillBlocked();
      const terminating = engine.pendingIngressWrites();
      queue.emit("exit", 1);
      exit.resolve(1);
      await terminating;
      assert.equal(engine.pendingIngressWrites(), undefined);
    } finally {
      globalThis.setTimeout = timer;
      await dispose();
    }
  }

  enter("prefix receipt timeout and recovery");
  {
    let dispose;
    const { engine } = await setup({ after(fn) { dispose = fn; } });
    const root = process.env.SPINE_SHADOW_DIR;
    const post = through => engine.writePrefixReceipt(root, "shared", { through });
    const nativeTimer = globalThis.setTimeout;
    const timers = [];
    globalThis.setTimeout = (fn, ms, ...args) => [30000, 60000].includes(ms)
      ? (timers.push(fn), { unref() {} }) : nativeTimer(fn, ms, ...args);
    try {
      const first = post(55);
      const queue = workers.at(-1);
      timers.shift()();
      await assert.rejects(first, { code: "ESHADOWWORKER" });
      assert.ok(engine.prefixReceiptBlocked(root));
      const successor = post(65);
      assert.equal(queue.posts.length, 1);
      queue.complete(0);
      assert.equal(queue.posts[1].payload.receipt.through, 65);
      queue.complete(1);
      await successor;
      assert.ok(!engine.prefixReceiptBlocked(root));

      timers.length = 0;
      const stalled = post(75);
      timers.shift()();
      await assert.rejects(stalled, { code: "ESHADOWWORKER" });
      const after = post(85);
      const exit = Promise.withResolvers();
      let terminations = 0;
      queue.terminate = () => { terminations++; return exit.promise; };
      timers.shift()();
      await assert.rejects(after, { code: "ESHADOWWORKER" });
      await assert.rejects(post(95), { code: "ESHADOWWORKER" });
      assert.equal(queue.posts.length, 3);
      assert.equal(workers.at(-1), queue);
      assert.ok(engine.prefixReceiptBlocked(root));
      await dispose();
      assert.equal(terminations, 1);
      assert.ok(engine.prefixReceiptBlocked(root));
      queue.emit("exit", 1);
      exit.resolve(1);
      await tick();
      assert.ok(!engine.prefixReceiptBlocked(root));
    } finally {
      globalThis.setTimeout = nativeTimer;
    }
  }

  threads.Worker = HeldWorker;
  syncBuiltinESMExports();
  await siblingDisposal();
  checkDeadline();
  console.log("pass shadow pool lifecycle");
} finally {
  threads.Worker = NativeWorker;
  syncBuiltinESMExports();
  clearTimeout(deadline);
}
