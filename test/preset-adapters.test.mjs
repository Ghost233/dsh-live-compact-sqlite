import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import Loader, { EntryTree, Group } from "@deepseek-ai/cordis-plugin-loader";
import Include, { applyEntryPatches } from "@deepseek-ai/cordis-plugin-include";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import z from "@deepseek-ai/schemastery";
import { STOCK_ENGINE } from "../adapter.js";
import Entry from "../shell.js";
import Spine from "../index.js";
import { setup } from "./helpers/hybrid.mjs";
import { ENGINE_GENERATION, ENGINE_GENERATION_KEY, installPresetGate, rewritePresetConfig } from "../gate.js";
import { configSchema, configSnapshot, ENGINE_DEFAULTS, engineConfig } from "../settings.js";
import { loadSummaryProfile, peerEngineProfile, presetEngineAdapters, profileAcceptsTakeover } from "../summary-profile.js";

const OURS = "dsh-live-compact";
const Config = configSchema(z, BasicCompactionEngine.Config);
const require = createRequire(import.meta.url);
const [cordisMajor, cordisMinor] = require("@deepseek-ai/cordis/package.json").version.split(".").map(Number);
// The mounted-group scan uses the loader-entry and provider records introduced
// with Cordis 4.1. Earlier hosts still run all static config/schema assertions.
const modernGroups = cordisMajor > 4 || cordisMajor === 4 && cordisMinor >= 1;
const directory = mkdtempSync(join(tmpdir(), "spine-preset-adapters-"));
const peer = join(directory, "peer.cjs");
const peerURL = pathToFileURL(peer).href;
const missing = join(directory, "missing-instruction.cjs");
const failed = join(directory, "failed.cjs");
const throwing = join(directory, "throwing-mode.cjs");
const asynchronous = join(directory, "asynchronous #1.mjs");
writeFileSync(peer, `module.exports = {
  CLAUDE_CODE_COMPACTION_INSTRUCTION: "fixture nine-section summary",
  resolveCompactionMode(config) { return config.compactionMode ?? "claude"; },
};\n`);
writeFileSync(missing, "module.exports = {};\n");
writeFileSync(failed, 'throw new Error("fixture module inspection failed");\n');
writeFileSync(throwing, `module.exports = {
  CLAUDE_CODE_COMPACTION_INSTRUCTION: "fixture summary",
  resolveCompactionMode() { throw new Error("fixture mode inspection failed"); },
};\n`);
writeFileSync(asynchronous, `await Promise.resolve();
export const CLAUDE_CODE_COMPACTION_INSTRUCTION = "fixture summary";
export const resolveCompactionMode = () => "off";\n`);
after(() => rmSync(directory, { recursive: true, force: true }));

const adapters = [{ name: peer, summary: "claude-code" }];
const preset = (config = {}, name = STOCK_ENGINE) => ({
  id: "custom-preset", plugins: [{ id: "engine", name, config }],
});
const engine = (value) => value.plugins[0];

test("adapter declarations deduplicate normalized names and ignore reserved engines", () => {
  assert.deepEqual(presetEngineAdapters({ presetEngines: [
    { name: ` ${peer} `, summary: "claude-code" },
    { name: peer, summary: "native" },
    { name: "other", summary: "unknown" },
    { name: STOCK_ENGINE }, { name: OURS }, { name: "cordis:include" }, { name: "cordis:group" },
    { name: " " }, {}, null,
  ] }), [{ name: peer, summary: "claude-code" }, { name: "other", summary: "native" }]);
});

