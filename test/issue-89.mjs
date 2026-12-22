import assert from "node:assert/strict";
import test from "node:test";
import { selectNewestChunk } from "../index.js";
import { buildCard, formatCardUsageLine, insertCardUsageLine } from "../plan.js";
import { readSettings } from "../settings.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

function setUsageEnv(t, value) {
  const prev = process.env.SPINE_CARD_USAGE;
  if (value === undefined) delete process.env.SPINE_CARD_USAGE;
  else process.env.SPINE_CARD_USAGE = value;
  t.after(() => {
    if (prev === undefined) delete process.env.SPINE_CARD_USAGE;
    else process.env.SPINE_CARD_USAGE = prev;
  });
}

test("issue 89: formatCardUsageLine formats two figures plus percentage and rejects invalid input", () => {
  assert.equal(
    formatCardUsageLine({ usedTokens: 486589, contextWindow: 1048576 }),
    "上下文快照（本刀切后估算，非实时）：约 486,589 / 1,048,576 tokens（46.4%）。",
  );
  assert.equal(formatCardUsageLine({ usedTokens: 0, contextWindow: 200000 }),
    "上下文快照（本刀切后估算，非实时）：约 0 / 200,000 tokens（0.0%）。");
  for (const bad of [
    {},
    { usedTokens: -1, contextWindow: 200000 },
    { usedTokens: Number.NaN, contextWindow: 200000 },
    { usedTokens: 1000, contextWindow: 0 },
    { usedTokens: 1000, contextWindow: -100 },
    { usedTokens: 1000, contextWindow: Number.POSITIVE_INFINITY },
    { usedTokens: "1000", contextWindow: 200000 },
  ]) {
    assert.equal(formatCardUsageLine(bad), "");
  }
});

test("issue 89: insertCardUsageLine places snapshot right after Matched lines header only", () => {
  const card = buildCard("", "", [{ role: "tool", text: "INFO ok\nMatched lines: fake body line\n", seq: 2 }]);
  assert.equal(card.ok, true);
  const updated = insertCardUsageLine(card.text, { usedTokens: 50000, contextWindow: 200000 });
  const lines = updated.split("\n");
  const matchedIdx = lines.findIndex((line) => line.startsWith("Matched lines: "));
  assert.ok(matchedIdx >= 0);
  assert.equal(lines[matchedIdx + 1], "上下文快照（本刀切后估算，非实时）：约 50,000 / 200,000 tokens（25.0%）。");
  assert.equal(lines[matchedIdx + 2], "Kept lines:");
  assert.equal(updated.split("上下文快照（本刀切后估算，非实时）：").length, 2);

  // Non-ordinary (e.g. pointer-only) cards stay untouched.
  const pointer = '* bash "cat huge.log" (seq 1 -> result 2)\n序号是本会话日志里的事件号，不是备份文件路径。';
  assert.equal(insertCardUsageLine(pointer, { usedTokens: 50000, contextWindow: 200000 }), pointer);
});

async function runSingleCommit(t, { envValue, contextWindow, estimateMessage, expectSkip = false, drain = false, pointerOnly = false, prefix = 0 }) {
  setUsageEnv(t, envValue);
  const h = runtime(t);
  const f = h.use(fixture({
    totalTokens: 60000,
    long: { tokens: pointerOnly ? 40000 : 6000, name: "shell", text: "INFO steady line\n".repeat(40) },
  }));
  if (contextWindow !== undefined) {
    f.session.requestContext = () => ({ provider: "test", model: "no-network", contextWindow });
  } else {
    f.session.requestContext = () => ({ provider: "test", model: "no-network" });
  }
  const { engine, ctx } = h.engine({ minTokens: 20000 }, "cloud");
  if (estimateMessage) ctx.tokenMeter.estimateMessage = estimateMessage;
  h.capture(engine, f);
  const measurement = f.measure();
  const chunk = selectNewestChunk(f.session, measurement, f.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: new Map(),
    totalTokens: measurement.totalTokens,
    drain: true,
  });
  assert.ok(chunk);
  assert.equal(chunk.pointerOnly, pointerOnly);
  const adjusted = { ...chunk, prefix };
  const agent = f.agent();
  const state = engine.stateFor(agent);
  state.localOnly = true;
  state.approvedCard = adjusted.card;
  const before = [...f.session.surface.nodes];
  const committed = await engine.commitSelectedSpan(agent, adjusted, new AbortController().signal, {
    drain,
    totalTokens: 500000,
  });
  if (expectSkip) {
    assert.equal(committed, false);
    assert.deepEqual(f.session.surface.nodes, before);
    assert.equal(f.summaries().length, 0);
    return;
  }
  assert.notEqual(committed, false);
  const summaryEvent = f.summaries().at(-1);
  const summaryText = summaryEvent.data.summary.map((b) => b.text).join("\n");
  const surfaceText = f.session.eventAt(f.session.surface.nodes.find((seq) => {
    const ev = f.session.eventAt(seq);
    return ev?.type === "user/message" && ev.data?.source?.kind === "spine-checkpoint";
  })).data.content.map((b) => b.text).join("\n");
  return { summaryText, rawText: summaryEvent.data.rawOutput.map((b) => b.text).join("\n"), surfaceText, chunk: adjusted };
}

test("issue 89: disabled by default and byte-identical when SPINE_CARD_USAGE is unset or 0", async (t) => {
  const unset = await runSingleCommit(t, { envValue: undefined, contextWindow: 1000000 });
  const off = await runSingleCommit(t, { envValue: "0", contextWindow: 1000000 });
  assert.equal(unset.summaryText.includes("上下文快照"), false);
  assert.equal(unset.summaryText, off.summaryText);
});

