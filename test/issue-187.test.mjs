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
      data: { summary: [{ type: "text", text: summaryText }] },
    },
    {
      seq: 69,
      type: "user/message",
      sourceEventSeqs: [68],
      data: { content: [{ type: "text", text: summaryText }] },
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
  const summary = (...blocks) => ({ type: "compaction/summary", data: { summary: blocks.map(text => ({ type: "text", text })) } });
  const card = seq => ({ type: "user/message", sourceEventSeqs: [seq], data: { source: { kind: "compact-checkpoint" } } });
  const events = [
    summary(`Older summary\n${pointer(first)}`), card(0),
    summary(`Retain the old reference [shadow:${first}]`, pointer(current)), card(2), card(2),
    { type: "user/message", data: { content: [{ type: "text", text: pointer(first) }] } },
  ];
  const list = nodes => {
    const session = { id: "visible", surface: { nodes }, eventAt: seq => events[seq] };
    return readArchive(session, { target: "fold:index" }, text => text.length).lines.map(row => row.text);
  };
  assert.deepEqual(list([1, 3, 4]), [
    `x000001 Official compaction backup → ${first}`,
    `x000003 Official compaction backup → ${current}`,
  ]);
  assert.deepEqual(list([3, 5]), [`x000003 Official compaction backup → ${current}`]);
  events[2] = summary(pointer(first), pointer(current));
  assert.deepEqual(list([3]), [`x000003 Official compaction backup → ${current}`]);
  events[2] = summary(`Legacy [shadow:${current}]`);
  assert.deepEqual(list([3]), [`x000003 Official compaction backup → ${current}`]);
  events[2] = summary(`[shadow:${first}] or [shadow:${current}]`);
  assert.deepEqual(list([3, 5]), ["No visible Live Compact checkpoints."]);
});
