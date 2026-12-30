import assert from "node:assert/strict";
import test from "node:test";
import { createUserMessage, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import { apply as installImageOffload } from "@deepseek-ai/dsh-compaction-image-offload";
import Engine from "../index.js";
import { controlStatus } from "../penro-controls.js";
import {
  appendCutCheckpoint, bindStats, recordLocalCut, recordNativeCompaction,
  restoreStats, withPendingNativeCompaction,
} from "../penro-history.js";
import { persist, setup } from "./helpers/hybrid.mjs";

const meter = { estimateMessage: () => 20 };
const stateFor = session => ({ key: session.id });

function memorySession(id = "native-handover", length = 1) {
  const events = Array.from({ length }, (_, seq) => ({ seq, type: "step/end", data: {} }));
  const session = {
    id, seq: events.length, inheritedEventCount: 0,
    snapshotEvents: () => events.slice(),
    eventAt: seq => events[seq],
    readEvents: async (from, to) => events.slice(from, to),
    append(type, data, options = {}) {
      const event = { seq: this.seq++, type, data, ...options };
      events.push(event);
      this.onAppend?.(event);
      return event;
    },
  };
  return session;
}

function replace(session, state, native = true, afterAppend) {
  const commit = () => {
    const compactionId = `commit-${session.seq}`;
    const price = session.append(native ? "compaction/summary" : "compaction/prune", {
      compactionId, shadowedSeqs: [0], shadowedRange: { start: 0, end: 0 }, shadowedTokenCount: 100,
      ...(native ? { provider: "fixture", model: "offline-summary" } : {}),
    });
    const message = { content: [{ type: "text", text: "Completed work." }],
      source: { kind: native ? "compact-checkpoint" : "spine-checkpoint", compactionId } };
    const options = { surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 },
      sourceEventSeqs: [price.seq, 0] };
    if (native) session.append("user/message", message, options);
    else appendCutCheckpoint(session, message, options);
    afterAppend?.();
    if (native) {
      assert.ok(recordNativeCompaction(state, session, price.seq + 1, compactionId));
      assert.equal(recordNativeCompaction(state, session, price.seq + 1, compactionId), false);
    }
    else recordLocalCut(state, session, 80);
  };
  return native ? withPendingNativeCompaction(session, commit) : commit();
}

async function expectTotals(state, session, native, cuts = 0) {
  assert.equal(await restoreStats(state, session, meter), true);
  assert.equal(state.nativeCompactions ?? 0, native);
  assert.equal(state.localCutCount ?? 0, cuts);
  assert.equal(state.cutSavedTokens ?? 0, cuts * 80);
}

async function siblingEngine(t, x) {
  const scope = x.ctx.isolate("compaction");
  const engine = new Engine(scope, { auto: false, retainTokens: 100 });
  t.after(() => scope.fiber.dispose());
  await engine.answeredRoute;
  engine.engineFor = () => ({ engine: "cloud", source: "fixture" });
  engine.stateFor(x.agent);
  engine.summarize = async () => ({ summary: [{ type: "text", text: "Completed work." }],
    provider: "fixture", model: "offline-native-summary" });
  return engine;
}

function nativeSpans(x, count) {
  x.begin();
  const spans = Array.from({ length: count }, (_, i) => {
    const from = x.session.surface.nodes.length;
    const { seq: end } = x.round(`native-${i}`, "stable evidence\n".repeat(800));
    const seqs = x.session.surface.nodes.slice(from);
    const tokens = seqs.reduce((sum, seq) =>
      sum + x.meter.estimateMessage(x.session.deriveEventMessage(x.session.eventAt(seq))), 0);
    return { start: seqs[0], end, tokens, card: { ok: true, text: "Completed work." } };
  });
  x.round("native-tail", "recent evidence");
  x.end();
  x.begin("Continue working");
  x.capture();
  return spans;
}

function captureWriter(writer, x) {
  for (const event of x.session.snapshotEvents()) {
    writer.noteEvent(x.session, event);
    if (event.type === "tool/result") writer.captureOne(x.session, event);
  }
  writer.captureSession(x.session);
}

async function commitNative(writer, x, route, span) {
  // The sibling owns the agent only during the write. Status is read through
  // the original scope after handover.
  const previous = x.agent.ctx;
  x.agent.ctx = writer.ctx;
  try {
    if (route === "official") return await writer.commitOfficialRegion(span.start, span.end, x.agent, x.signal);
    const turn = x.session.snapshotEvents().findLast(event => event.type === "turn/start").data.turn;
    return await writer.commitSelectedSpan(x.agent, span, x.signal, { turn });
  } finally {
    x.agent.ctx = previous;
  }
}

