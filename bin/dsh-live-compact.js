#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readCutStats, reviewCutBatches } from "../shadow.js";

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"));
const arg = process.argv[2];
if (arg === "repair-v4") {
  try {
    const { repairV4 } = await import("../repair-v4.js");
    await repairV4(process.argv.slice(3));
  } catch (error) {
    console.error("repair-v4 failed:", error.message);
    process.exitCode = 1;
  }
} else if (arg === "economics") {
  try {
    const { economics } = await import("../penro-economics.js");
    const { shadowDirectory } = await import("../shadow.js");
    const report = economics(shadowDirectory(), process.argv.slice(3));
    if (process.argv.includes("--json")) console.log(JSON.stringify(report));
    else {
      const hit = (u) => u.cacheHitRate == null ? "n/a" : (100 * u.cacheHitRate).toFixed(2) + "%";
      for (const key of ["mid-turn", "turn-end"]) {
        const g = report[key];
        console.log(`${key}: ${g.paired}/${g.batches} paired; cache ${hit(g.before)} → ${hit(g.after)}; saved ${g.saved}, rewrite ${g.rewrite}`);
        if (g.projection) {
          if (g.paired) console.log(`  Paired requests (estimated USD): ${g.before.estimatedUSD.toFixed(6)} → ${g.after.estimatedUSD.toFixed(6)}`);
          console.log(`  Aggregate break-even calls: ${g.projection.breakEvenCalls ?? "never"}`);
          console.log(`  Scenario over ${report.scenario.calls} calls: ${g.projection.breakEvenBatches}/${g.batches} break even, projected net USD ${g.projection.projectedNetUSD.toFixed(6)}`);
        }
      }
      console.log(`Skipped rows: ${report.skippedRows}. Pairs are observations, not causal savings or bills.`);
    }
    process.exitCode = 0;
  } catch (error) {
    console.error("economics failed:", error.message);
    process.exitCode = 1;
  }
} else if (arg === "stats") {
  const dir = process.env.SPINE_SHADOW_DIR || join(process.env.DSH_HOME || join(homedir(), ".dsh"), "compaction-spine", "shadow");
  if (process.argv.includes("--review")) {
    const report = reviewCutBatches(dir);
    if (process.argv.includes("--json")) console.log(JSON.stringify(report));
    else {
      console.log("Recent cut log: rewriteHeavy = batches with estimated rewrite > saving (tokens, not cost)");
      for (const key of ["mid-turn", "turn-end", "unknown"]) {
        const r = report[key];
        console.log(`${key} batches=${r.batches} cuts=${r.cuts} saved=${r.savedTokens} rewrite=${r.rewriteTokens} rewriteHeavy=${r.rewriteHeavy}`);
      }
      console.log(`skippedRows=${report.skippedRows}`);
    }
    process.exit(0);
  }
  const stats = { ingressOffloadCount: 0, ingressSavedTokens: 0, stageFoldCount: 0, foldCallCount: 0, recallCount: 0, ...readCutStats(dir) };
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(stats));
    process.exit(0);
  }
  const usd = (stats.savedTokens * 0.15) / 1e6;
  console.log(`cuts ${stats.cuts}`);
  console.log(`saved ${stats.savedTokens}`);
  console.log(`rewrite ${stats.rewriteTokens}`);
  if (stats.ingressOffloadCount || stats.stageFoldCount || stats.recallCount) {
    console.log(`ingress ${stats.ingressOffloadCount} saved ${stats.ingressSavedTokens}`);
    console.log(`folds ${stats.stageFoldCount}`);
    console.log(`recalls ${stats.recallCount}`);
  }
  console.log(`估算 $${usd.toFixed(2)}，saved × $0.15/M，未扣除重写未命中成本`);
  process.exit(0);
}
if (arg === "repair-v4" || arg === "economics") process.exit(process.exitCode || 0);
if (arg === "--version" || arg === "-v") {
  console.log(pkg.version);
  process.exit(0);
}
console.log(`${pkg.name} ${pkg.version}`);
console.log(`dsh plugin --profile headless add https://download.merkyorlynn.com/downloads/plugins/dsh-live-compact-${pkg.version}.tgz`);
console.log(`dsh plugin --profile web add https://download.merkyorlynn.com/downloads/plugins/dsh-live-compact-${pkg.version}.tgz`);
