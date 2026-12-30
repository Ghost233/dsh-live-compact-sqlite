import test from "node:test";
import assert from "node:assert/strict";
import { setup, persist, outerCall } from "./helpers/hybrid.mjs";

// With the fixture's 200k window, 14 full rounds clear the 60k hybrid L2 minimum.
function localTurn(x, prefix) {
  x.begin();
  for (let i = 0; i < 14; i++) x.round(prefix + i);
  x.end();
  x.capture();
}

test("104: multiple local cuts reopen through strict V4, read and write", async (t) => {
  const x = await setup(t);
  for (let turn = 0; turn < 2; turn++) {
    localTurn(x, "c" + turn + "-");
    await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  }
  const events = x.session.snapshotEvents();
  assert.ok(events.filter((e) => e.type === "compaction/prune").length >= 2);
  assert.ok(!events.some((e) => e.type === "compaction/start" || e.type === "compaction/end"));
  await (await persist(x)).reopen();
});

import fs from "node:fs";
import { dirname } from "node:path";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { validateV4 } from "../repair-v4.js";

async function local(t, fail = false) {
  const x = await setup(t);
  localTurn(x, "local-");
  let failures = 0;
  if (fail)
    x.ctx.sessions.flush = async () => {
      failures++;
      throw Error("fixture flush");
    };
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  if (fail) assert.ok(failures);
  assert.ok(x.session.snapshotEvents().some((e) => e.type === "compaction/prune"));
  return x;
}

test("104: failure after replacement cannot emit a stray end", async (t) => {
  const x = await local(t, true);
  assert.equal(
    x.session.snapshotEvents().some((e) => e.type === "compaction/end"),
    false,
  );
  await (await persist(x)).reopen();
});

test("104: strict restore rejects 1.1.23, repair preserves sequences and private original", async (t) => {
  const x = await local(t);
  const events = x.session.snapshotEvents();
  const at = events.findIndex((e) => e.type === "compaction/prune");
  const price = events[at],
    card = events[at + 1];
  const lifecycle = { compactionId: card.data.source.compactionId, turn: null };
  const row = (type, seq) => ({ type, seq, time: price.time, data: lifecycle });
  const broken = [
    ...events.slice(0, at),
    row("compaction/start", at),
    { ...price, seq: at + 1 },
    { ...card, seq: at + 2, sourceEventSeqs: [at, at + 1, ...price.data.shadowedSeqs] },
    row("compaction/end", at + 3),
  ];
  const { file, backend, reopen } = await persist(x, broken);
  const original = fs.readFileSync(file);
  await assert.rejects(validateV4(original), /successful compaction\/end requires one summary/);
  await assert.rejects(backend().open(x.session.id, "read"));
  const cli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, ["bin/dsh-live-compact.js", "repair-v4", ...args], { encoding: "utf8" }),
    );
  const names = () => fs.readdirSync(dirname(file)).sort();
  const before = names();
  assert.deepEqual(cli("--dry-run", dirname(file)).sequences, [[at, at + 1, at + 2, at + 3]]);
  assert.deepEqual(names(), before);
  assert.ok(fs.readFileSync(file).equals(original));
  const fixed = cli(file);
  assert.ok(fs.readFileSync(fixed.backup).equals(original));
  if (process.platform !== "win32")
    for (const path of [file, fixed.backup]) assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  await reopen();
  const h = await backend().open(x.session.id, "read");
  const read = await h.read();
  await h.close();
  assert.deepEqual(read.events[at + 1].data, {
    ...price.data,
    ...{
      compactionId: lifecycle.compactionId,
      provider: "local",
      model: "spine-extract",
      summary: card.data.content.slice(1),
    },
  });
  assert.deepEqual(cli(file).sequences, []);
});

