// node test/ci-evidence.mjs <built DSH checkout> or --installed (matching
// DSH peers including agent-loop, agent-loop-testkit and native registry).
// Production Agent Loop, native tool registry, memory session and a scripted
// adapter. This deliberately uses no provider profile or network transport.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const checkout = process.argv[2];
if (!checkout) throw Error("Usage: node test/ci-evidence.mjs <built DSH checkout> | --installed | --native");
const direct = checkout === "--native";
const packages = direct || checkout === "--installed" ? null : resolve(checkout, "packages");
const host = createRequire(packages ? join(packages, "core/agent-loop/package.json") : import.meta.url);
const load = name => import(pathToFileURL(host.resolve("@deepseek-ai/" + name)));
const { Context } = await load("cordis");
const { LlmAdapter, createUserMessage } = await load("dsh-llm");
// Published DSH hosts may omit the workspace-only testkit. For a fresh
// session the production array store and loop expose all we need.
async function nativeHarness() {
  const { SessionDataService, ArraySessionData } = await load("dsh-session-data");
  const { AgentLoop } = await load("dsh-agent-loop");
  class MemorySessionDataService extends SessionDataService {
    async createData(header) {
      return new ArraySessionData({ header, inheritedEventCount: 0, events: [] }, this);
    }
  }
  async function mountAgentLoopTestHarness(ctx) {
    await ctx.plugin(AgentLoop, {});
    return ctx.agentLoop;
  }
  return { MemorySessionDataService, mountAgentLoopTestHarness };
}
const { MemorySessionDataService, mountAgentLoopTestHarness } = direct
  ? await nativeHarness() : await load("dsh-agent-loop-testkit");
const { TokenMeter } = packages ? await import(pathToFileURL(join(packages, "llm/token-meter/lib/index.js")))
  : await load("dsh-token-meter");
const record = '{"part":"base-anchor-479","y":-12.875,"id":9007199254740993,"units":"mm"}';
const rail = '{"part":"rail","y":0,"id":98,"units":"mm"},'.repeat(850);

class OfflineAdapter extends LlmAdapter {
  seen = [];
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 200000 }, defaultMaxTokens: 4096 };
  }
  async *stream({ messages }) {
    assert.ok(Object.isFrozen(messages));
    const text = messages.flatMap(m => m.content.map(b => b.text ?? ""));
    this.seen.push({ record: text.some(s => s.includes(record)), preview: text.some(s => s.includes("[shadow:ingress:geometry]")) });
    if (this.seen.length === 1) {
      yield { type: "block-start", index: 0, blockType: "tool-call" };
      yield { type: "tool-call-delta", index: 0, id: "geometry", name: "geometry", argumentsDelta: "{}" };
      yield { type: "block-end", index: 0, block: { type: "tool-call", id: "geometry", name: "geometry", arguments: "{}" } };
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "OK" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "OK" } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

for (const nested of [false, true]) test(`unnamed continuations retain ${nested ? "nested" : "plain"} numeric rows in the original tool result`, async t => {
  const root = mkdtempSync(join(tmpdir(), "lc-evidence-"));
  const ctx = new Context();
  const saved = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = join(root, "shadow");
  t.after(async () => {
    try { await ctx.fiber.dispose(); } finally {
      if (saved === undefined) delete process.env.SPINE_SHADOW_DIR;
      else process.env.SPINE_SHADOW_DIR = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
  const { default: Engine } = await import("../index.js");
  for (const service of [(await load("dsh-llm")).default, (await load("dsh-session-store")).default,
    MemorySessionDataService, (await load("dsh-session-projection")).default, (await load("dsh-system-prompt")).default,
    (await load("dsh-tools")).default, await load("dsh-tool-registry-native"), (await load("dsh-agent")).default,
    TokenMeter]) await ctx.plugin(service, {});
  const harness = await mountAgentLoopTestHarness(ctx);
  const adapter = new OfflineAdapter(), errors = [];
  ctx.on("agent/error", ({ error }) => errors.push(error));
  ctx.effect(() => ctx.llm.registerAdapter(["mock"], adapter));
  ctx.effect(() => ctx.tools.register({
    name: "geometry", description: "Test geometry", host: "independent", parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_, text) => [{ type: "text", text }] },
    execute: async () => {
      const rows = `[${rail}${record},${rail}{}]`;
      return nested ? `{"payload":{"parts":${rows}},"unit":"mm"}` : rows;
    },
  }));
  ctx.provide("toolResultPruner", { pruneSession() {} });
  const engine = new Engine(ctx, { auto: true });
  await engine.answeredRoute;
  const agent = await harness.create("evidence-loop", { provider: "mock", model: "offline" });
  for (const text of ["Inspect the geometry", "继续建塔", "Next step"]) {
    agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
    await agent.whenIdle();
  }
  assert.deepEqual(errors, []);
  assert.ok(adapter.seen[1].preview);
  assert.deepEqual(adapter.seen.map(r => r.record), [false, true, true, true]);
  const events = agent.session.snapshotEvents();
  assert.equal(events.filter(e => e.type === "tool/call").length, 1);
  assert.equal(events.filter(e => e.data?.source?.plugin === "dsh-live-compact").length, 0);
});
