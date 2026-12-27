import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import Spine from "../index.js";
import { buildCard, messageText } from "../plan.js";
import { buildBoundedPreSlim, estimateThunderTokens } from "../thunder.js";

const message = (text, role = "user") => ({ role, content: [{ type: "text", text }] });
const result = { summary: [{ type: "text", text: "A usable checkpoint." }] };
const overflow = () => Object.assign(new Error("provider context window exceeded"), { code: "CONTEXT_WINDOW_EXCEEDED" });

function fixture(t, { window = 1_048_576, originalCost, original, realOfficial = false, saveError } = {}) {
  const root = mkdtempSync(join(tmpdir(), "spine-preslim-"));
  const env = new Map(["SPINE_SHADOW_DIR", "SPINE_THUNDER", "SPINE_RESTORE_FUSED"].map((key) => [key, process.env[key]]));
  process.env.SPINE_SHADOW_DIR = root;
  delete process.env.SPINE_THUNDER;
  delete process.env.SPINE_RESTORE_FUSED;
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const state = { key: "preslim-session", pendingOfficialBackupPaths: new Set() };
  const calls = [], metadata = [], streams = [], backups = [];
  const current = { provider: "conversation-provider", model: "conversation-model" };
  const session = { id: state.key, requestHeader: () => ({ config: current }), toolHistory: () => [] };
  const agent = { session, options: current, model: { current: () => current } };
  const engine = Object.create(Spine.prototype);
  const meter = (input) => input === original && originalCost !== undefined
    ? originalCost : estimateThunderTokens(messageText(input)) + 8;
  const ctx = {
    logger: { warn() {} },
    tokenMeter: { estimateMessage: meter },
    llm: {
      async resolveModelInfo(provider, model) {
        metadata.push({ provider, model });
        return { context: { contextWindow: window } };
      },
      async *stream(options) {
        streams.push(options);
        yield { type: "text-delta", index: 0, text: "A usable checkpoint." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
  };
  Object.defineProperties(engine, {
    ctx: { value: ctx },
    config: { value: {
      modelPolicies: [], maxTokens: 4_096, minSummaryTokens: 256,
      summarizationProvider: "summary-provider", summarizationModel: "summary-model",
      summaryToolResultLimits: { thresholdChars: 24_000, headChars: 16_000, tailChars: 8_000 },
    } },
  });
  Object.assign(engine, {
    liveConfig: {},
    answeredRoute: Promise.resolve({ stateOf: () => undefined }),
    pressureContexts: new WeakMap(),
    officialPressureRequests: new WeakSet(),
    officialSummaryFailures: new WeakMap(),
    stateFor: () => state,
    hostService: () => undefined,
    shadowProtection: () => ({ protectPaths: [...state.pendingOfficialBackupPaths], rotationIO: {} }),
    async saveFusedRestoreAsync(messages, key, required, file) {
      if (saveError) throw saveError;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(messages));
      backups.push({ file, messages });
      return true;
    },
    async summarizeOfficial(input, owner, signal) {
      assert.ok(backups.length && existsSync(backups[0].file), "raw backup must exist before any upstream call");
      calls.push(input);
      return result;
    },
  });
  if (realOfficial) delete engine.summarizeOfficial;
  const decisions = () => {
    const path = join(root, "spine-decisions.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  };
  return { root, state, agent, engine, ctx, calls, metadata, streams, backups, decisions };
}

test("pre-slim bounds a 6.2M-character transcript and more than 500k tokens of facts together", () => {
  const lines = Array.from({ length: 26_000 }, (_, i) => i % 2
    ? "Ordinary progress text and observations ".padEnd(239, "x")
    : `/artifacts/${String(i).padStart(5, "0")}/${"segment-".repeat(26)}${i === 25_998 ? "NEWEST_PATH" : "checkpoint"}.json`);
  const source = "SOURCE_HEAD_ANCHOR\nMust preserve FIRST_CONSTRAINT.\n" + lines.join("\n") + "\nSOURCE_TAIL_ANCHOR";
  const trunk = buildCard(source, "", [{ role: "user", text: source }]);
  const facts = [...trunk.hardFacts, ...trunk.missingFacts];
  assert.ok(source.length > 6_200_000);
  assert.ok(estimateThunderTokens(source) > 1_500_000);
  assert.ok(trunk.hardFacts.reduce((sum, fact) => sum + estimateThunderTokens(`- [${fact.role}] ${fact.line}\n`), 0) > 500_000);
  assert.ok(trunk.uncovered.length > 3_000_000);
  const slim = buildBoundedPreSlim({ taskLine: "Continue the release.", facts, uncovered: trunk.uncovered, sourceText: source });
  assert.ok(estimateThunderTokens(slim) <= 120_000);
  for (const anchor of ["SOURCE_HEAD_ANCHOR", "SOURCE_TAIL_ANCHOR", "FIRST_CONSTRAINT", "NEWEST_PATH.json"]) assert.ok(slim.includes(anchor), anchor);
  assert.match(slim, /- \[user\]/);
  assert.ok(slim.length < source.length / 10);
});

test("pre-slim counts markup, Unicode, huge individual facts, and a stricter token meter", () => {
  const source = "HEAD_ANCHOR\n" + "\u3042\u30ab\ud55c\u6c49\ud83d\ude00".repeat(80_000) + "\nTAIL_ANCHOR";
  const facts = [
    { role: "tool", line: "old tool " + "z".repeat(300_000) },
    { role: "user", line: "Never drop REQUIRED_CONSTRAINT." },
    { role: "user", line: "newest path /artifacts/NEWEST.bin" },
  ];
  const estimateTokens = (text) => Math.ceil(estimateThunderTokens(text) * 1.7) + 12;
  for (const windowLimit of [128, 1_024, 32_768, 240_001, 1_048_576]) {
    const slim = buildBoundedPreSlim({ facts, uncovered: source, sourceText: source, windowLimit, estimateTokens });
    const cap = Math.min(120_000, Math.floor(windowLimit * 0.5));
    assert.ok(estimateTokens(slim) <= cap, `${windowLimit}: ${estimateTokens(slim)} > ${cap}`);
    assert.ok(estimateThunderTokens(slim) <= cap);
    assert.equal(slim.includes("\ufffd"), false);
    if (windowLimit >= 32_768) {
      for (const anchor of ["HEAD_ANCHOR", "TAIL_ANCHOR", "REQUIRED_CONSTRAINT", "NEWEST.bin"]) assert.ok(slim.includes(anchor), anchor);
    }
  }
  assert.equal(buildBoundedPreSlim({ windowLimit: 1 }), "");
  assert.throws(() => buildBoundedPreSlim({ windowLimit: 1, estimateTokens }), /message framing/);
});

test("pre-slim prioritizes protected user constraints among older path facts", () => {
  const facts = Array.from({ length: 5_000 }, (_, i) => ({ role: "user", line: `/artifacts/${i}/checkpoint.json` }));
  facts.splice(1_000, 0, { role: "user", line: "\u5fc5\u987b\u4fdd\u7559 PROTECTED_REQUIREMENT." });
  facts.push({ role: "user", line: "/artifacts/NEWEST_PATH.json" });
  const slim = buildBoundedPreSlim({ facts, sourceText: "Source anchors.", windowLimit: 8_192 });
  assert.ok(estimateThunderTokens(slim) <= 4_096);
  assert.ok(slim.includes("PROTECTED_REQUIREMENT"));
  assert.ok(slim.includes("NEWEST_PATH.json"));
});

test("official pre-slim leaves the exact 82 percent boundary unchanged", async (t) => {
  const original = message("Keep this request byte-for-byte at the threshold.");
  const h = fixture(t, { original, originalCost: 82_000, window: 100_000 });
  const input = { messages: [original], tools: [], inputTokens: 82_000 };
  const out = await h.engine.summarize(input, h.agent);
  assert.deepEqual(out.summary[0], result.summary[0]);
  assert.match(out.summary[1].text, /\[shadow:official:\d+-[a-f0-9]{8}\]/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0], input);
  assert.equal(h.decisions().filter((entry) => entry.result === "pre-slimmed").length, 0);
});

test("official pre-slim uses the summary window, preserves raw history first, and refreshes 0.4 inputTokens", async (t) => {
  const original = message("RAW_HEAD\n" + "ordinary progress ".repeat(25_000) + "\nRAW_TAIL");
  const h = fixture(t, { original, originalCost: 82_001, window: 100_000 });
  const tools = [{ name: "lookup", description: "A tool schema." }];
  const input = { messages: [original], tools, inputTokens: 2_000_000, retained: "same" };
  await h.engine.summarize(input, h.agent);
  assert.deepEqual(h.metadata, [{ provider: "summary-provider", model: "summary-model" }]);
  assert.equal(h.calls.length, 1);
  assert.notEqual(h.calls[0], input);
  assert.equal(h.calls[0].messages.length, 1);
  assert.equal(h.calls[0].messages[0].role, "user");
  assert.equal(h.calls[0].tools, tools);
  assert.equal(h.calls[0].retained, "same");
  const slimTokens = h.engine.estimateOfficialSummaryInput(h.calls[0].messages);
  const toolTokens = h.engine.estimateOfficialSummaryInput([message(JSON.stringify(tools))]);
  assert.ok(slimTokens <= 50_000);
  assert.equal(h.calls[0].inputTokens, slimTokens + toolTokens);
  assert.ok(h.calls[0].inputTokens < 100_000, "old calibrated transcript price must not survive pre-slim");
  assert.equal(input.inputTokens, 2_000_000);
  assert.equal(input.messages[0], original);
  assert.deepEqual(JSON.parse(readFileSync(h.state.lastCardPath, "utf8")), input.messages);
  for (const anchor of ["RAW_HEAD", "RAW_TAIL"]) assert.ok(messageText(h.calls[0].messages[0]).includes(anchor));
  assert.equal(h.state.pendingOfficialBackupPaths.size, 0);
  const logged = h.decisions().filter((entry) => entry.result === "pre-slimmed");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].phase, "official-summary");
  assert.equal(logged[0].estimatedInputTokens, 82_001);
  assert.equal(logged[0].slimTokens, slimTokens);
});

test("official pre-slim falls back to the fast estimator and the 1M default window", async (t) => {
  const original = message("FALLBACK_HEAD\n" + "plain progress ".repeat(260_000) + "\nFALLBACK_TAIL", "assistant");
  const h = fixture(t);
  delete h.ctx.tokenMeter;
  h.ctx.llm.resolveModelInfo = async () => { throw new Error("metadata is unavailable"); };
  await h.engine.summarize({ messages: [original] }, h.agent);
  assert.equal(h.calls.length, 1);
  assert.ok(h.engine.estimateOfficialSummaryInput(h.calls[0].messages) <= 120_000);
  assert.ok(h.decisions()[0].estimatedInputTokens > Math.floor(1_048_576 * 0.82));
  assert.deepEqual(JSON.parse(readFileSync(h.state.lastCardPath, "utf8")), [original]);
});

test("one explicit upstream overflow retries a previously unslimmed official input", async (t) => {
  const original = message("OVERFLOW_HEAD\n" + "progress ".repeat(50_000) + "\nOVERFLOW_TAIL");
  const h = fixture(t, { original, originalCost: 100_000 });
  const input = { messages: [original], inputTokens: 100_000 };
  h.engine.summarizeOfficial = async (incoming) => {
    h.calls.push(incoming);
    assert.ok(existsSync(h.backups[0].file));
    if (h.calls.length === 1) throw overflow();
    return result;
  };
  const out = await h.engine.summarize(input, h.agent);
  assert.deepEqual(out.summary[0], result.summary[0]);
  assert.match(out.summary[1].text, /\[shadow:official:\d+-[a-f0-9]{8}\]/);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0], input);
  assert.notEqual(h.calls[1], input);
  assert.ok(h.calls[1].inputTokens <= 120_000);
  assert.equal(h.decisions().filter((entry) => entry.result === "pre-slimmed").length, 1);
  assert.equal(h.backups.length, 1);
});

