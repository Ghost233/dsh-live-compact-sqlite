import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { Session } from "@deepseek-ai/dsh-session";
import { selectNewestChunk } from "../index.js";
import { buildCard, cutCrossesNewerCheckpoint, selectCutIndexes } from "../plan.js";
import { rawName } from "../raw.js";
import { readSettings } from "../settings.js";
import { DECISIONS_NAME, MAINTENANCE_NAME } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

const user = (tokens = 80) => ({ type: "user", tokens, checkpoint: false, balancedBefore: true, balancedAfter: true });
const card = (tokens = 200) => ({ type: "other", tokens, checkpoint: true, balancedBefore: true, balancedAfter: true });
const call = (tokens) => ({ type: "assistant", tokens, checkpoint: false, balancedBefore: true, balancedAfter: false });
const res = (tokens, balancedAfter = true) => ({ type: "tool", tokens, checkpoint: false, balancedBefore: false, balancedAfter });

function buildSession(id) {
  const session = Session.create(id);
  const prices = new Map();
  const add = (type, data, tokens) => {
    if (type === "assistant/message") data = { step: 0, stream: [], ...data };
    const event = session.append(type, data, { surfaceOp: "append" });
    prices.set(event.seq, tokens);
    return event.seq;
  };
  const addUser = (text, tokens = 80) => add("user/message", createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }), tokens);
  const addCalls = (calls, callTokens, turn = 1) => add("assistant/message", {
    turn,
    message: createAssistantMessage({
      content: calls.map(({ id: callId, name = "shell", args = { command: "echo ok" } }) => ({
        type: "tool-call",
        id: callId,
        name,
        arguments: JSON.stringify(args),
      })),
      source: { provider: "test", model: "no-network" },
    }),
  }, callTokens);
  const addResult = (callId, text, tokens, { turn = 1, isError = false } = {}) => add("tool/result", {
    turn,
    message: createToolResultMessage({ callId, content: [{ type: "text", text }], isError }),
  }, tokens);
  const measure = () => {
    const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: prices.get(seq) ?? 20, heuristicTokens: prices.get(seq) ?? 20 }));
    const totalTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
    return { nodes, totalTokens, totalHeuristicTokens: totalTokens };
  };
  return { session, add, addUser, addCalls, addResult, measure };
}

test("issue 91: cloud newest phase trims right past mid-pair chunkMax cut", () => {
  const items = [
    user(100),
    call(6500),
    res(5500),
    call(1000),
    res(25000),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 60000, chunkMax: 32000 });
  assert.deepEqual(cut, { start: 3, end: 4, tokens: 26000, gain: 26000 });
});

test("issue 91: local branch trims right past mid-pair chunkMax cut", () => {
  const items = [
    user(100),
    call(6500),
    res(5500),
    call(1000),
    res(25000),
  ];
  const cut = selectCutIndexes(items, { engine: "local", drain: true, totalTokens: 60000, chunkMax: 32000 });
  assert.deepEqual(cut, { start: 3, end: 4, tokens: 26000, gain: 26000 });
});

test("issue 91: cloud cross-user extended branch trims mid-pair boundary and leading older user", () => {
  const items = [
    user(100),
    call(6500),
    res(5500),
    user(100),
    call(1000),
    res(24000),
    user(100),
    call(100),
    res(200),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 60000, chunkMax: 32000 });
  assert.deepEqual(cut, { start: 4, end: 5, tokens: 25000, gain: 25000 });
});

test("issue 91: cloud phase falls back to pointer instead of bare null when untrimmed gain >= chunkMin", () => {
  const items = [
    user(100),
    call(500),
    res(35000, false),
    res(2500, true),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 });
  assert.deepEqual(cut, { start: 2, end: 2, pointerOnly: true, gain: 0 });
});

test("issue 91: steps left past an indivisible >chunkMax tool pair without crossing checkpoints", () => {
  const recoverable = [
    user(100),
    call(1000),
    res(11000),
    call(25000),
    res(10000),
  ];
  const cut = selectCutIndexes(recoverable, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 });
  assert.deepEqual(cut, { start: 1, end: 2, tokens: 12000, gain: 12000 });
  assert.equal(cutCrossesNewerCheckpoint(recoverable, cut.end), false);

  const fenced = [
    user(100),
    call(1000),
    res(11000),
    card(200),
    call(25000),
    res(10000),
  ];
  const diag = {};
  assert.equal(selectCutIndexes(fenced, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000, diagnostics: diag }), null);
  assert.equal(diag.subReason, "unbalanced-tool-pair");
});

