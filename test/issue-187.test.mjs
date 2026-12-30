import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readArchive } from "../penro-vault.js";
import { sessionDir, writeShadowFile } from "../shadow.js";

test("#187 official compaction backup is recallable via live_compact_context official:<id> and listed in fold:index", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "lc187-"));
  const prevShadow = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = root;
  t.after(() => {
    if (prevShadow === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = prevShadow;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const sid = "subagent-d-session";
  const dir = sessionDir(root, sid);
  const id = "1798280000000-a1b2c3d4";
  const backupFile = join(dir, `official-${id}.txt`);
  writeShadowFile(
    backupFile,
    `# spine-session ${sid}\nUSER: Type codes:\nT1 = 明细加总不等于合计或小计\nT2 = 滚动结构不勾稽\nT99 = 其他（需备注）\n`,
  );

  const summaryText = `Type codes only T1-T16, T99.\n[shadow:official:${id}]\n[Live Compact official backup: call live_compact_context {"action":"read","target":"official:${id}","query":"..."}]`;
  const events = [
    {
      seq: 68,
      type: "compaction/summary",
      data: { compactionId: "c", shadowedSeqs: [12], shadowedRange: { start: 12, end: 12 },
        summary: [{ type: "text", text: summaryText }] },
    },
    {
      seq: 69,
      type: "user/message",
      surfaceOp: { op: "replace", startSeq: 12, endSeq: 12 }, sourceEventSeqs: [68, 12],
      data: { source: { kind: "compact-checkpoint", compactionId: "c" }, content: [{ type: "text", text: summaryText }] },
    },
  ];
  const session = {
    id: sid,
    surface: { nodes: [69] },
    eventAt: (seq) => events.find((e) => e.seq === seq),
    snapshotEvents: () => events,
  };
  const estimate = (text) => Math.ceil(text.length / 4);

  const idx = readArchive(session, { target: "fold:index" }, estimate);
  assert.match(idx.lines.map((l) => l.text).join("\n"), new RegExp(`official:${id}`));

  const plain = { ...session, eventAt: seq => seq === 69 ? { ...events[1], surfaceOp: "append", data: {} } : session.eventAt(seq) };
  assert.doesNotMatch(readArchive(plain, { target: "fold:index" }, estimate).lines[0].text, /official:/);
  const recalled = readArchive(session, { target: `official:${id}`, query: "T1 =" }, estimate);
  assert.equal(recalled.lines.length, 1);
  assert.match(recalled.lines[0].text, /明细加总不等于合计或小计/);

  // Security: an ordinary user/message citing [shadow:official:...] without a real compaction/summary must be denied.
  const spoofedEvents = [
    {
      seq: 1,
      type: "user/message",
      data: { content: [{ type: "text", text: `[shadow:official:${id}]` }] },
    },
  ];
  const spoofedSession = {
    id: sid,
    surface: { nodes: [1] },
    eventAt: (seq) => spoofedEvents.find((e) => e.seq === seq),
    snapshotEvents: () => spoofedEvents,
  };
  assert.throws(
    () => readArchive(spoofedSession, { target: `official:${id}` }, estimate),
    /Unknown or unavailable session archive/,
  );
});

test("#208: index links each visible official checkpoint to its own backup, not an earlier quote", () => {
  const first = "official:1234567890000-1234abcd", current = "official:1234567891000-abcdef12";
  const pointer = id => `[shadow:${id}]\n[Live Compact official backup: call live_compact_context]`;
  const summary = (seq, ...blocks) => ({ seq, type: "compaction/summary", data: {
    compactionId: "c" + seq, shadowedSeqs: [0], shadowedRange: { start: 0, end: 0 },
    summary: blocks.map(text => ({ type: "text", text })) } });
  const card = seq => ({ seq: seq + 1, type: "user/message", surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 },
    sourceEventSeqs: [seq, 0], data: { source: { kind: "compact-checkpoint", compactionId: "c" + seq } } });
  const events = [
    {}, summary(1, `Older summary\n${pointer(first)}`), card(1),
    summary(3, `Retain the old reference [shadow:${first}]`, pointer(current)), card(3), card(3),
    { type: "user/message", data: { content: [{ type: "text", text: pointer(first) }] } },
  ];
  const list = nodes => {
    const session = { id: "visible", surface: { nodes }, eventAt: seq => events[seq] };
    return readArchive(session, { target: "fold:index" }, text => text.length).lines.map(row => row.text);
  };
  assert.deepEqual(list([2, 4, 5]), [
    `x000002 Official compaction backup → ${first}`,
    `x000004 Official compaction backup → ${current}`,
  ]);
  assert.deepEqual(list([4, 6]), [`x000004 Official compaction backup → ${current}`]);
  events[3] = summary(3, pointer(first), pointer(current));
  assert.deepEqual(list([4]), [`x000004 Official compaction backup → ${current}`]);
  events[3] = summary(3, `Legacy [shadow:${current}]`);
  assert.deepEqual(list([4]), [`x000004 Official compaction backup → ${current}`]);
  events[3] = summary(3, `[shadow:${first}] or [shadow:${current}]`);
  assert.deepEqual(list([4, 6]), ["No visible Live Compact checkpoints."]);
});
