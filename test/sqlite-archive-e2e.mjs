import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("offline cutover: legacy writer, SQL writer, export and original file reader", () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "spine-archive-e2e-")));
  const root = join(temp, "input"), out = join(temp, "output");
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  function run(args, dir = root, mode = "1") {
    execFileSync(process.execPath, args, { cwd, timeout: 30000, env: {
      ...process.env, DSH_HOME: temp, SPINE_SHADOW_DIR: dir, SPINE_SQLITE: mode,
      SPINE_SHADOW_MAX_BYTES: "1000000", SPINE_SHADOW_SINGLE_PROCESS: "0",
    }});
  }
  const common = [
    'import assert from "node:assert/strict";',
    'import { archive, loadArchive } from "./penro-vault.js";',
    'import { appendDecision } from "./shadow.js";',
    'const engine = { shadowProtection: () => ({}), stateFor: () => ({}) };',
    'const session = {id: "roundtrip"}; const root = process.env.SPINE_SHADOW_DIR;',
  ].join("\n");
  const write = id => `archive(engine, {session}, "ingress:${id}", "中文-${id}"); assert(appendDecision(root, {sid:session.id, id:"${id}"}));`;
  const read = id => `assert.equal(loadArchive(session,"ingress:${id}").text,"中文-${id}");`;
  try {
    run(["--input-type=module", "-e", common + write("old")], root, "0");
    const log = "spine-decisions.jsonl";
    assert(existsSync(join(root, log)));
    run(["bin/migrate-sqlite-archives.mjs", root]);
    assert(!existsSync(join(root, log)));
    run(["--input-type=module", "-e", common + read("old") + write("new") + read("new")]);
    assert(!existsSync(join(root, log)));
    run(["bin/export-sqlite-to-files.mjs",root,out]);
    run(["--input-type=module", "-e", common + read("old") + read("new")],out,"0");
    assert.deepEqual(readFileSync(join(out,log),"utf8").trim().split("\n").map(l=>JSON.parse(l).id), ["old","new"]);
  } finally {
    assert.equal(realpathSync(temp),temp);
    assert(temp.startsWith(join(realpathSync(tmpdir()),"spine-archive-e2e-")));
    rmSync(temp,{recursive:true,force:true});
  }
});
