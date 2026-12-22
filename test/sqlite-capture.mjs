import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { captureToolResult, readRawToolResult, verifiedRaw } from "../raw.js";
import { recordSessionRawPin, sessionDir } from "../shadow.js";
import { runtime } from "./helpers/runtime.mjs";

function rawFilesUnder(root) {
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/^raw-[0-9a-f]{16}\.txt(\.meta\.json)?$/.test(entry.name)) found.push(path);
    }
  };
  walk(root);
  return found;
}

test("SQLite store saves raw bodies and metadata without per-result files and reads them back", (t) => {
  process.env.SPINE_SQLITE = "1";
  t.after(() => { delete process.env.SPINE_SQLITE; });
  const h = runtime(t);
  const dir = sessionDir(h.root, "session-a");
  const saved = captureToolResult({ dir, toolCallId: "call-1", text: "完整工具原文\n第二行", turn: 1, name: "read", pathLabel: "a.txt" });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.deepEqual(rawFilesUnder(h.root), []);

  const readBack = readRawToolResult({ dir, toolCallId: "call-1", includeText: true });
  assert.equal(readBack.ok, true);
  assert.equal(readBack.path, saved.path);
  assert.equal(readBack.sha256, saved.sha256);
  assert.equal(verifiedRaw(readBack).text, "完整工具原文\n第二行");

  const replay = captureToolResult({ dir, toolCallId: "call-1", text: "完整工具原文\n第二行" });
  assert.equal(replay.ok, true);
  assert.equal(replay.existed, true);

  const conflict = captureToolResult({ dir, toolCallId: "call-1", text: "另一份冲突内容" });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, "duplicate-tool-call-id");

  const otherDir = sessionDir(h.root, "session-b");
  const other = captureToolResult({ dir: otherDir, toolCallId: "call-1", text: "另一个会话的同名调用" });
  assert.equal(other.ok, true);
  assert.notEqual(other.path, saved.path);
  assert.equal(verifiedRaw(readRawToolResult({ dir, toolCallId: "call-1" })).text, "完整工具原文\n第二行");

  assert.equal(recordSessionRawPin(dir, saved.path.split("/").pop()), true);
});

test("when SQLite database cannot be opened, capture fails closed without writing legacy files", (t) => {
  process.env.SPINE_SQLITE = "1";
  t.after(() => { delete process.env.SPINE_SQLITE; });
  const h = runtime(t);
  const dir = sessionDir(h.root, "blocked-session");
  mkdirSync(join(h.root, "spine.sqlite"), { recursive: true });
  const res = captureToolResult({ dir, toolCallId: "blocked-1", text: "must not touch disk" });
  assert.equal(res.ok, false);
  assert.deepEqual(rawFilesUnder(h.root), []);
});
