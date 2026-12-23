import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { captureToolResult } from "../raw.js";
import { closeAllSqliteStores } from "../sqlite-store.js";
import { runtime } from "./helpers/runtime.mjs";

test("full round-trip: upstream files -> auto pause + migrate -> new SQLite writes -> offline export -> original upstream reads everything", async (t) => {
  const prevSqlite = process.env.SPINE_SQLITE;
  const prevDir = process.env.SPINE_SHADOW_DIR;
  const base = mkdtempSync(join(tmpdir(), "spine-roundtrip-"));
  const rootA = join(base, "rootA");
  mkdirSync(rootA, { recursive: true });
  process.env.SPINE_SHADOW_DIR = rootA;
  t.after(() => {
    closeAllSqliteStores();
    if (prevSqlite === undefined) delete process.env.SPINE_SQLITE; else process.env.SPINE_SQLITE = prevSqlite;
    if (prevDir === undefined) delete process.env.SPINE_SHADOW_DIR; else process.env.SPINE_SHADOW_DIR = prevDir;
    rmSync(base, { recursive: true, force: true });
  });

  process.env.SPINE_SQLITE = "0";
  const old = [];
  for (let i = 0; i < 6; i++) {
    const text = "来自上游文件版的原文 " + i + "\n" + "old-content\n".repeat(10);
    const r = captureToolResult({ dir: join(rootA, "sess-old"), toolCallId: "old-" + i, text });
    assert.equal(r.ok, true);
    old.push({ id: "old-" + i, text });
  }

  process.env.SPINE_SQLITE = "1";
  const h = runtime(t);
  process.env.SPINE_SHADOW_DIR = rootA;
  const { engine } = h.engine();
  assert.equal(engine.standDown(), true, "engine must stand down while legacy archive is present");

  await new Promise((resolve, reject) => {
    const check = () => {
      try {
        if (!engine.standDown()) resolve();
        else setTimeout(check, 25);
      } catch (e) { reject(e); }
    };
    setTimeout(check, 25);
  });
  assert.equal(engine.standDown(), false, "engine resumes compression after migration");
  assert.ok(existsSync(join(rootA, "sess-old")), "migrated session stays discoverable for recovery");

  closeAllSqliteStores();
  const fresh = Array.from({ length: 5 }, (_, i) => ({
    id: "new-" + i, text: "迁移后 SQLite 新增原文 " + i + "\n" + "new-content\n".repeat(10),
  }));
  // Offline export must observe an exited owner, not just a closed connection.
  const writer = `
    import assert from "node:assert/strict";
    import { Context } from "@deepseek-ai/cordis";
    import Spine from "./index.js";
    const ctx = new Context(); ctx.logger = { warn() {} };
    const engine = new Spine(ctx.isolate("compaction"), { auto: false });
    const session = { id: "sess-old", surface: { nodes: [] }, eventAt: () => null, snapshotEvents: () => [] };
    for (const [i, { id, text }] of ${JSON.stringify(fresh)}.entries()) {
      const row = engine.captureOne(session, {
        seq: i + 1, type: "tool/result", data: { turn: 1, message: { toolCallId: id, content: [{ type: "text", text }] } },
      });
      assert.ok(row?.ok, JSON.stringify(row));
    }
    await ctx.fiber.dispose();
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", writer]);

  const outDir = join(base, "for-upstream");
  execFileSync(process.execPath, ["bin/export-sqlite-to-files.mjs", rootA, outDir], { cwd: process.cwd() });

  const repoRoot = pathToFileURL(process.cwd() + "/").href;
  const script = `
    const raw = await import(${JSON.stringify(repoRoot + "raw.js")});
    const { default: Spine } = await import(${JSON.stringify(repoRoot + "index.js")});
    const { Context } = await import("@deepseek-ai/cordis");
    const ctx = new Context(); ctx.logger = { warn() {} };
    const engine = new Spine(ctx.isolate("compaction"), { auto: false });
    const result = [];
    for (const item of ${JSON.stringify([...old, ...fresh])}) {
      const got = raw.readRawToolResult({ dir: process.env.SPINE_SHADOW_DIR + "/sess-old", toolCallId: item.id, includeText: true });
      result.push({ id: item.id, ok: got.ok, match: got.text === item.text });
    }
    await ctx.fiber.dispose();
    console.log(JSON.stringify(result));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SPINE_SQLITE: "0", SPINE_SHADOW_DIR: outDir },
    encoding: "utf8",
  });
  const rows = JSON.parse(out.trim().split("\n").pop());
  assert.equal(rows.length, 11);
  for (const row of rows) {
    assert.equal(row.ok, true, row.id + " readable by unmodified upstream");
    assert.equal(row.match, true, row.id + " exact text match in upstream");
  }
});