test("issue 91: cloud retreats before lastUser when newest phase is only an indivisible >chunkMax pair", () => {
  const items = [
    user(100),
    call(800),
    res(9200),
    user(100),
    call(25000),
    res(10000),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 });
  assert.deepEqual(cut, { start: 1, end: 2, tokens: 10000, gain: 10000 });
});

test("issue 91: selectCutIndexes reports accurate diagnostic subReason values", () => {
  const cases = [
    { items: [], opts: {}, expected: "empty" },
    { items: [user(), call(100), res(5000)], opts: { engine: "cloud", drain: false, totalTokens: 20000 }, expected: "not-draining" },
    { items: [user(), call(100), res(5000), user()], opts: { engine: "local" }, expected: "before-last-user" },
    { items: [user(), { type: "other", tokens: 40000, checkpoint: false }], opts: { engine: "local" }, expected: "above-chunk-max" },
    { items: [user(), call(100), res(300)], opts: { engine: "cloud", drain: true, totalTokens: 60000 }, expected: "below-chunk-min" },
    { items: [user(), call(100), res(5000), card(), user(), call(100), res(200)], opts: { engine: "cloud", drain: true, totalTokens: 60000 }, expected: "newer-checkpoint" },
    { items: [user(), call(25000), res(10000)], opts: { engine: "cloud", drain: true, totalTokens: 60000 }, expected: "unbalanced-tool-pair" },
  ];
  for (const { items, opts, expected } of cases) {
    const diagnostics = {};
    assert.equal(selectCutIndexes(items, { ...opts, diagnostics }), null);
    assert.equal(diagnostics.subReason, expected);
  }
});

test("issue 91: selectNewestChunk cuts balanced suffix when 32K cap splits a real session tool pair", () => {
  const s = buildSession("issue-91-real-pair");
  s.add("system/message", { message: createSystemMessage("sys") }, 1000);
  s.addUser("请排查长会话小切停摆。");
  s.addCalls([{ id: "big-call", args: { command: "x".repeat(200) } }], 8000, 1);
  s.addResult("big-call", "INFO big-call done", 6000, { turn: 1 });
  const expectedStart = s.addCalls([{ id: "cut-call" }], 1000, 1);
  const expectedEnd = s.addResult("cut-call", "INFO cut-call line\n".repeat(40), 24000, { turn: 1 });
  for (let i = 0; i < 3; i += 1) {
    s.addCalls([{ id: `keep-${i}` }], 40, 1);
    s.addResult(`keep-${i}`, "INFO kept", 60, { turn: 1 });
  }
  const measurement = s.measure();
  const diagnostics = {};
  const chunk = selectNewestChunk(s.session, measurement, s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: new Map(),
    totalTokens: measurement.totalTokens,
    drain: true,
    diagnostics,
  });
  assert.ok(chunk, `expected balanced chunk, got null (${diagnostics.subReason})`);
  assert.equal(chunk.start, expectedStart);
  assert.equal(chunk.end, expectedEnd);
  assert.equal(toolPairingBalancedBefore(s.session, chunk.start), true);
  assert.equal(toolPairingBalancedAfter(s.session, chunk.end), true);
});

