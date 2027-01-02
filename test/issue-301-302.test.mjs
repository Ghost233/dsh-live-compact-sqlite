import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { compactPrefixMessages } from "../compact-prefix.js";
import { setup } from "./helpers/hybrid.mjs";
import { runtime } from "./helpers/runtime.mjs";

test("#301 first step and post-checkpoint requests keep both ptc reminders in place", async t => {
  const { ctx, agent, signal } = await setup(t, { firstStepPrefix: true });
  const user = (kind, fields = {}, text = kind) => createUserMessage({
    source: { kind, ...fields }, content: [{ type: "text", text }],
  });
  const task = user("user");
  const rules = user("agent-instructions", {
    form: "instructions", baseline: true, baselineIdentity: "project",
    changes: [{ action: "set", path: "AGENTS.md", digest: "v1" }],
  });
  const skills = user("skill-catalog", { form: "catalog", entries: [{ name: "review", description: "Review" }] });
  const ptc = () => user("ptc-mode", {}, "<system-reminder>Use PTC tools.</system-reminder>");
  const a = ptc(), b = ptc();
  const runtime = user("runtime-context", { form: "snapshot", sections: [] });
  const batch = [task, a, rules, runtime, skills, b];
  const event = { agent, signal, turn: 1, step: 1, messages: [task], modelSelection: agent.options };
  const result = await ctx.waterfall("agent/pre-step", event, () => ({ kind: "enter", messages: batch }));
  assert.deepEqual(result.messages, [rules, skills, task, a, runtime, b]);

  const head = { id: "head", role: "system", source: { kind: "system-prompt" } };
  const checkpoint = user("compact-checkpoint", { compactionId: "c" });
  const messages = [head, checkpoint, ...batch];
  const events = [
    { type: "system/message", data: { message: head } },
    { type: "user/message", data: rules },
    { type: "user/message", data: skills },
    { type: "compaction/prune" },
    { type: "compaction/summary", data: { compactionId: "c", shadowedSeqs: [1, 2] } },
    { type: "user/message", data: checkpoint, sourceEventSeqs: [3, 4, 1, 2],
      surfaceOp: { op: "replace", startSeq: 1, endSeq: 2 } },
    ...batch.map(data => ({ type: "user/message", data, surfaceOp: "append" })),
  ];
  const session = { surface: { nodes: [0, 5, ...batch.map((_, i) => i + 6)] },
    eventAt: seq => events[seq], deriveMessages: () => messages };
  assert.deepEqual(compactPrefixMessages(session, messages), [head, rules, skills, checkpoint, task, a, runtime, b]);
});

async function busyBackup(t, auto = false) {
  // This fixture holds a rotation lock and asserts on the file backend’s sidecar.
  const previous = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "0";
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = previous;
  });
  const { root } = runtime(t);
  const { engine, ctx, agent, session, round } = await setup(t, { auto }, undefined, root);
  const state = engine.stateFor(agent);
  const event = round("call", "raw output");
  const mapKey = engine.rawKey(session, "call");
  const lock = join(root, ".spine-rotation.lock");
  writeFileSync(lock, JSON.stringify({ v: 1, pid: process.pid, id: "a".repeat(48) }) + "\n");
  const capture = t.mock.method(engine, "captureOne");
  const record = engine.captureOne(session, event);
  engine.noteCaptureResult(session, event, record);
  assert.equal(record.retryable, true);
  assert.equal(engine.rawBackupRetries.size, 1);
  assert.ok(engine.retryableCaptureSeqs.get(session.id).has(event.seq));
  return { ctx, engine, session, agent, state, event, mapKey, lock, capture };
}

async function waitForRetries(engine) {
  const deadline = Date.now() + 5000;
  while (engine.rawBackupRetries.size && Date.now() < deadline) await delay(20);
  assert.equal(engine.rawBackupRetries.size, 0);
}

test("#302 transient contention persists raw and metadata, clears the sequence and resumes maintenance", async t => {
  const { engine, session, state, agent, mapKey, lock } = await busyBackup(t, true);
  state.rawCutRetryAttempts = 1;
  const maintenance = t.mock.method(engine, "scheduleMaintenanceRetry", () => {});
  await delay(120);
  unlinkSync(lock);
  await waitForRetries(engine);
  const record = engine.rawSeen.get(mapKey);
  assert.equal(record.ok, true);
  assert.equal(readFileSync(record.path, "utf8"), "raw output");
  assert.ok(existsSync(record.path + ".meta.json"));
  assert.equal(engine.retryableCaptureSeqs.get(session.id).size, 0);
  assert.equal(maintenance.mock.callCount(), 1);
  assert.equal(maintenance.mock.calls[0].arguments[0], agent);
});

test("#302 persistent contention yields to the event loop and stops after four retries", async t => {
  const { engine, capture, mapKey } = await busyBackup(t);
  await delay(0);
  assert.equal(capture.mock.callCount(), 1);
  await waitForRetries(engine);
  assert.equal(capture.mock.callCount(), 5);
  assert.equal(engine.rawSeen.get(mapKey).retryable, true);
});

test("#302 repeated captures share a timer until synchronous recovery cancels it", async t => {
  const { engine, session, event, mapKey, lock, capture } = await busyBackup(t);
  const timer = engine.rawBackupRetries.get(mapKey).timer;
  assert.equal(engine.captureOne(session, event).retryable, true);
  assert.equal(engine.rawBackupRetries.get(mapKey).timer, timer);
  unlinkSync(lock);
  assert.equal(engine.captureOne(session, event).ok, true);
  assert.equal(engine.rawBackupRetries.size, 0);
  await delay(100);
  assert.equal(capture.mock.callCount(), 3);
});

for (const action of ["dispose", "dropSessionState"]) {
  test(`#302 ${action} cancels pending raw retries`, async t => {
    const { engine, session, ctx, capture, lock } = await busyBackup(t);
    if (action === "dispose") await ctx.fiber.dispose();
    else engine.dropSessionState(session.id);
    assert.equal(engine.rawBackupRetries.size, 0);
    unlinkSync(lock);
    await delay(100);
    assert.equal(capture.mock.callCount(), 1);
  });
}