test("custom engines require opt-in, preserve preset precedence, and inherit root plugin settings", () => {
  const input = preset({ thresholdRatio: 0.9, retainRatio: 0.12, maxTokens: 16000 }, peer);
  const original = structuredClone(input);
  assert.equal(engine(rewritePresetConfig(input, true)).name, peer);
  const rewritten = engine(rewritePresetConfig(input, true, {
    presetEngines: adapters, thresholdRatio: 0.8, retainTokens: 8192, minTokens: 25000, localCut: false,
  }));
  assert.equal(rewritten.name, OURS);
  assert.equal(rewritten.config.summaryProfile, peer);
  assert.equal(rewritten.config.thresholdRatio, 0.9);
  assert.equal(rewritten.config.maxTokens, 16000);
  assert.equal(rewritten.config.retainRatio, 0.12);
  assert.equal(Object.hasOwn(rewritten.config, "retainTokens"), false);
  assert.equal(rewritten.config.minTokens, 25000);
  assert.equal(rewritten.config.localCut, false);
  assert.deepEqual(input, original);
  assert.equal(engine(rewritePresetConfig(input, false, { presetEngines: adapters })).name, peer);
  const disabled = preset({}, peer);
  disabled.plugins[0].disabled = true;
  assert.equal(engine(rewritePresetConfig(disabled, true, { presetEngines: adapters })), disabled.plugins[0]);
});

test("peer-only fields are read before adapting through real Entry, Basic and Spine configuration", (t) => {
  const ctx = new Context();
  ctx.logger = { info() {}, debug() {}, warn() {}, error() {} };
  ctx.provide("sessions", { flush() {}, prune() {} });
  ctx.provide("sessionProjections", { register: async () => {} });
  ctx.provide("tokenMeter", { estimateMessage: () => 200 });
  ctx.provide("llm", new Proxy({}, { get: () => () => assert.fail("model calls are forbidden") }));
  t.after(async () => { await ctx.fiber.dispose(); });
  for (const summary of ["native", "claude-code"]) {
    const root = Entry.Config({ auto: false, presetEngines: [{ name: peer, summary }] });
    const input = { id: "standard", plugins: [{ name: peer,
      config: { compactionMode: "claude", maxTokens: 16000, peerOnlyOption: true } }] };
    const original = structuredClone(input);
    const entry = rewritePresetConfig(input, true, root).plugins[0];
    assert.equal(entry.name, "dsh-live-compact");
    assert.equal(Object.hasOwn(entry.config, "compactionMode"), false);
    assert.equal(Object.hasOwn(entry.config, "peerOnlyOption"), false);
    assert.equal(entry.config.summaryProfile, summary === "claude-code" ? peer : undefined);
    const parsed = Entry.Config(entry.config);
    const basic = new BasicCompactionEngine(ctx.isolate("compaction"), engineConfig(parsed, {}, BasicCompactionEngine.Config));
    const spine = new Spine(ctx.isolate("compaction"), parsed);
    assert.equal(basic.config.maxTokens, 16000);
    assert.equal(spine.config.maxTokens, 16000);
    assert.deepEqual(input, original);
  }
  for (const name of [STOCK_ENGINE, "dsh-live-compact"]) {
    const entry = rewritePresetConfig({ id: "standard", plugins: [{ name, config: { auto: false, compactionMode: "claude" } }] }, true).plugins[0];
    const parsed = Entry.Config(entry.config);
    assert.equal(parsed.compactionMode, "claude");
    assert.throws(() => new BasicCompactionEngine(ctx.isolate("compaction"), engineConfig(parsed, {}, BasicCompactionEngine.Config)), /unknown key.*compactionMode/);
    assert.throws(() => new Spine(ctx.isolate("compaction"), parsed), /unknown key.*compactionMode/);
  }
});

test("peer basic, weave, off, and unavailable summary conventions yield without rewriting", () => {
  for (const compactionMode of ["basic", "weave", "off"]) {
    const input = preset({ compactionMode }, peer);
    const profile = peerEngineProfile(peer, input.plugins[0].config, adapters);
    assert.equal(profile.mode, compactionMode);
    assert.equal(profileAcceptsTakeover(profile), false);
    assert.equal(engine(rewritePresetConfig(input, true, { presetEngines: adapters })), input.plugins[0]);
  }
  assert.equal(profileAcceptsTakeover(peerEngineProfile(missing, {}, [{ name: missing, summary: "claude-code" }])), false);
  assert.equal(engine(rewritePresetConfig(preset({}, missing), true, {
    presetEngines: [{ name: missing, summary: "claude-code" }],
  })).name, missing);
});