test("issue 91: parallel pointerOnly round expands end rightward to stay balanced and still rejects errors", () => {
  const makeParallel = (id, secondIsError) => {
    const s = buildSession(id);
    s.add("system/message", { message: createSystemMessage("sys") }, 1000);
    s.addUser("并行执行两个工具。");
    const callSeq = s.addCalls([{ id: "p1" }, { id: "p2" }], 100, 1);
    s.addResult("p1", "INFO huge payload", 40000, { turn: 1 });
    const secondSeq = s.addResult("p2", secondIsError ? "Error: sibling failed" : "INFO small ok", 400, { turn: 1, isError: secondIsError });
    for (let i = 0; i < 3; i += 1) {
      s.addCalls([{ id: `keep-${i}` }], 40, 1);
      s.addResult(`keep-${i}`, "INFO kept", 60, { turn: 1 });
    }
    return { s, callSeq, secondSeq };
  };

  const okCase = makeParallel("issue-91-parallel-ok", false);
  const okDiag = {};
  const okChunk = selectNewestChunk(okCase.s.session, okCase.s.measure(), okCase.s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: new Map(),
    totalTokens: okCase.s.measure().totalTokens,
    drain: true,
    diagnostics: okDiag,
  });
  assert.ok(okChunk, `expected balanced parallel pointer cut, got null (${okDiag.subReason})`);
  assert.equal(okChunk.start, okCase.callSeq);
  assert.equal(okChunk.end, okCase.secondSeq);
  assert.equal(toolPairingBalancedBefore(okCase.s.session, okChunk.start), true);
  assert.equal(toolPairingBalancedAfter(okCase.s.session, okChunk.end), true);

  const errCase = makeParallel("issue-91-parallel-err", true);
  const errDiag = {};
  const errChunk = selectNewestChunk(errCase.s.session, errCase.s.measure(), errCase.s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: new Map(),
    totalTokens: errCase.s.measure().totalTokens,
    drain: true,
    diagnostics: errDiag,
  });
  assert.equal(errChunk, null);
  assert.equal(errDiag.subReason, "pointer-tool-error");
});

test("issue 91: decision log includes subReason and maintenance status distinguishes cancel, stand-down, and error reason", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 60000, long: { tokens: 200, name: "shell", text: "INFO tiny" } }));
  const { engine, ctx } = h.engine({ minTokens: 20000 }, "cloud");
  const warnings = [];
  ctx.logger = { info() {}, debug() {}, warn: (msg) => warnings.push(String(msg)) };
  h.capture(engine, f);
  f.add("turn/end", { turn: 1, reason: { kind: "completed" } }, 0, {});

  const baseAgent = f.agent();
  await engine.finishTurn(baseAgent, f.session.snapshotEvents(), { skipCapture: true });
  const decisions = readFileSync(join(h.root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse);
  const skipRow = decisions.findLast((row) => row.phase === "cut-skip");
  assert.equal(skipRow.reason, "no-legal-span");
  assert.equal(skipRow.subReason, "below-chunk-min");
  assert.equal(warnings.some((msg) => msg.includes("no legal span (below-chunk-min)")), true);

  // Non-disposed host agentSignal abort must record "cancelled" instead of "failed".
  const cancelAgent = {
    session: f.session,
    runMaintenance: async (fn) => {
      const ac = new AbortController();
      ac.abort({ kind: "user-cancel" });
      await fn(ac.signal);
    },
  };
  await engine.finishTurn(cancelAgent, f.session.snapshotEvents(), { skipCapture: true });

  // Flush failure must record "failed" with the failure reason.
  const origFlush = ctx.sessions?.flush;
  ctx.sessions = { ...(ctx.sessions || {}), flush: async () => { throw new Error("synthetic-flush-error"); } };
  await engine.finishTurn(baseAgent, f.session.snapshotEvents(), { skipCapture: true });
  if (origFlush) ctx.sessions.flush = origFlush;
  else delete ctx.sessions.flush;

  // Late standDown inside runMaintenance must record "deferred" with reason "stand-down".
  let flipStandDown = false;
  engine.standDown = () => flipStandDown;
  const standDownAgent = {
    session: f.session,
    runMaintenance: async (fn) => {
      flipStandDown = true;
      await fn(new AbortController().signal);
    },
  };
  await engine.finishTurn(standDownAgent, f.session.snapshotEvents(), { skipCapture: true });

  const maintRows = readFileSync(join(h.root, MAINTENANCE_NAME), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter((row) => row.result !== "started");
  assert.equal(maintRows.at(-4).result, "completed");
  assert.equal(maintRows.at(-4).reason, undefined);
  assert.deepEqual({ result: maintRows.at(-3).result, reason: maintRows.at(-3).reason }, { result: "cancelled", reason: "agent-aborted" });
  assert.deepEqual({ result: maintRows.at(-2).result, reason: maintRows.at(-2).reason }, { result: "failed", reason: "synthetic-flush-error" });
  assert.deepEqual({ result: maintRows.at(-1).result, reason: maintRows.at(-1).reason }, { result: "deferred", reason: "stand-down" });
});