for (const route of ["official", "selected"]) {
  test(`#193 ${route}: a status owner restored at zero sees seven sibling native commits and fresh replay`, async t => {
    const x = await setup(t);
    const writer = await siblingEngine(t, x);
    const spans = nativeSpans(x, 7);
    captureWriter(writer, x);
    const state = x.engine.stateFor(x.agent);
    const status = () => {
      const state = x.engine.stateFor(x.agent);
      x.notice();
      return controlStatus(x.engine, x.agent, state.penro);
    };
    assert.equal((await status()).nativeCompactions, 0);
    const sibling = stateFor(x.session), append = x.session.append.bind(x.session);
    let attached = false;
    t.mock.method(x.session, "append", (...args) => {
      const event = append(...args);
      if (!attached && event.type === "user/message" && event.surfaceOp?.op === "replace") {
        attached = true;
        bindStats(sibling, x.session);
      }
      return event;
    });
    for (const span of spans) await commitNative(writer, x, route, span);
    assert.equal(attached, true);
    assert.equal(x.session.snapshotEvents().filter(event => event.type === "compaction/summary").length, 7);
    assert.equal(writer.stateFor(x.agent).nativeCompactions, 7);
    assert.equal((await status()).nativeCompactions, 7);
    assert.equal((await status()).nativeCompactions, 7);
    assert.equal(state.nativeCompactions, 7);
    assert.equal(await restoreStats(sibling, x.session, x.meter), true);
    assert.equal(sibling.nativeCompactions, 7);
    const fresh = stateFor(x.session);
    bindStats(fresh, x.session);
    assert.equal(await restoreStats(fresh, x.session, x.meter), true);
    assert.equal(fresh.nativeCompactions, 7);
    x.engine.dropSessionState(x.session.id);
    assert.equal((await status()).nativeCompactions, 7);
    if (x.engine.answeredRoute != null) {
      x.end();
      const storage = await persist(x);
      const reader = await storage.backend().open(x.session.id, "read");
      let saved;
      try { saved = { header: reader.header, inheritedEventCount: 0, ...await reader.read() }; }
      finally { await reader.close(); }
      const reopened = await setup(t, {}, saved);
      reopened.notice();
      const restored = await controlStatus(reopened.engine, reopened.agent, reopened.engine.stateFor(reopened.agent).penro);
      assert.equal(restored.nativeCompactions, 7);
    }
  });

  test(`#193 ${route}: failures count only a native replacement that actually changed the surface`, async t => {
    const x = await setup(t);
    const writer = await siblingEngine(t, x);
    const [span] = nativeSpans(x, 1);
    captureWriter(writer, x);
    const commit = () => commitNative(writer, x, route, span);
    x.notice();
    const status = () => controlStatus(x.engine, x.agent, x.engine.stateFor(x.agent).penro);
    assert.equal((await status()).nativeCompactions, 0);
    const summarize = writer.summarize;
    writer.summarize = async () => { throw Error("before native replacement"); };
    await assert.rejects(commit(), /before native replacement/);
    assert.equal((await status()).nativeCompactions, 0);
    writer.summarize = summarize;
    const append = x.session.append.bind(x.session);
    let failed = false;
    t.mock.method(x.session, "append", (...args) => {
      const event = append(...args);
      if (!failed && event.type === "compaction/end" && !event.data.error) {
        failed = true;
        throw Error("after native replacement");
      }
      return event;
    });
    if (route === "official") await assert.rejects(commit(), /after native replacement/);
    else await commit();
    assert.equal(failed, true);
    assert.equal((await status()).nativeCompactions, 1);
    const fresh = stateFor(x.session);
    bindStats(fresh, x.session);
    assert.equal(fresh.statsPrefix.end, x.session.seq);
    assert.equal(await restoreStats(fresh, x.session, x.meter), true);
    assert.equal(fresh.nativeCompactions, 1);
  });
}

test("native counts are session-scoped and merge once while shared history recovery is pending", async () => {
  const session = memorySession(), reopened = memorySession(session.id);
  const reader = stateFor(session), writer = stateFor(session), other = stateFor(reopened);
  for (const [state, target] of [[reader, session], [writer, session], [other, reopened]]) bindStats(state, target);
  let finish, reads = 0;
  session.readEvents = (from, to) => new Promise(resolve => {
    reads++;
    finish = () => resolve(session.snapshotEvents().slice(from, to));
  });
  const loads = [restoreStats(reader, session, meter), restoreStats(reader, session, meter)];
  replace(session, writer);
  replace(reopened, other);
  finish();
  assert.deepEqual(await Promise.all(loads), [true, true]);
  assert.equal(reads, 1);
  await expectTotals(reader, session, 1);
  await expectTotals(other, reopened, 1);
  bindStats(reader, reopened);
  await expectTotals(reader, reopened, 1);
});

