import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { captureToolResult, rawName } from "../raw.js";
import { readSessionRawPinSeq, recordSessionRawPin, sessionDir } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

function pinAndCursorFiles(root) {
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.startsWith(".spine-raw-pin") || entry.name.startsWith("spine-capture")) found.push(path);
    }
  };
  walk(root);
  return found;
}

test("SQLite pins and capture cursors stay monotonic and survive restart without journal or cursor files", (t) => {
  process.env.SPINE_SQLITE = "1";
  t.after(() => { delete process.env.SPINE_SQLITE; });
  const h = runtime(t);
  const dir = sessionDir(h.root, "session-pins");
  const s1 = captureToolResult({ dir, toolCallId: "p-1", text: "alpha" });
  const s2 = captureToolResult({ dir, toolCallId: "p-2", text: "beta" });
  assert.equal(s1.ok && s2.ok, true);

  const seq1 = readSessionRawPinSeq(dir);
  assert.ok(seq1 >= 2, "pins bumped inside capture");
  assert.equal(recordSessionRawPin(dir, rawName("p-1")), true);
  const seq2 = readSessionRawPinSeq(dir);
  assert.ok(seq2 > seq1, "sequence is strictly monotonic");
  assert.deepEqual(pinAndCursorFiles(h.root), []);

  const f = h.use(fixture({ id: "session-pins" }));
  const a = h.engine().engine;
  a.persistCapture = true;
  a.writeCaptureCursor(f.session.id, 42);
  const fresh = h.engine().engine;
  fresh.persistCapture = true;
  assert.equal(fresh.readCaptureCursor(f.session.id), 42);
  assert.deepEqual(pinAndCursorFiles(h.root), []);
});