test("issue 91 review: crossUser fallback never ends on an older genuine user or untrustedNotice", () => {
  const u = (tokens = 100) => ({ type: "user", tokens, checkpoint: false, balancedBefore: true, balancedAfter: true, untrustedNotice: true, isGenuineUserBoundary: true });
  const opts = { engine: "cloud", drain: true, totalTokens: 60000, chunkMax: 32000 };

  const afterIndivisible = [u(), call(1000), res(11000), u(), call(25000), res(10000), u(), call(100), res(200)];
  assert.deepEqual(selectCutIndexes(afterIndivisible, opts), { start: 1, end: 2, tokens: 12000, gain: 12000 });

  const afterOversizedOther = [u(), call(1000), res(11000), u(), { type: "other", tokens: 40000, checkpoint: false }, u(), call(100), res(200)];
  assert.deepEqual(selectCutIndexes(afterOversizedOther, opts), { start: 1, end: 2, tokens: 12000, gain: 12000 });

  const afterUnbalancedEnd = [u(), call(1000), res(11000), u(), call(5000), u(), call(100), res(200)];
  assert.deepEqual(selectCutIndexes(afterUnbalancedEnd, opts), { start: 1, end: 2, tokens: 12000, gain: 12000 });
});

test("issue 91 review: boundary-aligned chunkMax blocker right before tiny suffix still recovers earlier cut", () => {
  const items = [user(100), call(1000), res(11000), call(5000), res(31800), call(100), res(200)];
  assert.deepEqual(
    selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 }),
    { start: 1, end: 2, tokens: 12000, gain: 12000 },
  );
  assert.deepEqual(
    selectCutIndexes(items, { engine: "local", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 }),
    { start: 1, end: 2, tokens: 12000, gain: 12000 },
  );

  // When the blocker itself exceeds pointerMax, prefer pointerOnly instead of skipping behind it.
  const pointerable = [user(100), call(1000), res(11000), call(100), res(40000), call(100), res(200)];
  assert.deepEqual(
    selectCutIndexes(pointerable, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 }),
    { start: 4, end: 4, pointerOnly: true, gain: 0 },
  );
});

test("issue 91 review: in-flight abort keeps canonical cancel reason and sanitizes error messages", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 60000, long: { tokens: 6000, name: "shell", text: "INFO steady\n".repeat(30) } }));
  const { engine, ctx } = h.engine({ minTokens: 20000 }, "cloud");
  ctx.logger = { info() {}, debug() {}, warn() {} };
  h.capture(engine, f);
  f.add("turn/end", { turn: 1, reason: { kind: "completed" } }, 0, {});

  // 1) In-flight agentSignal plain-object abort during commitSelectedSpan.
  const origCommit = engine.commitSelectedSpan.bind(engine);
  engine.commitSelectedSpan = async (_agent, _chunk, op) => {
    op.throwIfAborted();
  };
  const cancelAgent = {
    session: f.session,
    runMaintenance: async (fn) => {
      const ac = new AbortController();
      ac.abort({ kind: "user-cancel" });
      await fn(ac.signal);
    },
  };
  await engine.finishTurn(cancelAgent, f.session.snapshotEvents(), { skipCapture: true });

  // 2) standDown flipping mid-commit records deferred instead of failed.
  let flip = false;
  engine.standDown = () => flip;
  engine.commitSelectedSpan = async () => {
    flip = true;
    return false;
  };
  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });
  flip = false;
  engine.standDown = () => false;

  // 3) Sensitive URL credentials, query params, bearer tokens, and home path are redacted in reason.
  engine.commitSelectedSpan = async () => {
    throw new Error(`fetch https://alice:secret@example.com/v1?api_key=xyz failed Bearer tok123 at ${process.env.HOME}/private.txt`);
  };
  await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });
  engine.commitSelectedSpan = origCommit;

  // 4) runTurnStoppingMaintenance early abort writes reason "maintenance-aborted".
  const ac = new AbortController();
  let entered;
  const enteredP = new Promise((r) => { entered = r; });
  let release;
  const releaseP = new Promise((r) => { release = r; });
  engine.flushPendingCaptures = () => { entered(); return releaseP; };
  const stopping = engine.runTurnStoppingMaintenance(f.agent(), ac.signal, 2);
  await enteredP;
  ac.abort({ kind: "user-cancel" });
  release();
  await stopping;

  const rows = readFileSync(join(h.root, MAINTENANCE_NAME), "utf8")
    .trim().split("\n").map(JSON.parse).filter((r) => r.result !== "started");
  assert.deepEqual({ result: rows.at(-4).result, reason: rows.at(-4).reason }, { result: "cancelled", reason: "agent-aborted" });
  assert.deepEqual({ result: rows.at(-3).result, reason: rows.at(-3).reason }, { result: "deferred", reason: "stand-down" });
  assert.equal(rows.at(-2).result, "failed");
  assert.equal(rows.at(-2).reason.includes("secret"), false);
  assert.equal(rows.at(-2).reason.includes("xyz"), false);
  assert.equal(rows.at(-2).reason.includes("tok123"), false);
  assert.equal(rows.at(-2).reason.includes(process.env.HOME), false);
  assert.equal(rows.at(-2).reason.includes("~/private.txt"), true);
  assert.deepEqual({ result: rows.at(-1).result, reason: rows.at(-1).reason }, { result: "cancelled", reason: "maintenance-aborted" });
});