test("both summary adapters fail closed on failed synchronous module or mode inspection", () => {
  for (const summary of ["native", "claude-code"]) {
    for (const name of [failed, throwing, asynchronous, join(directory, "absent.cjs")]) {
      const declared = [{ name, summary }];
      const profile = peerEngineProfile(name, {}, declared);
      assert.equal(profile.ready, false, `${summary}: ${name}`);
      assert.equal(profileAcceptsTakeover(profile), false, `${summary}: ${name}`);
      const input = preset({}, name);
      assert.equal(engine(rewritePresetConfig(input, true, { presetEngines: declared })), input.plugins[0]);
    }
  }
  // A clean module without a mode resolver remains a supported native adapter.
  const clean = [{ name: missing, summary: "native" }];
  assert.equal(profileAcceptsTakeover(peerEngineProfile(missing, {}, clean)), true);
  assert.equal(engine(rewritePresetConfig(preset({}, missing), true, { presetEngines: clean })).name, OURS);
});

test("async summary profiles load by absolute path and file URL with a literal # in the filename", async () => {
  for (const specifier of [asynchronous, pathToFileURL(asynchronous).href]) {
    const profile = await loadSummaryProfile(specifier);
    assert.equal(profile?.instruction, "fixture summary");
    assert.equal(profile.id, specifier);
  }
});

test("a CommonJS peer declared by file URL exposes its mode and summary without widening opt-in", async () => {
  assert.equal(peerEngineProfile(peerURL, {}, adapters), null);
  const declared = [{ name: peerURL, summary: "claude-code" }];
  const profile = peerEngineProfile(peerURL, { compactionMode: "off" }, declared);
  assert.equal(profile.ready, true);
  assert.equal(profile.mode, "off");
  assert.equal((await loadSummaryProfile(peerURL))?.instruction, "fixture nine-section summary");
  const distinct = peerURL + "?other";
  assert.equal(peerEngineProfile(distinct, {}, [{ name: distinct, summary: "native" }]).ready, false);
});

test("effective named and ID-only Include overrides revoke peers before any rename", () => {
  for (const compactionMode of ["off", "basic", "weave"]) {
    for (const named of [false, true]) {
      for (const inserted of [false, true]) {
        const entry = { id: "engine", name: peer, config: { compactionMode: "claude", maxTokens: 16000 } };
        const input = { id: "custom-preset", plugins: inserted ? [] : [entry], patches: [
          ...(inserted ? [{ insert: [entry] }] : []),
          { id: "engine", ...(named ? { name: peer } : {}), config: { compactionMode, maxTokens: 14000 } },
        ] };
        const original = structuredClone(input);
        const rewritten = rewritePresetConfig(input, true, { presetEngines: adapters });
        assert.deepEqual(rewritten, input);
        const result = applyEntryPatches(structuredClone(rewritten.plugins), structuredClone(rewritten.patches));
        const applied = (Array.isArray(result) ? result : result.data)[0];
        assert.equal(applied.name, peer);
        assert.equal(applied.config.compactionMode, compactionMode);
        assert.equal(applied.config.summaryProfile, undefined);
        assert.deepEqual(input, original);
      }
    }
  }
});