test("a failed bounded retry propagates once without a third upstream attempt", async (t) => {
  const original = message("a normal transcript");
  const h = fixture(t, { original, originalCost: 100_000 });
  const first = overflow(), second = overflow();
  h.engine.summarizeOfficial = async (incoming) => {
    h.calls.push(incoming);
    throw h.calls.length === 1 ? first : second;
  };
  await assert.rejects(h.engine.summarize({ messages: [original] }, h.agent), (error) => error === second);
  assert.equal(h.calls.length, 2);
  assert.equal(h.state.lastCardPath, undefined);
  assert.equal(h.state.pendingOfficialBackupPaths.size, 0);
});

test("pre-slim does not retry other failures, small input, cancellation, or an already slimmed request", async (t) => {
  for (const scenario of ["ordinary-error", "small-overflow", "already-slimmed", "aborted"]) {
    await t.test(scenario, async (t) => {
      const original = message("a short source with a preserved instruction");
      const cost = scenario === "small-overflow" ? 64_000 : scenario === "already-slimmed" ? 900_000 : 100_000;
      const h = fixture(t, { original, originalCost: cost });
      const controller = new AbortController();
      const error = scenario === "ordinary-error" ? new Error("temporary provider outage") : overflow();
      h.engine.summarizeOfficial = async (incoming) => {
        h.calls.push(incoming);
        if (scenario === "aborted") controller.abort();
        throw error;
      };
      await assert.rejects(h.engine.summarize({ messages: [original] }, h.agent, controller.signal));
      assert.equal(h.calls.length, 1);
    });
  }
});