test("a native pending boundary includes completed cut and native deltas before a sibling binds", async () => {
  const session = memorySession(), writer = stateFor(session), sibling = stateFor(session);
  bindStats(writer, session);
  withPendingNativeCompaction(session, () => {
    replace(session, writer, false);
    replace(session, writer);
    bindStats(sibling, session);
    assert.equal(sibling.statsPrefix.end, 1);
    replace(session, writer);
  });
  await expectTotals(sibling, session, 2, 1);
  await expectTotals(sibling, session, 2, 1);
  const fresh = stateFor(session);
  bindStats(fresh, session);
  assert.equal(fresh.statsPrefix.end, session.seq);
  await expectTotals(fresh, session, 2, 1);
});

test("a cut pending boundary wins when a native replacement and sibling binding are reentrant", async () => {
  const session = memorySession(), writer = stateFor(session), sibling = stateFor(session);
  bindStats(writer, session);
  let attached = false;
  session.onAppend = event => {
    if (attached || event.data?.source?.kind !== "spine-checkpoint") return;
    attached = true;
    replace(session, writer);
    bindStats(sibling, session);
    assert.equal(sibling.statsPrefix.end, event.seq);
  };
  replace(session, writer, false);
  await expectTotals(sibling, session, 1, 1);
  const fresh = stateFor(session);
  bindStats(fresh, session);
  await expectTotals(fresh, session, 1, 1);
});

test("overlapping async native operations release boundaries independently when they settle out of order", async () => {
  const session = memorySession(), writer = stateFor(session), sibling = stateFor(session);
  bindStats(writer, session);
  let finishFirst, finishSecond;
  const first = withPendingNativeCompaction(session, async () => {
    await new Promise(resolve => { finishFirst = resolve; });
    replace(session, writer);
    return "first";
  });
  session.append("step/end", {});
  const secondBoundary = session.seq;
  const second = withPendingNativeCompaction(session, async () => {
    await new Promise(resolve => { finishSecond = resolve; });
    replace(session, writer);
    return "second";
  });
  finishFirst();
  assert.equal(await first, "first");
  bindStats(sibling, session);
  assert.equal(sibling.statsPrefix.end, secondBoundary);
  await expectTotals(sibling, session, 1);
  finishSecond();
  assert.equal(await second, "second");
  await expectTotals(sibling, session, 2);
  const fresh = stateFor(session);
  bindStats(fresh, session);
  assert.equal(fresh.statsPrefix.end, session.seq);
  await expectTotals(fresh, session, 2);
});

test("failed synchronous and asynchronous native operations clear their boundaries without inventing commits", async () => {
  const session = memorySession(), writer = stateFor(session);
  bindStats(writer, session);
  assert.throws(() => withPendingNativeCompaction(session, () => {
    session.append("step/end", {});
    throw Error("before replacement");
  }), /before replacement/);
  await assert.rejects(withPendingNativeCompaction(session, async () => {
    session.append("step/end", {});
    throw Error("asynchronous failure");
  }), /asynchronous failure/);
  const fresh = stateFor(session);
  bindStats(fresh, session);
  assert.equal(fresh.statsPrefix.end, session.seq);
  await expectTotals(fresh, session, 0);
  assert.equal(withPendingNativeCompaction(session, () => 42), 42);
  replace(session, writer);
  await expectTotals(writer, session, 1);
});

test("failed history reads and warned dock polls still synchronize both live counters", async () => {
  const session = memorySession(), reader = stateFor(session), writer = stateFor(session);
  bindStats(reader, session);
  bindStats(writer, session);
  let reads = 0;
  session.readEvents = async () => { reads++; return []; };
  assert.equal(await restoreStats(reader, session, meter), false);
  replace(session, writer);
  replace(session, writer, false);
  assert.equal(await restoreStats(reader, session, meter, null, { dock: true }), false);
  assert.equal(reads, 1);
  assert.deepEqual([reader.nativeCompactions, reader.localCutCount, reader.cutSavedTokens], [1, 1, 80]);
  assert.equal(await restoreStats(reader, session, meter), false);
  assert.equal(reads, 2);
  assert.deepEqual([reader.nativeCompactions, reader.localCutCount, reader.cutSavedTokens], [1, 1, 80]);
});