test("issue 91 review: unbalanced oversized items[end] after retreatBefore allows earlier balanced span", () => {
  const items = [
    user(100),
    call(1000),
    res(12000),
    call(100),
    res(40000, false),
    user(100),
    call(100),
    res(200),
  ];
  assert.deepEqual(
    selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 }),
    { start: 1, end: 2, tokens: 13000, gain: 13000 },
  );
});

const scientificNouns = [
  "这并非正选择信号。文中提到“显著正选择”，仍需核对。",
  "记录了阵发性多样选择，含义见附表。",
  "标题中提及「冬眠正选择位点」。",
  "当前无正选择。", "**当前无正选择**。",
  "笔记中的正选择结论还需核实。",
  "附录列出正选择表。",
  "误差与构件选择无关。",
  "原因不是构件选择错了。",
];

test("issue 91: descriptive terms can coexist with an actionable choice", () => {
  for (const text of scientificNouns) {
    assert.equal(buildCard("", "", [{ role: "assistant", text }]).ok, true, text);
    for (const action of ["我们选择乙。", "请决定是否继续。", "改用原配置。", "We decided to stop.", "现在继续，还是等确认？"]) {
      for (const line of [text + action, action + text]) {
        const card = buildCard("", "", [{ role: "assistant", text: line }]);
        assert.deepEqual(card.missing, [line]);
      }
    }
  }
});

test("issue 91: an action question on its own line stays protected until retained", () => {
  const prose = "本节讨论正选择信号。";
  for (const question of ["要继续，还是等我确认？", "保留还是撤回?", "现在继续还是暂停？"]) {
    for (const text of [question, prose + "\n" + question, question + "\r\n" + prose]) {
      const spans = [{ role: "assistant", text }];
      assert.deepEqual(buildCard("", "", spans).missing, [question]);
      assert.equal(buildCard("", question, spans).ok, true);
    }
  }
  for (const text of ["这还是在讨论正选择信号？", "这是记录还是注释？", "这还是旧的术语吗？"]) {
    assert.equal(buildCard("", "", [{ role: "assistant", text }]).ok, true);
  }
});

test("issue 91: a technical phrase alone cannot authorize an action", () => {
  for (const text of [
    "请出正选择表作为默认视图。", "我正选择结论。", "请正选择位点作为输入。", "改用构件选择器。",
    "我们正选择表格。", "我正选择信号。", "正在选择位点。", "你来决定是否复用。",
    "我们选择构件。", "请先选择结论再继续。", "没有正选择，是否改用另一条路径？",
    "本段只讨论正选择信号。现在继续，还是等确认？",
    "现在继续，还是等确认？本节介绍选择偏差的定义。",
    "这个数据不支持正选择。要保留还是撤回？",
    "请在下列两项中选择。", "你是要出正选择结论，还是先等确认？",
  ]) assert.equal(buildCard("", "", [{ role: "assistant", text }]).ok, false, text);
});