test("unset Schemastery arrays preserve explicit inherited arrays and both retention modes", () => {
  const policies = [{ provider: "test", model: "session", summarizationProvider: "test", summarizationModel: "summary" }];
  const routes = [{ provider: "test", model: "stateless" }];
  const root = Config({ modelPolicies: policies, statelessResponsesRoutes: routes, presetEngines: adapters,
    retainTokens: 8192, forceCurrentModel: true, minTokens: 25000 });
  const child = Config({ retainRatio: 0.12, maxTokens: 16000 });
  const absent = configSnapshot(child);
  for (const key of ["modelPolicies", "statelessResponsesRoutes", "presetEngines"]) assert.equal(Object.hasOwn(absent, key), false, key);
  const config = engine(rewritePresetConfig(preset(child), true, root)).config;
  assert.equal(config.modelPolicies.length, policies.length);
  for (const [index, policy] of policies.entries()) {
    for (const [key, value] of Object.entries(policy)) assert.deepEqual(config.modelPolicies[index][key], value, `modelPolicies[${index}].${key}`);
  }
  assert.deepEqual(config.statelessResponsesRoutes, routes);
  assert.deepEqual(config.presetEngines, adapters);
  assert.equal(config.forceCurrentModel, true);
  assert.equal(config.minTokens, 25000);
  assert.equal(config.maxTokens, 16000);
  assert.equal(config.retainRatio, 0.12);
  assert.equal(Object.hasOwn(config, "retainTokens"), false);
  const tokens = engine(rewritePresetConfig(preset({ retainTokens: 2048, modelPolicies: [] }), true, {
    retainRatio: 0.1, modelPolicies: policies,
  })).config;
  assert.equal(tokens.retainTokens, 2048);
  assert.equal(Object.hasOwn(tokens, "retainRatio"), false);
  assert.deepEqual(tokens.modelPolicies, []);
});

test("internal summary and headroom provenance survive the actual hidden volatile schema", () => {
  for (const [key, field] of Object.entries(Config.dict)) assert.equal(field.meta.volatile, true, key);
  for (const key of ["summaryProfile", "implicitHeadroomTokens"]) assert.equal(Config.dict[key].meta.hidden, true, key);
  const implicit = engine(rewritePresetConfig(preset({}, peer), true, { presetEngines: adapters })).config;
  const live = Config(implicit);
  assert.equal(configSnapshot(live).summaryProfile, peer);
  assert.equal(configSnapshot(live).implicitHeadroomTokens, true);
  assert.equal(live.headroomTokens.get(), 65536);
  for (const root of [{ headroomTokens: 65536 }, Config({ headroomTokens: 65536 })]) {
    const explicit = Config(engine(rewritePresetConfig(preset(), true, root)).config);
    assert.equal(configSnapshot(explicit).implicitHeadroomTokens, false);
  }
  const explicit = Config(engine(rewritePresetConfig(preset({ headroomTokens: 65536 }), true)).config);
  assert.equal(configSnapshot(explicit).implicitHeadroomTokens, false);
  assert.equal(Object.hasOwn(engineConfig(live, {}, BasicCompactionEngine.Config), "implicitHeadroomTokens"), false);
  assert.equal(Object.hasOwn(engineConfig(live, {}, BasicCompactionEngine.Config), "summaryProfile"), false);
});

test("environment headroom is explicit while blank and invalid values remain implicit", () => {
  const previous = process.env.SPINE_HEADROOM_TOKENS;
  try {
    for (const value of ["16384", "65536", "0"]) {
      process.env.SPINE_HEADROOM_TOKENS = value;
      const config = engine(rewritePresetConfig(preset(), true)).config;
      assert.equal(config.implicitHeadroomTokens, false);
      assert.equal(config.headroomTokens, Number(value));
    }
    for (const value of ["", " ", "invalid"]) {
      process.env.SPINE_HEADROOM_TOKENS = value;
      assert.equal(engine(rewritePresetConfig(preset(), true)).config.implicitHeadroomTokens, true);
    }
  } finally {
    if (previous === undefined) delete process.env.SPINE_HEADROOM_TOKENS;
    else process.env.SPINE_HEADROOM_TOKENS = previous;
  }
});