test("large dock restores synchronize live counters before returning and after background replay", async () => {
  const session = memorySession("large-native-handover", 1025), reader = stateFor(session), writer = stateFor(session);
  bindStats(reader, session);
  bindStats(writer, session);
  replace(session, writer);
  replace(session, writer, false);
  assert.equal(await restoreStats(reader, session, meter, null, { dock: true }), null);
  assert.deepEqual([reader.nativeCompactions, reader.localCutCount], [1, 1]);
  const pending = reader.statsPrefix.pending;
  replace(session, writer);
  assert.equal(await pending, true);
  assert.deepEqual([reader.nativeCompactions, reader.localCutCount], [2, 1]);
  await expectTotals(reader, session, 2, 1);
});

test("#195 an engine that lost ownership while summarizing cannot publish a checkpoint", async t => {
  const x = await setup(t);
  const [span] = nativeSpans(x, 1);
  const entered = Promise.withResolvers(), pending = Promise.withResolvers();
  x.engine.summarize = async () => {
    entered.resolve();
    return pending.promise;
  };
  const generation = x.session.surface.replaceGeneration;
  const commit = x.engine.commitSelectedSpan(x.agent, span, x.signal);
  await entered.promise;
  x.agent.ctx = { compaction: {} };
  pending.resolve({ summary: [{ type: "text", text: "A stale summary." }], provider: "fixture", model: "summary" });
  assert.equal(await commit, false);
  assert.equal(x.session.surface.replaceGeneration, generation);
  assert.equal(x.session.snapshotEvents().some(event => event.type === "compaction/summary"), false);
});

for (const mode of ["region", "manual"]) {
  test(`#193 ${mode}: image recovery without a replacement cannot credit or reset native compaction`, async t => {
    const x = await setup(t);
    installImageOffload(x.ctx);
    x.begin([createUserMessage({ source: { kind: "user" }, content: [
      { type: "text", text: "Analyze the image" }, { type: "image", data: "AA==", mimeType: "image/png" },
    ] })]);
    x.round("image", "recorded evidence\n".repeat(600));
    const nodes = x.session.surface.nodes;
    const start = nodes[0], end = nodes.at(-1);
    x.round("tail");
    if (mode === "manual") {
      x.end();
      x.agent.status = "idle";
    }
    x.notice();
    const state = x.engine.stateFor(x.agent);
    const reset = t.mock.method(state.penro, "onNativeCompacted");
    let attempts = 0;
    x.engine.summarize = async () => {
      if (++attempts === 1) throw new LlmError("offload", IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages: 1 });
      throw Error("summary failed after offload");
    };
    const { contentGeneration, replaceGeneration } = x.session.surface;
    assert.ok(Number.isInteger(replaceGeneration));
    await assert.rejects(mode === "manual" ? x.engine.compactNow(x.agent, x.signal)
      : x.engine.commitOfficialRegion(start, end, x.agent, x.signal), error =>
      (error.cause ?? error).message === "summary failed after offload");
    assert.equal(attempts, 2);
    assert.equal(x.session.surface.contentGeneration, contentGeneration + 1);
    assert.equal(x.session.surface.replaceGeneration, replaceGeneration);
    assert.equal(state.nativeCompactions ?? 0, 0);
    assert.equal(reset.mock.callCount(), 0);
    const fresh = stateFor(x.session);
    bindStats(fresh, x.session);
    await expectTotals(fresh, x.session, 0);
  });
}

test("#195 Basic cannot commit a native summary returned after ownership switched", async t => {
  const x = await setup(t);
  const [span] = nativeSpans(x, 1);
  const entered = Promise.withResolvers(), pending = Promise.withResolvers();
  x.engine.summarize = () => {
    entered.resolve();
    return pending.promise;
  };
  const generation = x.session.surface.replaceGeneration;
  const commit = x.engine.commitOfficialRegion(span.start, span.end, x.agent, x.signal);
  await entered.promise;
  x.agent.ctx = { compaction: {} };
  pending.resolve({ summary: [{ type: "text", text: "A stale summary." }], provider: "fixture", model: "summary" });
  await assert.rejects(commit, /ownership lost/);
  assert.equal(x.session.surface.replaceGeneration, generation);
  assert.equal(x.session.snapshotEvents().some(event => event.type === "compaction/summary"), false);
});

