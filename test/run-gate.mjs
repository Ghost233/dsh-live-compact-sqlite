// Cross-platform file-backend gate runner: keeps upstream file safety tests isolated per test file.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const spec = pkg.scripts["test:gate:files"] || "";
const jobs = [];
for (const part of spec.split(" && ")) {
  const tokens = part.trim().split(/\s+/);
  if (!tokens[0] || tokens[0] !== "node") continue;
  if (tokens.includes("--test") && tokens.filter((t) => t.endsWith(".mjs") || t.endsWith(".js")).length > 1) {
    for (const file of tokens.filter((t) => t.endsWith(".mjs") || t.endsWith(".js"))) {
      jobs.push(["node", "--test", file]);
    }
  } else {
    jobs.push(tokens);
  }
}

let failed = 0;
const startedAll = Date.now();
for (const argv of jobs) {
  const home = mkdtempSync(join(tmpdir(), "spine-gate-home-"));
  const t0 = Date.now();
  const r = spawnSync(argv[0], argv.slice(1), {
    stdio: "pipe",
    encoding: "utf8",
    env: { ...process.env, SPINE_SQLITE: "0", DSH_HOME: home },
    // Some upstream multi-process suites (e.g. issue-27) exceed 120s on CI runners.
    timeout: Number(process.env.SPINE_GATE_TIMEOUT_MS || 360000),
  });
  rmSync(home, { recursive: true, force: true });
  const ok = r.status === 0 && !r.error;
  if (!ok) failed += 1;
  console.log((ok ? "PASS " : "FAIL ") + argv.join(" ") + " (" + (Date.now() - t0) + "ms)");
  if (!ok) {
    console.error(String(r.stdout || "").slice(-2500));
    console.error(String(r.stderr || "").slice(-2500));
  }
}
console.log("file-backend gate: " + (jobs.length - failed) + "/" + jobs.length + " passed in " + (Date.now() - startedAll) + "ms");
process.exit(failed ? 1 : 0);