test("unseen include patch targets retain their guards and explicit payloads", () => {
  const input = { id: "custom-preset", plugins: [{ id: "include", name: "cordis:include", config: {
    path: "fixture.yml", patches: [
      { id: "stock", name: STOCK_ENGINE, config: { headroomTokens: 65536, maxTokens: 16000 } },
      { id: "ours", name: OURS, config: { retainRatio: 0.12 } },
      { id: "peer", name: peer, config: { maxTokens: 14000 } },
      { id: "unrelated", name: "another-engine", config: { maxTokens: 123 } },
      { insert: [{ id: "inserted", name: STOCK_ENGINE }] },
    ],
  } }] };
  const original = structuredClone(input);
  const rewritten = rewritePresetConfig(input, true, { presetEngines: adapters, headroomTokens: 8192, minTokens: 25000 });
  const patches = rewritten.plugins[0].config.patches;
  assert.deepEqual(patches[0], { id: "stock", name: STOCK_ENGINE, config: { headroomTokens: 65536, maxTokens: 16000 } });
  assert.deepEqual(patches[1], { id: "ours", name: OURS, config: { retainRatio: 0.12 } });
  assert.deepEqual(patches[2], { id: "peer", name: peer, config: { maxTokens: 14000 } });
  assert.deepEqual(patches[3], original.plugins[0].config.patches[3]);
  assert.deepEqual(patches[4], { insert: [{ id: "inserted", name: OURS }] });
  for (const patch of patches) {
    assert.equal(Object.hasOwn(patch.config ?? {}, "minTokens"), false);
    for (const key of Object.keys(ENGINE_DEFAULTS)) {
      if (Object.hasOwn(original.plugins[0].config.patches[patches.indexOf(patch)].config ?? {}, key)) continue;
      assert.equal(Object.hasOwn(patch.config ?? {}, key), false, key);
    }
  }
  assert.deepEqual(input, original);
});

test("visible takeover targets align named and ID-only patches without stamping defaults or root values", () => {
  const input = { id: "custom-preset", plugins: [
    { id: "stock", name: STOCK_ENGINE },
    { id: "peer", name: peer },
    { id: "yielded", name: peer, config: { compactionMode: "weave" } },
  ], patches: [
    { id: "stock", name: STOCK_ENGINE, config: { headroomTokens: 65536 } },
    { id: "stock", config: { headroomTokens: 0 } },
    { id: "peer", name: peer, config: { maxTokens: 16000 } },
    { id: "stock", name: "unrelated", config: { maxTokens: 100 } },
    { id: "yielded", name: peer, config: { maxTokens: 100 } },
  ] };
  const rewritten = rewritePresetConfig(input, true, { presetEngines: adapters, minTokens: 25000 });
  assert.deepEqual(rewritten.patches[0], { id: "stock", name: OURS,
    config: { headroomTokens: 65536, implicitHeadroomTokens: false } });
  assert.deepEqual(rewritten.patches[1], { id: "stock", config: { headroomTokens: 0, implicitHeadroomTokens: false } });
  assert.deepEqual(rewritten.patches[2], { id: "peer", name: OURS, config: { maxTokens: 16000, summaryProfile: peer } });
  assert.deepEqual(rewritten.patches[3], input.patches[3]);
  assert.deepEqual(rewritten.patches[4], input.patches[4]);
  for (const patch of rewritten.patches) assert.equal(Object.hasOwn(patch.config ?? {}, "minTokens"), false);
  assert.equal(configSnapshot(Config(rewritten.patches[0].config)).implicitHeadroomTokens, false);
  assert.deepEqual(rewritePresetConfig(input, false, { presetEngines: adapters }), input);
});

