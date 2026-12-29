import { Context, Service } from "@deepseek-ai/cordis";
import * as sessions from "@deepseek-ai/dsh-session";
import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
  markAgentLoopRequest,
} from "@deepseek-ai/dsh-llm";
import { TokenMeter } from "@deepseek-ai/dsh-token-meter";
import { ToolRuntime } from "@deepseek-ai/dsh-tools";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import Engine from "../../index.js";
import { validateV4 } from "../../repair-v4.js";

export async function setup(t, config = {}, restored, shadow, toolConfig, pluginPackages) {
  const root = fs.mkdtempSync(join(tmpdir(), "hybrid-"));
  const ctx = new Context();
  let closeSqlite;
  t.after(async () => {
    await ctx.fiber.dispose();
    closeSqlite?.();
    fs.rmSync(root, { force: true, recursive: true });
  });
  process.env.SPINE_SHADOW_DIR = shadow ?? join(root, "shadow");
  if (!shadow && process.env.SPINE_TEST_SQLITE_ACTIVE === "1" && process.env.SPINE_SQLITE !== "0") {
    const store = await import("../../sqlite-store.js");
    const arc = await import("../../sqlite-archive.js");
    const dst = process.env.SPINE_SHADOW_DIR;
    store.markSqliteStoreReady(dst);
    arc.activateArchives(dst);
    arc.finishArchiveMigration(dst);
    closeSqlite = store.closeAllSqliteStores;
  }
  ctx.logger = { info() {}, debug() {}, warn: console.warn, error: console.error };
  const id = restored?.header.id ?? "s" + randomUUID();
  let session;
  if (sessions.Session) {
    new sessions.SessionStore(ctx);
    const { SessionProjectionRegistry } = await import("@deepseek-ai/dsh-session-projection");
    new SessionProjectionRegistry(ctx);
    session = sessions.Session.create(id, undefined, undefined, undefined, ctx.sessions.messageProjections);
  } else {
    const { Session, SessionStore } = await import("@deepseek-ai/dsh-session-store");
    const { SessionDataService, ArraySessionData } = await import("@deepseek-ai/dsh-session-data");
    const { SessionProjectionRegistry } = await import("@deepseek-ai/dsh-session-projection");
    const data = new SessionDataService(ctx);
    new SessionStore(ctx);
    new SessionProjectionRegistry(ctx);
    session = Session.fromData(
      new ArraySessionData(restored ?? { header: sessions.buildSessionHeader(id), events: [], inheritedEventCount: 0 }, data),
      { mode: restored ? "restore" : "create", projections: ctx.sessions.messageProjections },
    );
  }
  ctx.sessions.flush = async () => {};
  const meter = new TokenMeter(ctx);
  await meter[Service.init]?.();
  let describeTools;
  ctx.provide("systemPrompt", {
    tools(describe) { describeTools = describe; },
    section() {},
    getSectionOrder() {
      return 1;
    },
  });
  const tools = new ToolRuntime(ctx, toolConfig);
  let registered;
  const register = tools.register.bind(tools);
  tools.register = (tool) => {
    const remove = register(tool);
    registered = tool;
    return () => {
      registered = null;
      remove();
    };
  };
  const llm = {
    imageRequestPricing() {
      return undefined;
    },
    async resolveModelInfo() {
      return { context: { contextWindow: 200000 } };
    },
    stream(o) {
      return this.streamWithRegistration(o);
    },
    streamWithRegistration(o) {
      return ctx.waterfall("llm/stream", o, () => o);
    },
  };
  ctx.provide("llm", llm);
  if (pluginPackages) ctx.provide("pluginPackages", pluginPackages);
  ctx.provide("toolResultPruner", { pruneSession() {} });
  await new Promise((resolve) => setImmediate(resolve));
  const scope = ctx.isolate("compaction");
  const engine = new Engine(scope, { auto: false, retainTokens: 100, ...config });
  await engine.answeredRoute;
  engine.engineFor = () => ({ engine: "cloud", source: "fixture" });
  const options = { provider: "fixture", model: "gpt-5.4" };
  const agent = { session, ctx: scope, options, runMaintenance: (fn) => fn(new AbortController().signal) };
  engine.stateFor(agent);
  const signal = new AbortController().signal;
  const append = (type, data, opts = {}) => session.append(type, data, opts);
  const visible = (type, data) => append(type, data, { surfaceOp: "append" });
  let turn = restored?.events.filter((e) => e.type === "turn/start").length ?? 0,
    step = 0;
  function begin(text = "Analyze the service") {
    step = 0;
    append("turn/start", { turn: ++turn });
    const messages = Array.isArray(text) ? text
      : [createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } })];
    for (const message of messages) visible("user/message", message);
    append("request/header", { header: { config: options }, reason: "initial" });
  }
  function end() {
    append("turn/end", { turn, reason: { kind: "completed" } });
  }
  const nextStep = () => ({ turn, step: ++step });
  function round(callId, text = "INFO healthy response\n".repeat(800), name = "shell", args = { command: "pwd" }) {
    const pair = nextStep();
    const call = { name, arguments: JSON.stringify(args) };
    append("step/start", pair);
    visible("assistant/message", {
      ...pair,
      stream: [],
      message: createAssistantMessage({
        source: options,
        content: [{ type: "tool-call", id: callId, ...call }],
      }),
    });
    append("tool/call", { ...pair, callId, ...call });
    const e = visible("tool/result", {
      ...pair,
      message: createToolResultMessage({ callId, content: [{ type: "text", text }], isError: false }),
    });
    append("step/end", pair);
    return e;
  }
  function capture() {
    for (const e of session.snapshotEvents()) {
      engine.noteEvent(session, e);
      if (e.type === "tool/result") engine.captureOne(session, e);
    }
    engine.captureSession(session);
  }
  const context = async (args, extra = {}) =>
    JSON.parse(await registered.execute(args, { agent, callId: "ctx", signal, ...extra }));
  const notice = (extra = {}) =>
    llm.stream(
      Object.freeze(markAgentLoopRequest({ ...options, sessionId: id, messages: Object.freeze([]), ...extra })),
    );
  return {
    ctx,
    engine,
    session,
    root,
    meter,
    agent,
    signal,
    begin,
    nextStep,
    end,
    round,
    capture,
    append,
    context,
    notice,
    modelTools: () => describeTools({ scope: agent }).schemas,
    tools,
    llm,
    tool: () => registered,
    controller: () => engine.stateFor(agent).penro,
  };
}