test("104: official pressure summary remains a complete lifecycle", async (t) => {
  const x = await setup(t, { auto: true });
  x.begin();
  x.round("large", "evidence example\n".repeat(57000));
  for (let n = 0; n < 4; n++) x.round("small" + n, "ok");
  x.end();
  x.begin("continue");
  x.llm.stream = async function* () {
    yield { type: "text-delta", index: 0, text: "Summary of completed task." };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const e = x.engine;
  e.listedProviders = () => [{ id: "fixture", visibleModels: ["gpt-5.4"], baseURL: "https://offline.invalid" }];
  e.providerLayers = e.configurableProviders = e.catalogProviders = () => [];
  e.profilePatchText = () => "";
  assert.ok(await e.compactIfNeeded(x.agent, "pressure", x.signal));
  x.end();
  const events = x.session.snapshotEvents();
  assert.deepEqual(
    events.filter((e) => e.type.startsWith("compaction/")).map((e) => e.type),
    ["compaction/start", "compaction/summary", "compaction/end"],
  );
  await (await persist(x)).reopen();
});

test("104: stage fold uses adjacent prune/replace and survives fresh V4 reopen", async (t) => {
  const x = await setup(t);
  x.begin();
  for (let i = 0; i < 11; i++) x.round("stage" + i);
  x.end();
  x.begin("next phase");
  for (let i = 0; i < 3; i++) x.round("recent" + i, "untouched");
  const request = x.notice({ contextWindow: 40000 });
  assert.match(request.messages.at(-1).content[0].text, /live_compact_notice/);
  const { matches } = await x.context({ action: "find", queries: ["healthy response"] });
  const outer = outerCall(x);
  const n = x.session.seq;
  await x.context({
    action: "fold",
    changes: [{ start_id: matches[0].id, end_id: matches.at(-1).id, text: "Earlier work complete." }],
  }, outer.exec);
  const [price, card, ...rest] = x.session.snapshotEvents().slice(n);
  assert.equal(rest.length, 0);
  assert.equal(price.type, "compaction/prune");
  assert.equal(card.type, "user/message");
  assert.deepEqual(card.sourceEventSeqs, [price.seq, ...price.data.shadowedSeqs]);
  outer.finish();
  x.end();
  await (await persist(x)).reopen();
});

const checks = (x) => x.session.snapshotEvents().filter((e) => e.data.source?.kind === "spine-checkpoint");
async function drain(x) {
  x.capture();
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
}
async function work(x, turn, count = 18) {
  x.begin("Investigate phase " + turn);
  for (let i = 0; i < count; i++) x.round("phase-" + turn + "-" + i);
  x.end();
  await drain(x);
}
async function replay(t, disk, x, access, append) {
  const handle = await disk.backend().open(x.session.id, access);
  try {
    const stored = { header: handle.header, inheritedEventCount: 0, ...await handle.read() };
    const offset = stored.events.length;
    const y = await setup(t, {}, stored, process.env.SPINE_SHADOW_DIR);
    assert.deepEqual(y.session.deriveMessages(), x.session.deriveMessages());
    if (append) {
      await append(y);
      await handle.append(y.session.snapshotEvents().slice(offset));
      await handle.flush();
    }
    return y;
  } finally {
    await handle.close();
  }
}

test("104: continue three accumulated turns from disk with another durable local cut", async (t) => {
  const x = await setup(t);
  for (let turn = 1; turn <= 3; turn++) await work(x, turn);
  const n = checks(x).length;
  assert.ok(n >= 5);
  const disk = await persist(x);
  await disk.reopen();
  const y = await replay(t, disk, x, "write", (restored) => work(restored, 4));
  assert.ok(checks(y).length > n);
  const { events } = await validateV4(fs.readFileSync(disk.file));
  assert.deepEqual(events.filter((e) => e.type === "turn/end").map((e) => e.data.turn), [1, 2, 3, 4]);
  assert.equal(events.filter((e) => e.type.startsWith("compaction/")).length, checks(y).length);
  for (const card of checks(y)) {
    const prune = events[card.seq - 1];
    assert.equal(prune.type, "compaction/prune");
    assert.equal(card.surfaceOp.op, "replace");
    assert.deepEqual(card.sourceEventSeqs, [prune.seq, ...prune.data.shadowedSeqs]);
  }
  await replay(t, disk, y, "read");
});

async function pressure(x, id) {
  x.begin("Pressure " + id);
  x.round("pressure-" + id, "evidence example\n".repeat(57000));
  for (let i = 0; i < 4; i++) x.round("recent-" + id + "-" + i, "ok");
  x.end();
  x.begin("Summarize " + id);
  x.llm.stream = async function* () {
    yield { type: "text-delta", index: 0, text: "Summary of completed task " + id };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const e = x.engine;
  e.listedProviders = () => [{ id: "fixture", visibleModels: ["gpt-5.4"], baseURL: "https://offline.invalid" }];
  e.providerLayers = e.configurableProviders = e.catalogProviders = () => [];
  e.profilePatchText = () => "";
  const seq = x.session.seq;
  assert.ok(await e.compactIfNeeded(x.agent, "pressure", x.signal));
  const cycle = x.session.snapshotEvents().slice(seq);
  assert.deepEqual(cycle.map((r) => r.type),
    ["compaction/start", "compaction/summary", "user/message", "compaction/end"]);
  assert.equal(cycle[2].surfaceOp.op, "replace");
  x.end();
}

test("104: ingress, local checkpoint, stage fold, nested merge and both official outcomes survive together", async (t) => {
  const x = await setup(t, { auto: true });
  x.begin();
  const preview = await x.tools.ctx.waterfall("tools/post-execute",
    { agent: x.agent, name: "shell", arguments: { command: "pwd" }, callId: "trace", signal: x.signal },
    { content: [{ type: "text", text: "INFO record\n".repeat(12000) + "trace sentinel" }], isError: false },
    async () => ({ kind: "accept" }));
  assert.match(preview.content[0].text, /shadow:ingress:trace/);
  for (let i = 0; i < 14; i++) x.round("stage-" + i, i === 6 ? preview.content[0].text : undefined);
  x.end();
  await drain(x);
  const cards = checks(x);
  assert.ok(cards.length);
  x.begin("Next milestone");
  for (let i = 0; i < 3; i++) x.round("safe-" + i, "protected");
  x.notice({ contextWindow: 20000 });
  const { matches } = await x.context({ action: "find", queries: ["healthy response"] });
  assert.equal(matches[3].id, "x" + String(cards[0].seq).padStart(6, "0"));
  const first = outerCall(x);
  const folded = await x.context({ action: "fold", changes: [
    { start_id: matches[0].id, end_id: matches[2].id, text: "First investigation complete" },
  ] }, first.exec);
  first.finish();
  x.round("trigger", "resume work");
  x.notice({ contextWindow: 1500 });
  const pair = await x.context({ action: "find", queries: ["First investigation complete", "Spine extract"] });

  const [a, b] = pair.matches;
  assert.deepEqual([a, b].map((m) => x.session.eventAt(Number(m.id.slice(1))).data.source.kind),
    ["spine-fold", "spine-checkpoint"]);
  const second = outerCall(x);
  const merged = await x.context({ action: "replace", changes: [
    { start_id: a.id, end_id: b.id, text: "Merged investigation and checkpoint" },
  ] }, second.exec);
  second.finish();
  x.end();
  await pressure(x, "official");
  const lifecycle = { compactionId: "failed-summary", turn: null };
  x.append("compaction/start", lifecycle);
  x.append("compaction/end", { ...lifecycle, error: "fixture summary failed" });
  const disk = await persist(x);
  await disk.reopen();
  const y = await replay(t, disk, x, "read");
  const read = (target, query) => y.context({ action: "read", target, query });
  assert.equal((await read("ingress:trace", "trace sentinel")).lines[0].text, "trace sentinel");
  for (const card of cards) assert.ok((await read("cut:" + card.data.source.compactionId)).totalLines > 1);
  assert.ok((await read(folded.folded[0], "healthy response")).lines.length);
  assert.ok((await read(merged.folded[0] + ":catalog", folded.folded[0])).lines.length);
});

import { once } from "node:events";
import { sessionFormatCatalog } from "@deepseek-ai/dsh-session-format-catalog";

test("104: mixed multi-frame log repairs exactly four legacy quartets only under exclusive ownership", async (t) => {
  const official = await setup(t, { auto: true });
  await pressure(official, "one");
  await pressure(official, "two");
  const x = await replay(t, await persist(official), official, "write");
  // The 53-round repair fixture exceeds the default physical input budget.
  x.session.requestContext = () => ({ ...x.agent.options, contextWindow: 400000 });
  await work(x, 5, 53);
  const events = x.session.snapshotEvents();
  const cards = checks(x);
  assert.ok(cards.length >= 6, JSON.stringify(cards.map((c) => c.seq)));
  const rows = events.slice(0, cards[1].seq - 1);
  const sequences = [];
  // Only the tail consists of adjacent local replacements. Their ranges
  // address earlier unchanged tool rows, so no source offsets may drift.
  for (const card of cards.slice(1)) {
    const price = events[card.seq - 1];
    const seq = rows.length;
    const legacy = sequences.length < 4;
    const data = { compactionId: card.data.source.compactionId, turn: null };
    if (legacy) {
      sequences.push([seq, seq + 1, seq + 2, seq + 3]);
      rows.push({ type: "compaction/start", seq, time: price.time, data });
    }
    rows.push({ ...price, seq: rows.length });
    rows.push({ ...card, seq: rows.length,
      sourceEventSeqs: [seq, ...(legacy ? [seq + 1] : []), ...price.data.shadowedSeqs] });
    if (legacy) rows.push({ type: "compaction/end", seq: rows.length, time: card.time, data });
  }
  assert.equal(rows.length, events.length + 8);
  const { file, reopen } = await persist(x, rows, 50);
  const dir = dirname(file);
  const names = () => fs.readdirSync(dir).sort();
  const original = fs.readFileSync(file);
  await assert.rejects(validateV4(original), /successful compaction\/end requires one summary/);
  const before = names();
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ["bin/dsh-live-compact.js", "repair-v4", ...args, file], { encoding: "utf8" }));
  const unchanged = () => {
    assert.deepEqual(names(), before);
    assert.ok(fs.readFileSync(file).equals(original));
  };
  assert.deepEqual(cli("--dry-run").sequences, sequences);
  unchanged();

  const holder = fork(new URL("./helpers/session-lease.mjs", import.meta.url), [dir, x.session.id]);
  const exit = once(holder, "exit");
  try {
    assert.equal(await Promise.race([once(holder, "message").then(([msg]) => msg), exit]), "locked");
    const result = spawnSync(process.execPath, ["bin/dsh-live-compact.js", "repair-v4", file],
      { encoding: "utf8", timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(holder.exitCode, null);
    assert.ok(result.status > 0);
    assert.match(result.stderr, /already owned|EAGAIN|EWOULDBLOCK|temporarily unavailable|would block/i);
    unchanged();
  } finally {
    if (holder.connected) holder.disconnect();
    assert.deepEqual(await exit, [0, null]);
  }

  const fixed = cli();
  assert.deepEqual(fixed.sequences, sequences);
  assert.ok(fixed.backup.startsWith(file + ".bak-"));
  assert.ok(fs.readFileSync(fixed.backup).equals(original));
  const repaired = await validateV4(fs.readFileSync(file));
  const encoded = (row) => JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(row));
  for (const row of rows) {
    const actual = repaired.events[row.seq];
    if (!sequences.some((s) => s[1] === row.seq)) {
      assert.equal(encoded(actual), encoded(row), "untouched V4 row " + row.seq);
      continue;
    }
    const card = rows[row.seq + 1];
    assert.deepEqual(actual, { ...row, type: "compaction/summary", data: {
      ...row.data, compactionId: card.data.source.compactionId, provider: "local", model: "spine-extract",
      summary: card.data.content.slice(1),
    } });
  }
  await reopen();
  assert.deepEqual(cli("--dry-run").sequences, []);
});