async function host(t) {
  const ctx = new Context();
  const warnings = [];
  const info = [];
  ctx.logger = { info: line => info.push(line), debug() {}, warn: (...args) => warnings.push(args.join(" ")),
    error: error => warnings.push(String(error)) };
  t.after(async () => { await ctx.fiber.dispose(); });
  await ctx.plugin(Loader).await();
  ctx.loader.builtins.group = { apply: Group, inject: ["loader"] };
  ctx.loader.builtins.include = Include;
  const tree = new EntryTree(ctx);
  t.after(async () => { await tree.root.stop(); });
  return { ctx, tree, warnings, info };
}

function replacement(mounted) {
  const callback = function Current(owner, config) {
    const value = { config, recordDecision() {}, [ENGINE_GENERATION_KEY]: ENGINE_GENERATION };
    mounted.push({ owner, value });
    owner.provide("compaction", value);
  };
  callback[ENGINE_GENERATION_KEY] = ENGINE_GENERATION;
  return callback;
}

function mockEngineImports(Current, Original) {
  return { async import(name) {
    // Newer Cordis loaders convert Windows drive paths before calling internal.import.
    if (Original && (name === peer || name === peerURL)) return { default: Original };
    assert.equal(name, OURS);
    return { default: Current };
  } };
}

test("real Include preserves a peer inserted before a later off patch",
  { skip: !modernGroups, timeout: 8000 }, async t => {
  const { ctx, tree, warnings } = await host(t);
  const file = join(directory, "include-insert-then-off.json");
  const rows = [{ id: "compaction", name: "cordis:group", group: true, isolate: { compaction: true }, config: [] }];
  writeFileSync(file, JSON.stringify(rows));
  const mounted = [];
  const originalConfigs = [];
  ctx.loader.internal = mockEngineImports(replacement(mounted), function Original(owner, config) {
    originalConfigs.push(config);
    owner.provide("compaction", { owner: "original" });
  });
  const root = { presetEngines: adapters, minTokens: 25000 };
  await ctx.plugin(owner => installPresetGate(owner, root)).await();
  const input = { id: "insert-off-fixture", plugins: [{ id: "include", name: "cordis:include", config: {
    path: pathToFileURL(file).href,
    patches: [
      { id: "compaction", insert: [{ id: "engine", name: peer, config: { compactionMode: "claude" } }] },
      { id: "engine", name: peer, config: { compactionMode: "off", maxTokens: 16000 } },
    ],
  } }] };
  const original = structuredClone(input);
  const rewritten = rewritePresetConfig(input, true, root);
  assert.deepEqual(rewritten, input);
  await tree.root.update(rewritten.plugins);
  await tree.await();
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(mounted.length, 0);
  assert.equal(originalConfigs.length, 1, warnings.join("\n"));
  assert.equal(originalConfigs[0].compactionMode, "off");
  assert.equal(originalConfigs[0].summaryProfile, undefined);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), rows);
  assert.deepEqual(input, original);
  assert.deepEqual(warnings, []);
});