export function outerCall(x, { id = "compact-" + x.session.seq, name = "live_compact_context", siblings = [] } = {}) {
  const pair = x.nextStep();
  const tools = [{ id, name, arguments: "{}" }, ...siblings];
  x.append("step/start", pair);
  const event = x.append("assistant/message", {
    ...pair, stream: [], message: createAssistantMessage({
      source: x.agent.options, content: tools.map((call) => ({ type: "tool-call", ...call })),
    }),
  }, { surfaceOp: "append" });
  for (const { id: callId, ...call } of tools) x.append("tool/call", { ...pair, callId, ...call });
  return {
    event,
    exec: { callId: id, rootCallId: id },
    finish() {
      for (const { id: callId } of tools) x.append("tool/result", {
        ...pair, message: createToolResultMessage({ callId, content: [{ type: "text", text: "complete" }], isError: false }),
      }, { surfaceOp: "append" });
      x.append("step/end", pair);
    },
  };
}

export async function sessionLog(x) {
  const jsonl = await import("@deepseek-ai/dsh-session-persistence-jsonl");
  const JsonlSessionPersistence = jsonl.JsonlSessionPersistence ?? jsonl.default;
  const root = join(x.root, "logs");
  function backend() {
    const config = { root, compression: "zstd" };
    if (JsonlSessionPersistence) return new JsonlSessionPersistence(new Context(), config);
    // 0.2.2 exports an async plugin instead of the persistence constructor.
    const scope = x.ctx.isolate("sessionPersistence");
    const ready = jsonl.apply(scope, config);
    return {
      async create(...args) { await ready; return scope.sessionPersistence.create(...args); },
      async open(...args) { await ready; return scope.sessionPersistence.open(...args); },
    };
  }
  const file = join(root, "_no-cwd", x.session.id, "session.v4.jsonl.zstd");
  async function reopen(events = x.session.snapshotEvents()) {
    assert.equal((await validateV4(fs.readFileSync(file))).events.length, events.length);
    for (const access of ["read", "write"]) {
      const fresh = await backend().open(x.session.id, access);
      try {
        const read = await fresh.read();
        assert.equal(read.events.length, events.length);
        assert.deepEqual(
          read.events.map((e) => e.seq),
          events.map((e) => e.seq),
        );
      } finally {
        await fresh.close();
      }
    }
  }
  return { file, reopen, backend };
}

export async function persist(x, events = x.session.snapshotEvents(), batch = Infinity) {
  const { backend, file, reopen } = await sessionLog(x);
  const handle = await backend().create(x.session.header);
  try {
    for (let i = 0; i < events.length; i += batch) {
      await handle.append(events.slice(i, i + batch));
      await handle.flush();
    }
  } finally {
    await handle.close();
  }
  return { file, backend, reopen: () => reopen(events) };
}