const selectionProse = [
  ...scientificNouns,
  "本段只讨论正选择信号。",
  "该指标与正选择相关。",
  "下文对比了正选择与多样选择。",
  "本节介绍选择偏差的定义。",
  "这个因素决定了数值范围。",
  "## 一、位点层：没有正选择，且有一个易误读之处",
  "因此，位点层的结论是：**本 23 物种啮齿目面板不支持 TNN 在位点层面的 ω>1 正选择。**",
  "合起来：**本数据集不支持把 TNN 的任何单位点作为冬眠适应的正选择候选。**",
];

test("issue 91: scientific selection nouns are not assistant decisions", () => {
  for (const text of [
    ...selectionProse, "这还是在讨论正选择信号？", "本节讨论多样选择与正选择。", "这项结果与多样选择相关。",
    "文中介绍了选择偏差的定义。", "未检测到正选择信号。", "该结果可能与多样选择有关。", "未检测到正选择或多样选择信号。",
    "基因在进化过程中经历了正选择。", "正选择和多样选择均无明显证据。", "位点层面不支持正选择。",
    "ω > 1 的正选择信号。", "本研究发现正选择信号。", "页面的选择列表中有三个元素。",
  ]) {
    const card = buildCard("", "", [{ role: "assistant", text }]);
    assert.deepEqual(card.missing, [], text);
    assert.equal(card.ok, true);
  }
});

test("issue 91: a noun never hides a genuine decision on the same line", () => {
  for (const text of [
    "本段只讨论正选择信号。我们选择 SQLite。", "本节介绍选择偏差的定义。改用另一套配置。",
    "下文对比了正选择与多样选择。我们决定使用旧版本。", "我们决定了数值范围。",
    "这个因素决定了数值范围。我们决定了采用新方案。", "这个因素决定了数值范围。我们决定保留。",
    "该指标与正选择相关。请先采用方案 B。", "我们正选择相关文件。", "请正选择相关配置。",
    "正在选择偏差较小的模型。", "请在评估后选择偏差最小的版本。", "本节介绍选择偏差的定义。We decided to keep SQLite.",
    "没有正选择。我们选择 SQLite。", "没有正选择，因此决定采用新配置。", "我们选择数据库，未检测到正选择。",
    "修正选择，保留旧配置。", "我正选择 SQLite。", "正在选择数据库。", "正选择方案并确认。",
    "没有正选择。我们选择菜单中的第三项。", "选择列表中的第二项。", "我们选择列表作为默认视图。",
    "正选择候选人。", "正选择基因作为输入。", "我 正选择候选方案。",
    "我们正选择候选人。", "本轮选择框架 Next.js。", "没有正选择。We decided to keep SQLite.",
  ]) {
    const card = buildCard("", "", [{ role: "assistant", text }]);
    assert.equal(card.ok, false, text);
    assert.deepEqual(card.missing, [text]);
  }
});

test("issue 91: a single eligible scientific span commits with raw backup, a real choice stays visible", async (t) => {
  const h = runtime(t);
  const { engine } = h.engine({}, "cloud");
  for (const decision of [false, true]) {
    const prose = selectionProse.join("\n") + (decision ? " 我们选择 SQLite。" : "");
    const text = "INFO fixture heartbeat ok\n".repeat(300);
    const f = h.use(fixture({ totalTokens: 26000, long: { name: "shell", tokens: 26000, prose, text } }));
    assert.equal(f.measure().totalTokens, 49000);
    f.session.append("turn/end", { turn: 1, reason: { kind: "completed" } }, {});
    h.capture(engine, f);
    await engine.finishTurn(f.agent(), f.session.snapshotEvents(), { skipCapture: true });
    assert.equal(readFileSync(join(h.root, f.session.id, rawName("long")), "utf8"), text);
    assert.equal(f.summaries().length, decision ? 0 : 1);
    const rows = readFileSync(join(h.root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse);
    const last = rows.findLast((row) => row.sid === f.session.id);
    if (decision) assert.equal(last.subReason, "card-rejected");
    else {
      assert.equal(last.result, "committed");
      const cut = JSON.parse(readFileSync(join(h.root, "spine-cuts.jsonl"), "utf8"));
      assert.equal(cut.trigger, "turn-end");
      assert.equal("stepEndSeq" in cut, false);
    }
    for (const seq of f.longRound) assert.equal(f.session.surface.nodes.includes(seq), decision);
    assert.ok(f.session.surface.nodes.includes(f.lastUser));
  }
});
