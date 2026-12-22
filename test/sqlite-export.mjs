import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { captureToolResult, contentHash } from "../raw.js";
import { recordSessionRawPin, sessionDir } from "../shadow.js";
import { closeAllSqliteStores, sqliteWriteCursor } from "../sqlite-store.js";
import { exportSqliteToLegacyDir } from "../sqlite-export.js";

function makeSqliteData(root) {
  process.env.SPINE_SQLITE = "1";
  const items = [];
  for (const key of ["legacy", "new-session"]) {
    const dir = sessionDir(root, key);
    for (let i = 0; i < 12; i++) {
      const text = "导出验证原文 " + key + " #" + i + " <>&\n" + "数据\n".repeat(15);
      const r = captureToolResult({ dir, toolCallId: key + "-call-" + i, text, turn: 1, name: "read", pathLabel: "file.txt" });
      assert.equal(r.ok, true);
      items.push({ key, id: key + "-call-" + i, text });
    }
    recordSessionRawPin(dir, "raw-" + contentHash(key + "-call-0").slice(0, 16) + ".txt");
    sqliteWriteCursor(root, key, 4242);
  }
  return items;
}

function tempRoot(t) {
  const prev = process.env.SPINE_SQLITE;
  process.env.SPINE_SQLITE = "1";
  const base = mkdtempSync(join(tmpdir(), "spine-sqlite-exp-"));
  t.after(() => {
    closeAllSqliteStores();
    if (prev === undefined) delete process.env.SPINE_SQLITE;
    else process.env.SPINE_SQLITE = prev;
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "shadow");
}

test("export writes upstream-compatible files and refuses non-empty destination without partial output", (t) => {
  const root = tempRoot(t);
  mkdirSync(root, { recursive: true });
  const items = makeSqliteData(root);
  const outDir = join(root, "..", "exported");
  const res = exportSqliteToLegacyDir({ root, outDir });
  assert.equal(res.ok, true, JSON.stringify(res));

  const again = exportSqliteToLegacyDir({ root, outDir });
  assert.equal(again.ok, false, "existing destination is never overwritten");

  const repoRoot = pathToFileURL(process.cwd() + "/").href;
  const baselineRaw = repoRoot + "raw.js";
  const baselineShadow = repoRoot + "shadow.js";
  const script = `
    const raw = await import(${JSON.stringify(baselineRaw)});
    const sh = await import(${JSON.stringify(baselineShadow)});
    const out = [];
    for (const item of ${JSON.stringify(items)}) {
      const dir = sh.sessionDir(process.env.EXPORT_DIR, item.key);
      const got = raw.readRawToolResult({ dir, toolCallId: item.id, includeText: true });
      out.push({ ok: got.ok, text: got.text, expected: item.text, seq: sh.readSessionRawPinSeq(dir) });
    }
    const { default: Spine } = await import(${JSON.stringify(repoRoot + "index.js")});
    const { Context } = await import("@deepseek-ai/cordis");
    const ctx = new Context(); ctx.logger = { warn() {} };
    const engine = new Spine(ctx.isolate("compaction"), { auto: false });
    const cursors = Object.fromEntries(["legacy", "new-session"].map(k => [k, engine.readCaptureCursor(k)]));
    await ctx.fiber.dispose();
    console.log(JSON.stringify({ out, cursors }));
  `;
  const rawOut = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SPINE_SQLITE: "0", SPINE_SHADOW_DIR: outDir, EXPORT_DIR: outDir },
    encoding: "utf8",
  });
  const parsed = JSON.parse(rawOut.trim().split("\n").pop());
  assert.deepEqual(parsed.cursors, { legacy: 4242, "new-session": 4242 }, "upstream engine reads exported cursors");
  for (const row of parsed.out) {
    assert.equal(row.ok, true, "unmodified upstream 1.2.0 must read exported raw");
    assert.equal(row.text, row.expected, "byte-for-byte text match in upstream");
    assert.ok(row.seq > 0, "upstream reads exported pin sequence");
  }
});

test("independent offline script exports via CLI argument without daily CLI changes", (t) => {
  const root = tempRoot(t);
  mkdirSync(root, { recursive: true });
  makeSqliteData(root);
  closeAllSqliteStores();
  const outDir = join(root, "..", "cli-out");
  execFileSync(process.execPath, ["bin/export-sqlite-to-files.mjs", root, outDir], { cwd: process.cwd(), stdio: "pipe" });
  assert.ok(existsSync(join(outDir, "legacy")));
  assert.ok(!readdirSync(join(outDir, "legacy")).some((n) => n.endsWith(".tmp-") || n.includes(".tmp-")));
});