test("pre-slim recognizes only explicit size failures, including wrapped host errors", () => {
  const h = Object.create(Spine.prototype);
  for (const error of [
    overflow(),
    Object.assign(new Error("provider size refusal"), { code: "context_window_exceeded" }),
    Object.assign(new Error("budget refusal"), { code: "COMPACTION_SUMMARY_TOO_LARGE" }),
    new Error("wrapper", { cause: new Error("maximum context length is 131072 tokens") }),
    new Error("spine: summary exceeds the selected model's context window; select a larger window"),
  ]) assert.equal(h.officialSummaryOverflow(error), true);
  for (const text of ["provider outage", "input parser failed", "too many tokens in parser output", "context lookup failed", "summary produced no text"]) {
    assert.equal(h.officialSummaryOverflow(new Error(text)), false);
  }
});

test("pre-slim refuses a lossy request when the full raw backup could not be saved", async (t) => {
  const original = message("Never lose the raw source.");
  const h = fixture(t, { original, originalCost: 900_000, saveError: new Error("disk full") });
  await assert.rejects(h.engine.summarize({ messages: [original] }, h.agent), /requires a full raw backup/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.state.pendingOfficialBackupPaths.size, 0);
});

test("installed host receives one bounded message plus its own compaction instruction", async (t) => {
  const original = message("INTEGRATION_HEAD\n" + "ordinary observation ".repeat(30_000) + "\nINTEGRATION_TAIL");
  const h = fixture(t, { original, originalCost: 900_000, realOfficial: true });
  const input = { messages: [original], tools: [], inputTokens: 900_000 };
  const answer = await h.engine.summarize(input, h.agent);
  assert.match(answer.summary[0].text, /usable checkpoint/);
  assert.equal(h.streams.length, 1);
  const call = h.streams[0];
  assert.equal(call.provider, "summary-provider");
  assert.equal(call.model, "summary-model");
  assert.equal(call.messages.length, 2);
  assert.equal(call.messages[0].role, "user");
  assert.ok(h.engine.estimateOfficialSummaryInput([call.messages[0]]) <= 120_000);
  assert.match(messageText(call.messages[1]), /checkpoint|compaction/i);
  assert.deepEqual(JSON.parse(readFileSync(h.state.lastCardPath, "utf8")), [original]);
});

