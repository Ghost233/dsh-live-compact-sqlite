import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { captureToolResult, readRawToolResult } from "../raw.js";
import { recordSessionRawPin, rotateShadow, sessionDir } from "../shadow.js";
import { searchShadow } from "../shadow-search.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

function rawDiskFiles(root) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^raw-[0-9a-f]{16}\.txt(\.meta\.json)?$/.test(e.name)) out.push(p);
    }
  };
  walk(root);
  return out;
}

test("localCut compresses with SQLite raw backing, remains searchable and readable after session restart", async (t) => {
  process.env.SPINE_SQLITE = "1";
  t.after(() => { delete process.env.SPINE_SQLITE; });
  const h = runtime(t, { modelTransport: async function* () {
    yield { type: "text-delta", index: 0, text: "Summary from the host" };
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const f = h.use(fixture({ totalTokens: 52000 - 8 * 3600 - 240 }));
  const { engine, ctx } = h.engine({ auto: true }, "cloud");
  const agent = { ...f.agent(), status: "running", options: {}, runMaintenance() { throw new Error("idle-only"); } };
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 } });
  const add = (type, data) => f.add(type, data, 0, {});
  add("turn/start", { turn: 2 });
  f.user("Investigate the ledger, keep the last tool results intact.");
  add("request/header", { header: { config: { provider: "test", model: "no-network", maxTokens: 16384 } }, reason: "initial" });
  const marker = "sqlite-unique-token-9f81ab";
  for (let step = 1; step <= 8; step++) {
    add("step/start", { turn: 2, step });
    f.round("tool-" + step, { turn: 2, tokens: 3600, name: step === 8 ? "shell" : "read", text: "INFO " + marker + " line\n" + "payload ok\n".repeat(400) });
    add("step/end", { turn: 2, step });
  }
  h.capture(engine, f);
  const controller = new AbortController();
  await ctx.waterfall("agent/pre-step", { agent, signal: controller.signal, step: 9, turn: 2, messages: [] }, async () => ({ kind: "enter", messages: [] }));
  assert.equal(f.summaries().length, 1, h.warnings.join("\n"));
  assert.deepEqual(rawDiskFiles(h.root), []);

  const dir = sessionDir(h.root, f.session.id);
  const hits = searchShadow({ dir, pattern: marker });
  assert.ok(hits.matches.length >= 1, "search finds SQLite raw text");
  for (const hit of hits.matches) {
    const readBack = readRawToolResult({ dir, toolCallId: "tool-1", includeText: true });
    assert.ok(readBack.text.includes(marker) || hit.file.includes("raw-"));
  }
  const tool1 = readRawToolResult({ dir, toolCallId: "tool-1", includeText: true });
  assert.equal(tool1.ok, true);
  assert.ok(tool1.text.includes(marker));

  const restarted = h.engine({ auto: true }, "cloud").engine;
  restarted.persistCapture = true;
  const cursor = restarted.readCaptureCursor(f.session.id);
  assert.ok(Number.isSafeInteger(cursor) && cursor >= 0);
  const rec = readRawToolResult({ dir, toolCallId: "tool-1", includeText: true });
  assert.equal(rec.text, tool1.text);
});

test("capacity rotation reclaims only unpinned SQLite raw entries and never touches pinned ones", (t) => {
  process.env.SPINE_SQLITE = "1";
  t.after(() => { delete process.env.SPINE_SQLITE; });
  const h = runtime(t);
  const key = "rotate-session";
  const dir = sessionDir(h.root, key);
  const big = "x".repeat(4096);
  for (let i = 0; i < 8; i++) {
    const r = captureToolResult({ dir, toolCallId: "drop-" + i, text: big + i });
    assert.equal(r.ok, true);
  }
  const pinned = captureToolResult({ dir, toolCallId: "keep-me", text: big });
  assert.equal(pinned.ok, true);
  recordSessionRawPin(dir, pinned.path.split("/").pop());
  const pinSeq = readSessionRawPinSeq(dir);
  const reclaimable = rotateShadow({ dir: h.root, sessionKey: key, cap: 1024, incomingBytes: 4096, protectCurrentRawAfterSeq: pinSeq - 1 });
  assert.equal(reclaimable.ok, true, "reclaim succeeds: " + JSON.stringify(reclaimable));
  assert.equal(readRawToolResult({ dir, toolCallId: "keep-me" }).ok, true, "pinned raw must survive rotation");
  assert.equal(readRawToolResult({ dir, toolCallId: "drop-0" }).ok, false);

  const protectedAll = rotateShadow({ dir: h.root, sessionKey: key, cap: 1024, incomingBytes: 512, protectCurrentRawAfterSeq: 0 });
  assert.equal(protectedAll.ok, false, "refuses to delete remaining pinned raw just to fit cap");
});

function readSessionRawPinSeqHelper(dir, path) {
  return recordSessionRawPin(dir, path.split("/").pop()) ? (readSessionRawPinSeq(dir)) : 0;
}
import { readSessionRawPinSeq } from "../shadow.js";