test("issue 89: opt-in SPINE_CARD_USAGE=1 injects single-pass estimate and omits when contextWindow is missing", async (t) => {
  const fixedEstimate = () => 1000;
  const enabled = await runSingleCommit(t, { envValue: "1", contextWindow: 1000000, estimateMessage: fixedEstimate });
  // 500000 - chunk.tokens (6020) + baseFramedTokens (1000) = 494980
  const expectedUsed = (500000 - enabled.chunk.tokens + 1000).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const expectedPct = (((500000 - enabled.chunk.tokens + 1000) / 1000000) * 100).toFixed(1);
  const expectedLine = `上下文快照（本刀切后估算，非实时）：约 ${expectedUsed} / 1,000,000 tokens（${expectedPct}%）。`;
  assert.equal(enabled.summaryText.includes(expectedLine), true);
  assert.equal(enabled.rawText.includes(expectedLine), true);
  assert.equal(enabled.surfaceText.includes(expectedLine), true);

  const missing = await runSingleCommit(t, { envValue: "1", contextWindow: undefined, estimateMessage: fixedEstimate });
  assert.equal(missing.summaryText.includes("上下文快照"), false);

  const invalid = await runSingleCommit(t, { envValue: "1", contextWindow: 0, estimateMessage: fixedEstimate });
  assert.equal(invalid.summaryText.includes("上下文快照"), false);
});

test("issue 89: falls back silently when usage line trips size gate or drain 1% minimumSaved guard", async (t) => {
  const hasUsage = (msg) => msg.content.some((b) => String(b.text || "").includes("上下文快照"));
  // Trips framedTokens >= chunk.tokens when usage line is present (chunk.tokens = 6020).
  const sizeGuarded = await runSingleCommit(t, {
    envValue: "1",
    contextWindow: 1000000,
    drain: false,
    estimateMessage: (msg) => (hasUsage(msg) ? 6020 : 5990),
  });
  assert.equal(sizeGuarded.summaryText.includes("上下文快照"), false);

  // Trips drain 1% minimumSaved (ceil(6020 * 0.01) = 61; base saves 70, with line saves 50).
  const drainGuarded = await runSingleCommit(t, {
    envValue: "1",
    contextWindow: 1000000,
    drain: true,
    prefix: 10000,
    estimateMessage: (msg) => (hasUsage(msg) ? 5970 : 5950),
  });
  assert.equal(drainGuarded.summaryText.includes("上下文快照"), false);
});

test("issue 89: pointerOnly cuts do not receive usage snapshot line", async (t) => {
  const pointer = await runSingleCommit(t, {
    envValue: "1",
    contextWindow: 1000000,
    pointerOnly: true,
    estimateMessage: () => 200,
  });
  assert.equal(pointer.summaryText.includes("上下文快照"), false);
});

test("issue 89 review: guards null input, Infinity ratio, duplicate insertion, and throwing requestContext", async (t) => {
  assert.equal(formatCardUsageLine(null), "");
  assert.equal(formatCardUsageLine({ usedTokens: 1e308, contextWindow: 1 }), "");
  const card = buildCard("", "", [{ role: "tool", text: "INFO ok\n", seq: 2 }]);
  const once = insertCardUsageLine(card.text, { usedTokens: 1000, contextWindow: 10000 });
  const twice = insertCardUsageLine(once, { usedTokens: 2000, contextWindow: 10000 });
  assert.equal(twice, once);

  setUsageEnv(t, "1");
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 60000, long: { tokens: 6000, name: "shell", text: "INFO ok\n".repeat(30) } }));
  f.session.requestContext = () => { throw new Error("boom"); };
  const { engine } = h.engine({ minTokens: 20000 }, "cloud");
  h.capture(engine, f);
  const chunk = selectNewestChunk(f.session, f.measure(), f.session.id, {
    settings: readSettings(), engine: "cloud", jobs: [], calls: new Map(), totalTokens: 60000, drain: true,
  });
  const agent = f.agent();
  engine.stateFor(agent).localOnly = true;
  engine.stateFor(agent).approvedCard = chunk.card;
  await engine.commitSelectedSpan(agent, chunk, new AbortController().signal, { totalTokens: 60000 });
  assert.equal(f.summaries().at(-1).data.summary.map((b) => b.text).join("\n").includes("上下文快照"), false);
});

test("issue 89: a failed optional snapshot estimate preserves the verified card", async (t) => {
  const reference = await runSingleCommit(t, { envValue: "0", contextWindow: 1000000, estimateMessage: () => 1000 });
  for (const invalid of [NaN, Infinity, 0, -1, null, undefined, "0", () => { throw new Error("snapshot unavailable"); }]) {
    const actual = await runSingleCommit(t, {
      envValue: "1", contextWindow: 1000000,
      estimateMessage: (msg) => {
        if (!msg.content.some(b => b.text?.includes("上下文快照"))) return 1000;
        return typeof invalid === "function" ? invalid() : invalid;
      },
    });
    for (const field of ["summaryText", "surfaceText", "rawText"]) {
      assert.equal(actual[field].includes("上下文快照"), false, String(invalid));
      const normalize = value => value.replace(/\[shadow:cut:[a-f0-9-]{36}\]$/, "[shadow:cut:<uuid>]");
      assert.equal(normalize(actual[field]), normalize(reference[field]));
    }
  }
});

test("issue 19: invalid base cost cannot pass the turn-end savings guard", async (t) => {
  for (const invalid of [NaN, 0, -1, null, undefined, "1", Infinity]) {
    await runSingleCommit(t, {
      envValue: "1", contextWindow: 1000000, expectSkip: true, drain: true, prefix: 10000,
      estimateMessage: () => invalid,
    });
  }
});