for (const originalName of [STOCK_ENGINE, OURS, peer]) {
  for (const named of [true, false]) {
  test(`real cordis:include applies ${originalName === peer ? "opt-in" : originalName === OURS ? "ours" : "stock"} ${named ? "named" : "ID-only"} patches without name mismatch`,
    { skip: !modernGroups, timeout: 8000 }, async t => {
    const { ctx, tree, warnings } = await host(t);
    const file = join(directory, `included-${originalName === peer ? "peer" : originalName === OURS ? "ours" : "stock"}.json`);
    const rows = [{ id: "compaction", name: "cordis:group", group: true, isolate: { compaction: true },
      config: [{ id: "engine", name: originalName }] }];
    writeFileSync(file, JSON.stringify(rows));
    const mounted = [];
    ctx.loader.internal = mockEngineImports(replacement(mounted));
    const root = { presetEngines: adapters, minTokens: 25000 };
    await ctx.plugin(owner => installPresetGate(owner, root)).await();
    const input = { id: "included-fixture", plugins: [{ id: "include", name: "cordis:include", config: {
      path: pathToFileURL(file).href,
      patches: [{ id: "engine", ...(named ? { name: originalName } : {}), config: { thresholdRatio: 0.9, headroomTokens: 65536,
        maxTokens: 16000, retainRatio: 0.12 } }],
    } }] };
    const original = structuredClone(input);
    const rewritten = rewritePresetConfig(input, true, root);
    await tree.root.update(rewritten.plugins);
    await tree.await();
    assert.equal(mounted.length, 1, warnings.join("\n"));
    assert.equal(mounted[0].value.config.thresholdRatio, 0.9);
    assert.equal(mounted[0].value.config.maxTokens, 16000);
    assert.equal(mounted[0].value.config.headroomTokens, 65536);
    assert.equal(mounted[0].value.config.implicitHeadroomTokens, false);
    assert.equal(mounted[0].value.config.retainRatio, 0.12);
    assert.equal(mounted[0].value.config.retainTokens, undefined);
    assert.equal(mounted[0].value.config.minTokens, 25000);
    assert.equal(mounted[0].value.config.summaryProfile, originalName === peer ? peer : undefined);
    assert.equal(ctx.get("compaction"), undefined);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), rows);
    assert.deepEqual(input, original);
    assert.deepEqual(warnings, []);
  });
  }
}

test("a late gate accepts the custom entry's child-fiber provider and rebinds its isolated group",
  { skip: !modernGroups, timeout: 8000 }, async t => {
  const { ctx, tree, warnings, info } = await host(t);
  const mounted = [];
  function Wrapper(owner) {
    owner.plugin(function Child(child) { child.provide("compaction", { owner: "child" }); });
  }
  ctx.loader.internal = mockEngineImports(replacement(mounted), Wrapper);
  await tree.root.update([{ id: "compaction", name: "cordis:group", group: true,
    isolate: { compaction: true }, config: [{ id: "engine", name: peer }] }]);
  await tree.await();
  const group = tree.store.compaction.subgroup;
  const entry = group.tree.store.engine;
  const previous = entry.fiber;
  const key = group.ctx[Symbol.for("cordis.isolate")].compaction;
  const provider = group.ctx.reflect.store[key].ctx.fiber;
  assert.notEqual(provider, previous.ctx.fiber);
  assert.equal(provider.parent.fiber, previous.ctx.fiber);
  const gate = ctx.plugin(owner => installPresetGate(owner, { presetEngines: adapters }));
  await gate.await();
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(entry.options.name, OURS, warnings.join("\n"));
  assert.equal(previous.uid, null);
  assert.equal(entry.fiber.state, 2);
  assert.equal(mounted.length, 1);
  assert.equal(mounted[0].value.config.summaryProfile, peer);
  const takenOver = entry.fiber;
  await gate.dispose();
  assert.equal(entry.fiber, takenOver);
  ctx.loader.builtins.gate = { apply: owner => installPresetGate(owner, { presetEngines: adapters }) };
  await ctx.loader.create({ id: "gate", name: "cordis:gate" });
  ctx.loader.remove("gate");
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(entry.options.name, peer);
  assert.equal(entry.fiber.runtime.callback, Wrapper);
  assert.equal(group.ctx.reflect.store[key].value.owner, "child");
  assert.equal(ctx.get("compaction"), undefined);
  assert.equal(info.filter(line => line.includes("已接管已挂载预设")).length, 1);
  assert.deepEqual(warnings, []);
});