test("real engine shadow writer preserves the full multi-million-token source before pre-slim", async (t) => {
  const h = fixture(t);
  const { engine } = h;
  engine.standDown = () => false;
  delete engine.saveFusedRestoreAsync;
  engine.summarizeOfficial = async (incoming) => {
    const [file] = h.state.pendingOfficialBackupPaths;
    assert.ok(file && existsSync(file), "real raw backup must precede the upstream request");
    h.calls.push(incoming);
    return result;
  };
  const raw = "REAL_RAW_HEAD\n" + "ordinary observation ".repeat(430_000) + "\nREAL_RAW_TAIL";
  const original = message(raw, "assistant");
  const before = estimateThunderTokens(raw);
  assert.ok(before > 2_000_000);
  const input = { messages: [original], inputTokens: before };
  await engine.summarize(input, h.agent);
  assert.equal(h.calls.length, 1);
  assert.ok(engine.estimateOfficialSummaryInput(h.calls[0].messages) <= 120_000);
  const backup = readFileSync(h.state.lastCardPath, "utf8");
  assert.ok(backup.includes(raw));
  assert.ok(backup.length > 8_000_000);
  assert.equal(input.messages[0], original);
  assert.equal(input.inputTokens, before);
});

test("Thunder opt-in keeps its existing attach behavior", async (t) => {
  const original = message("An unchanged cached request.");
  const h = fixture(t, { original, originalCost: 2_000_000 });
  process.env.SPINE_THUNDER = "1";
  h.state.lastPrefix = messageText(original);
  h.state.lastPrefixTokens = 10;
  const input = { messages: [original] };
  await h.engine.summarize(input, h.agent);
  assert.equal(h.calls[0], input);
  assert.equal(h.metadata.length, 0);
  assert.equal(h.decisions().filter((entry) => entry.result === "pre-slimmed").length, 0);
});