test("#195 Basic rechecks ownership at final stability pricing after the summary resolves", async t => {
  const x = await setup(t);
  const [span] = nativeSpans(x, 1);
  const pending = Promise.withResolvers();
  x.engine.summarize = () => pending.promise;
  const generation = x.session.surface.replaceGeneration;
  const commit = x.engine.commitOfficialRegion(span.start, span.end, x.agent, x.signal);
  // Register after the summarizer's await but before Basic resumes its transaction.
  pending.promise.then(() => { x.agent.ctx = { compaction: {} }; });
  pending.resolve({ summary: [{ type: "text", text: "A stale summary." }], provider: "fixture", model: "summary" });
  await assert.rejects(commit, /ownership lost/);
  assert.equal(x.session.surface.replaceGeneration, generation);
  assert.equal(x.session.snapshotEvents().some(event => event.type === "compaction/summary"), false);
});

test("#193 an aborted official attempt cannot count a concurrent local replacement", async t => {
  const x = await setup(t);
  const [span] = nativeSpans(x, 1);
  const state = x.engine.stateFor(x.agent);
  const generation = x.session.surface.replaceGeneration;
  await assert.rejects(x.engine.trackNativeReplacement(x.agent, async () => {
    const lifecycle = { compactionId: "aborted", turn: 2 };
    x.append("compaction/start", lifecycle);
    const seqs = [span.start, span.end];
    const prune = x.append("compaction/prune", { shadowedSeqs: seqs, shadowedTokenCount: span.tokens,
      shadowedRange: { start: span.start, end: span.end } });
    x.append("user/message", createUserMessage({ source: { kind: "spine-checkpoint", compactionId: "local" },
      content: [{ type: "text", text: "local extract" }] }), {
      surfaceOp: { op: "replace", startSeq: span.start, endSeq: span.end }, sourceEventSeqs: [prune.seq, ...seqs],
    });
    x.append("compaction/end", { ...lifecycle, error: "aborted" });
    throw Error("aborted");
  }), /aborted/);
  assert.ok(x.session.surface.replaceGeneration > generation);
  assert.equal(state.nativeCompactions ?? 0, 0);
});

test("#187 unavailable backup never implies a pointer or loses the missing-definition warning", async t => {
  const x = await setup(t);
  const [span] = nativeSpans(x, 1);
  const fail = async () => { throw Object.assign(Error("full"), { code: "ENOSPC" }); };
  x.engine.saveFusedRestoreAsync = x.engine.saveShadowAsync = fail;
  x.engine.summarizeOfficial = async () => ({ summary: [{ type: "text", text: "Continue." }],
    provider: "fixture", model: "summary" });
  await x.engine.commitOfficialRegion(span.start, span.end, x.agent, x.signal);
  const text = x.session.snapshotEvents().find(e => e.type === "compaction/summary").data.summary.map(b => b.text).join(" ");
  assert.doesNotMatch(text, /official:/);
  assert.match(text, /Never invent.*definitions.*parent agent/);
});

for (const full of [true, false]) {
  test(`#187 #208 fold:index ignores a quoted old footer after ${full ? "ENOSPC" : "a successful backup"}`, async t => {
    const x = await setup(t);
    const [span] = nativeSpans(x, 1);
    const old = "official:1234567890000-1234abcd";
    const quote = `Previous notes: [shadow:${old}]\n[Live Compact official backup: archived as ${old}.]`;
    if (full) {
      const fail = async () => { throw Object.assign(Error("full"), { code: "ENOSPC" }); };
      x.engine.saveFusedRestoreAsync = x.engine.saveShadowAsync = fail;
    }
    x.engine.summarizeOfficial = async () => ({ summary: [{ type: "text", text: quote }],
      provider: "fixture", model: "summary" });
    await x.engine.commitOfficialRegion(span.start, span.end, x.agent, x.signal);
    const { data } = x.session.snapshotEvents().find(e => e.type === "compaction/summary");
    assert.equal(data.summary[0].text, quote);
    const index = await x.context({ action: "read", target: "fold:index" });
    const rows = index.lines.map(row => row.text).join("\n");
    assert.ok(!rows.includes(old));
    if (full) {
      assert.equal(data.officialBackup, null);
      assert.match(data.summary.at(-1).text, /No verified backup.*Never invent.*definitions.*parent agent/);
      assert.doesNotMatch(rows, /official:|Official compaction backup/);
    } else {
      assert.match(data.officialBackup, /^official:\d+-[a-f0-9]{8}$/);
      assert.ok(data.summary.at(-1).text.includes(`[shadow:${data.officialBackup}]`));
      assert.ok(rows.endsWith(data.officialBackup));
    }
  });
}