for (const [label, source] of [
  ["throwing instruction getter", 'get CLAUDE_CODE_COMPACTION_INSTRUCTION() { throw Error("no instruction"); }'],
  ["rejecting mode", 'CLAUDE_CODE_COMPACTION_INSTRUCTION: "ok", async resolveCompactionMode() { throw Error("mode unavailable"); }'],
]) {
  test(`#191 ${label} leaves the peer mounted without an unhandled rejection`, async t => {
    const name = join(directory, label + ".cjs");
    writeFileSync(name, "module.exports = {" + source + "};\n");
    const presetEngines = [{ name, summary: "claude-code" }];
    const input = preset({}, name);
    const rejected = t.mock.fn();
    process.on("unhandledRejection", rejected);
    t.after(() => process.off("unhandledRejection", rejected));
    const profile = peerEngineProfile(name, {}, presetEngines);
    assert.equal(engine(rewritePresetConfig(input, true, { presetEngines })), input.plugins[0]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rejected.mock.callCount(), 0);
    assert.equal(profile.ready, false);
    assert.equal(profile.mode, undefined);
  });
}

for (const [label, hook] of [
  ["collapsed history", { replaceInstruction: () => [{ role: "user", content: "summarize" }] }],
  ["rewritten history", { replaceInstruction(messages) {
    messages[0].content[0].text = "CORRUPT";
    return messages;
  } }],
  ["unstructured last instruction", { replaceInstruction: messages =>
    [...messages.slice(0, -1), { role: "user", content: "summarize" }] }],
  ["wrong last role", { replaceInstruction: messages =>
    [...messages.slice(0, -1), { role: "assistant", content: [{ type: "text", text: "summarize" }] }] }],
  ["untyped summary", { extract: () => ["untyped summary"] }],
  ["unknown block beside valid text", { extract: () => [{ type: "text", text: "OK" }, { type: "unknown" }] }],
  ["mutation before throw", { extract(blocks) {
    blocks[0].text = "CORRUPT";
    throw Error("failed extraction");
  } }],
]) {
  test(`#191 ${label} cannot overwrite the original history or summary`, async t => {
    const x = await setup(t);
    const warnings = [];
    x.ctx.logger.warn = message => warnings.push(message);
    const messages = Array.from({ length: 7 }, (_, i) => ({
      role: "user", content: [{ type: "text", text: "History " + i }],
    }));
    const original = structuredClone(messages);
    const calls = [];
    x.llm.stream = async function* (options) {
      calls.push(options.messages);
      yield { type: "text-delta", index: 0, text: "Original host summary" };
      yield { type: "finish", reason: { kind: "stop" } };
    };
    x.begin();
    x.engine.peerSummaryProfile = { instruction: "Fallback instruction", ...hook };
    const result = await x.engine.summarizeOfficial({ messages, inputTokens: 100 }, x.agent, x.signal);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 8);
    assert.deepEqual(calls[0].slice(0, -1), original);
    assert.deepEqual(messages, original);
    assert.equal(calls[0].at(-1).content[0].text, "Fallback instruction");
    assert.equal(result.summary[0].text, "Original host summary");
    assert.equal(warnings.filter(message => /invalid summary .* hook/.test(message)).length, 1);
  });
}

test("#191 accepted hooks cannot mutate the dispatched instruction or extracted summary later", async t => {
  const x = await setup(t);
  x.begin();
  let dispatched, retainedInstruction, retainedSummary;
  x.llm.stream = async function* (options) {
    dispatched = options.messages;
    yield { type: "text-delta", index: 0, text: "Host" };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  x.engine.peerSummaryProfile = {
    instruction: "Fallback",
    replaceInstruction(messages) {
      retainedInstruction = messages.at(-1).content[0];
      retainedInstruction.text = "Adapted";
      return messages;
    },
    extract(blocks) {
      retainedSummary = blocks[0];
      retainedSummary.text = "Extracted";
      return blocks;
    },
  };
  const messages = [{ role: "developer", content: [{ type: "text", text: "Guidance" }] }];
  const result = await x.engine.summarizeOfficial({ messages, inputTokens: 100 }, x.agent, x.signal);
  retainedInstruction.text = retainedSummary.text = "Changed later";
  assert.deepEqual(dispatched[0], messages[0]);
  assert.equal(dispatched.at(-1).content[0].text, "Adapted");
  assert.equal(result.summary[0].text, "Extracted");
});
