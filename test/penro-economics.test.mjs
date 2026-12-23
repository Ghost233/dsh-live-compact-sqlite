import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { economics, observeBatch, observeUsage } from "../penro-economics.js";
import { shadowDirectory } from "../shadow.js";
import { setup } from "./helpers/hybrid.mjs";

const prices = "--prices=2,0.5,2.5,6";
const cli = (...args) => execFileSync(process.execPath, ["bin/dsh-live-compact.js", "economics", ...args], { encoding: "utf8" });
const notes = [{ kind: "cut", saved: 200, afterPrefix: 700 }, { kind: "cut", saved: 100, afterPrefix: 200 }];
function response(usage, model = "private-model") {
  const source = { kind: "model", provider: "private-provider", model };
  return { type: "assistant/message", data: { usage, message: { source, content: [{ type: "text", text: "PRIVATE" }] } } };
}
const before = response({ inputTokens: 120, cacheReadTokens: 880, outputTokens: 10 });
const after = response({ inputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 200, outputTokens: 20 });

async function fixture(t) {
  const setting = process.env.SPINE_OBSERVE_CUTS;
  t.after(() => {
    if (setting === undefined) delete process.env.SPINE_OBSERVE_CUTS;
    else process.env.SPINE_OBSERVE_CUTS = setting;
  });
  process.env.SPINE_OBSERVE_CUTS = "1";
  const x = await setup(t);
  x.begin();
  const dir = shadowDirectory();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { x, dir, file: join(dir, "spine-cut-usage.jsonl") };
}

test("paired usage: one response per drain and no prompt, model or session identifiers", async (t) => {
  const { x, file, dir } = await fixture(t);
  const state = {};
  const emit = (event) => observeUsage(state, x.session, event);
  const cut = () => observeBatch(state, x.session, notes, "turn-end");
  delete process.env.SPINE_OBSERVE_CUTS;
  emit(before); cut(); emit(after);
  assert.equal(fs.existsSync(file), false);
  process.env.SPINE_OBSERVE_CUTS = "1";
  emit(before); cut(); emit(after); emit(before);
  const raw = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /private/i);
  assert.ok(!raw.includes(x.session.id));
  assert.equal(raw.trim().split("\n").length, 1);
  const g = JSON.parse(cli(prices, "--calls=8", "--json"))["turn-end"];
  assert.deepEqual([g.batches, g.cuts, g.paired, g.saved, g.rewrite], [1, 2, 1, 300, 600]);
  assert.equal(g.before.cacheHitRate, 0.88);
  assert.equal(g.after.cacheHitRate, 0.6);
  assert.equal(g.before.estimatedUSD, 0.00074);
  assert.equal(g.after.estimatedUSD, 0.00132);
  assert.equal(g.projection.projectedNetUSD, 0);
  assert.equal(g.projection.breakEvenBatches, 1);
  assert.equal(g.projection.breakEvenCalls, 8);
  assert.equal(economics(dir, ["--prices=2,0,2,4"])["turn-end"].projection.breakEvenCalls, null);
  assert.match(cli(prices, "--calls=7"), /0\/1 break even/);
  assert.equal(economics(dir, [])["turn-end"].projection, undefined);
  assert.throws(() => economics(dir, ["--prices=1,,2,3"]));
  assert.throws(() => economics(dir, [prices, "--calls=-1"]));
});

test("missing counters, model changes, retries and overlapping batches never borrow a later response", async (t) => {
  const { x, dir, file } = await fixture(t);
  const state = {}, session = { surface: { contentGeneration: 1 } };
  const emit = (event) => observeUsage(state, session, event);
  const cut = () => observeBatch(state, session, notes, "mid-turn");
  for (const invalid of [response({ inputTokens: 200, outputTokens: 10 }), response({ ...after.data.usage, totalTokens: 999 }),
    response(after.data.usage, "switched"), { type: "assistant/attempt" }, { ...after, data: { ...after.data, interrupted: true } }]) {
    emit(before); cut(); emit(invalid); emit(after);
  }
  emit(before); cut(); session.surface.contentGeneration++; emit(after);
  emit(before); cut(); cut(); emit(after);
  emit(before); cut(); observeUsage({}, x.session, before); emit(response({ inputTokens: 50, outputTokens: 5, totalTokens: 55 }));
  fs.appendFileSync(file, "bad\n{}\n{\"v\":1");
  const report = economics(dir, []);
  assert.equal(report.skippedRows, 2);
  assert.equal(report["mid-turn"].batches, 9);
  assert.equal(report["mid-turn"].paired, 1);
  assert.equal(report["mid-turn"].after.cacheHitRate, 0);
  assert.equal(report["turn-end"].before.cacheHitRate, null);
});

test("real turn-end maintenance pairs with only the next session event", async (t) => {
  const { x, dir } = await fixture(t);
  const { createAssistantMessage } = await import("@deepseek-ai/dsh-llm");
  const reply = (usage) => {
    const step = x.nextStep();
    x.append("step/start", step);
    const message = createAssistantMessage({ source: x.agent.options, content: [{ type: "text", text: "OK" }] });
    const event = x.append("assistant/message", { ...step, stream: [], message, usage }, { surfaceOp: "append" });
    x.ctx.emit("session/event", x.session, event);
    x.append("step/end", step);
  };
  for (let n = 0; n < 14; n++) x.round("local" + n);
  reply(before.data.usage);
  x.end();
  x.capture();
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.ok(x.session.snapshotEvents().some((e) => e.data.source?.kind === "spine-checkpoint"));
  x.begin("continue");
  reply(after.data.usage);
  x.end();
  x.begin("one more");
  reply(before.data.usage);
  x.end();
  const row = economics(dir, [])["turn-end"];
  assert.equal(row.paired, 1);
  assert.equal(row.after.write, 200);
  assert.ok(row.saved > 0);
});
