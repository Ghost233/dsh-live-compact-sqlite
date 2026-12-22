// Cross-platform file-backend gate runner: keeps upstream file safety tests isolated per test file,
// but runs them with bounded concurrency so slow CI runners (especially Windows) finish well within limits.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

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

const concurrency = Math.max(1, Math.min(8, Number(process.env.SPINE_GATE_CONCURRENCY || Math.max(2, Math.min(4, cpus().length || 2)))));
const timeoutMs = Number(process.env.SPINE_GATE_TIMEOUT_MS || 360000);
const results = new Array(jobs.length);
let next = 0;

function killTree(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-proc.pid, "SIGKILL");
    }
  } catch {}
}

function runOne(index) {
  const argv = jobs[index];
  const label = argv.join(" ");
  const home = mkdtempSync(join(tmpdir(), "spine-gate-home-"));
  const shadowDir = join(home, "shadow");
  mkdirSync(shadowDir, { recursive: true });
  const t0 = Date.now();
  return new Promise((resolve) => {
    const proc = spawn(argv[0], argv.slice(1), {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: { ...process.env, SPINE_SQLITE: "0", DSH_HOME: home, SPINE_SHADOW_DIR: shadowDir },
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const append = (s, chunk) => (s.length < 200000 ? s + chunk : s);
    proc.stdout.on("data", (c) => { out = append(out, c.toString("utf8")); });
    proc.stderr.on("data", (c) => { err = append(err, c.toString("utf8")); });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(proc);
    }, timeoutMs);
    const finish = (code) => {
      clearTimeout(timer);
      try { rmSync(home, { recursive: true, force: true }); } catch {}
      results[index] = {
        label,
        ok: code === 0 && !timedOut,
        ms: Date.now() - t0,
        code,
        timedOut,
        out: out.slice(-3000),
        err: err.slice(-3000),
      };
      resolve();
    };
    proc.on("error", (e) => { err += "\n" + String(e); });
    proc.on("close", (code) => finish(code));
  });
}

async function worker() {
  while (next < jobs.length) {
    const index = next++;
    await runOne(index);
  }
}

const startedAll = Date.now();
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

let failed = 0;
for (const r of results) {
  if (!r.ok) failed += 1;
  console.log((r.ok ? "PASS " : "FAIL ") + r.label + " (" + r.ms + "ms)" + (r.timedOut ? " [TIMEOUT]" : ""));
}
for (const r of results) {
  if (!r.ok) {
    console.error("--- failure detail: " + r.label + " (exit " + r.code + ") ---");
    if (r.out) console.error(r.out);
    if (r.err) console.error(r.err);
  }
}
console.log("file-backend gate: " + (jobs.length - failed) + "/" + jobs.length + " passed in " + (Date.now() - startedAll) + "ms (concurrency=" + concurrency + ")");
process.exit(failed ? 1 : 0);
