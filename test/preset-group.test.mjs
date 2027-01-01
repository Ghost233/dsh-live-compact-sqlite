import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import Loader, { Group } from "@deepseek-ai/cordis-plugin-loader";
import Include from "@deepseek-ai/cordis-plugin-include";
import Commands from "@deepseek-ai/dsh-commands";
import Agents from "@deepseek-ai/dsh-agent";
import AgentPresets from "@deepseek-ai/dsh-agent-preset-registry";
import SessionProjections from "@deepseek-ai/dsh-session-projection";
import { STOCK_ENGINE } from "../adapter.js";
import { installPresetGate, isCurrentEngine } from "../gate.js";
import LiveCompactEntry from "../shell.js";

function checkPresetCallback(entry) {
  const callback = entry.fiber.runtime.callback;
  assert.notEqual(callback, LiveCompactEntry);
  assert.equal(Object.getPrototypeOf(callback), LiveCompactEntry);
  assert.ok(isCurrentEngine(callback));
  assert.equal(callback.Config, LiveCompactEntry.Config);
  assert.equal(callback.inject, LiveCompactEntry.inject);
}

// Run through test:compat41. This mirrors dsh-deep-ptc-mode v1.8.2's
// `deep-ptc` compaction group: the pruner is isolated alongside compaction.
for (const include of [false, true]) {
  test(`direct registry registration takes over Deep PTC's ${include ? "included" : "inline"} compaction group`, async (t) => {
    const ctx = new Context();
    const directory = mkdtempSync(join(tmpdir(), "spine-preset-group-"));
    t.after(async () => {
      await ctx.fiber.dispose();
      rmSync(directory, { recursive: true, force: true });
    });
    const warnings = [];
    ctx.logger = { info() {}, debug() {}, warn: (line) => warnings.push(line), error: (error) => warnings.push(String(error)) };
    await ctx.plugin(Loader).await();
    ctx.loader.builtins.group = { apply: Group, inject: ["loader"] };
    await ctx.plugin(SessionProjections).await();
    await ctx.plugin(Agents).await();
    await ctx.plugin(AgentPresets, { default: "deep-ptc" }).await();
    const mounted = [];
    ctx.loader.internal = {
      async import(name) {
        if (name === "include-fixture") return { default: Include };
        assert.ok([STOCK_ENGINE, "dsh-live-compact", "@deepseek-ai/dsh-command-compact", "@deepseek-ai/dsh-compaction-tool-result-pruner"].includes(name), name);
        return { apply(owner, config) {
          mounted.push({ name, config });
          if (name === STOCK_ENGINE || name === "dsh-live-compact") owner.provide("compaction", { name });
        } };
      },
    };
    let enabled = true;
    const gate = ctx.plugin((owner) => installPresetGate(owner, {
      takeoverPresets: { get: () => enabled }, minTokens: 9000, thresholdRatio: 0.8, retainTokens: 8192,
    }));
    await gate.await();
    const rows = [{
      id: "compaction", name: "cordis:group", group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: "compaction-basic", name: STOCK_ENGINE, config: { thresholdRatio: 0.2, retainRatio: 0.05 } },
        { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
        {
          id: "tool-result-pruner",
          name: "@deepseek-ai/dsh-compaction-tool-result-pruner",
          config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
        },
      ],
    }];
    const original = structuredClone(rows);
    const file = join(directory, "agent.cordis.yml");
    writeFileSync(file, JSON.stringify(rows));
    const plugins = include
      ? [{ id: "fixture-plugins", name: "include-fixture", config: { path: pathToFileURL(file).href } }]
      : rows;
    await ctx.agentPresets.register({ id: "deep-ptc", plugins });
    assert.deepEqual((await ctx.agentPresets.list()).map((row) => row.id), ["deep-ptc"]);
    assert.deepEqual(mounted.map((row) => row.name).sort(), ["@deepseek-ai/dsh-command-compact", "@deepseek-ai/dsh-compaction-tool-result-pruner", "dsh-live-compact"]);
    const engine = mounted.find((row) => row.name === "dsh-live-compact");
    assert.equal(engine.config.minTokens, 9000);
    assert.equal(engine.config.thresholdRatio, 0.2);
    assert.equal(engine.config.retainRatio, 0.05);
    assert.equal(engine.config.retainTokens, undefined);
    assert.deepEqual(rows, original);
    assert.equal(ctx.get("compaction"), undefined, "the preset engine must not leak into the host realm");

    enabled = false;
    await ctx.agentPresets.register({ id: "deep-ptc-disabled", plugins });
    assert.equal(mounted.filter((row) => row.name === STOCK_ENGINE).length, 1);
    assert.equal(mounted.filter((row) => row.name === "dsh-live-compact").length, 1);
    enabled = true;
    await gate.dispose();
    await ctx.agentPresets.register({ id: "deep-ptc-disposed", plugins });
    assert.equal(mounted.filter((row) => row.name === STOCK_ENGINE).length, 2);
    assert.equal(warnings.length, 0, warnings.join("\n"));
  });
}

for (const include of [false, true]) {
  test(`late gate rebinds only the selected ${include ? "included" : "inline"} Cordis 4.1 group`, { timeout: 8000 }, async t => {
    const ctx = new Context();
    const directory = mkdtempSync(join(tmpdir(), "spine-preset-late-"));
    t.after(async () => {
      await ctx.fiber.dispose();
      rmSync(directory, { recursive: true, force: true });
    });
    const warnings = [], info = [], writes = [];
    ctx.logger = { info: line => info.push(line), debug() {}, warn: line => warnings.push(line), error: e => warnings.push(String(e)) };
    await ctx.plugin(Loader).await();
    ctx.loader.builtins.group = { apply: Group, inject: ["loader"] };
    await ctx.plugin(SessionProjections).await();
    await ctx.plugin(Agents).await();
    await ctx.plugin(AgentPresets, { default: "fish" }).await();
    await ctx.plugin(Commands).await();
    ctx.provide("tokenMeter", {});
    ctx.provide("sessions", {});
    ctx.provide("llm", {});
    ctx.loader.internal = {
      async import(name) {
        if (name === "include-fixture") return { default: Include };
        if (name === "dsh-live-compact") return import("../shell.js");
        return import(name);
      },
    };
    const rows = [{ id: "compaction", name: "cordis:group", group: true, isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: "basic", name: STOCK_ENGINE, config: { retainRatio: 0.05 } },
        { id: "cmd", name: "@deepseek-ai/dsh-command-compact" },
        { id: "pruner", name: "@deepseek-ai/dsh-compaction-tool-result-pruner" },
      ] }];
    const original = structuredClone(rows);
    const file = join(directory, "preset.cordis.yml");
    writeFileSync(file, JSON.stringify(rows));
    const plugins = include ? [{ id: "include", name: "include-fixture", config: { path: pathToFileURL(file).href } }] : rows;
    const registered = [];
    for (const id of ["standard", "fish"]) {
      await ctx.agentPresets.register({ id, plugins });
      const mount = ctx.agentPresets.definitions.get(id).generation?.mount;
      assert.ok(mount, warnings.join("\n"));
      const group = [...mount.tree.entries()].find(e => e.options.group).subgroup;
      const { basic, cmd, pruner } = group.tree.store;
      assert.equal(basic.fiber.state, 2);
      assert.equal(cmd.fiber.state, 2);
      group.tree.commit = () => writes.push(id);
      registered.push({ group, basic, cmd, pruner, previous: basic.fiber, pruning: pruner.fiber, data: group.data });
    }
    const gate = ctx.plugin(owner => { installPresetGate(owner, { takeoverPresets: ["fish"], retainTokens: 8192 }); });
    await gate.await();
    for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
    const [standard, fish] = registered;
    assert.equal(standard.basic.fiber, standard.previous);
    assert.equal(standard.group.data, standard.data);
    assert.equal(fish.basic.options.name, "dsh-live-compact", warnings.join("\n"));
    checkPresetCallback(fish.basic);
    assert.equal(fish.previous.uid, null);
    assert.equal(fish.basic.fiber.state, 2);
    assert.equal(fish.cmd.fiber.committed.compaction.ctx.fiber, fish.basic.fiber.ctx.fiber);
    assert.equal(fish.basic.options.config.retainTokens, undefined);
    assert.equal(fish.pruner.fiber, fish.pruning);
    assert.equal(fish.data[0].name, STOCK_ENGINE);
    assert.deepEqual(rows, original);
    assert.equal(ctx.get("compaction"), undefined);
    assert.deepEqual(writes, []);
    assert.equal(info.filter(line => line.includes("fish")).length, 1);
    await gate.dispose();
    assert.equal(fish.basic.fiber.state, 2);
    assert.equal(fish.basic.fiber.runtime.callback, fish.previous.runtime.callback);
    assert.equal(fish.basic.options.name, STOCK_ENGINE);
    assert.equal(fish.group.data[0], fish.basic.options);
    assert.deepEqual(fish.basic.options.config, { retainRatio: 0.05 });

    // #297 A newly registered preset initially imports the raw shell via internal/config.
    const earlyGate = ctx.plugin(owner => installPresetGate(owner, { takeoverPresets: ["new"] }));
    await earlyGate.await();
    await ctx.agentPresets.register({ id: "new", plugins });
    const mount = ctx.agentPresets.definitions.get("new").generation.mount;
    const fresh = [...mount.tree.entries()].find(e => e.options.group).subgroup.tree.store.basic;
    for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
    checkPresetCallback(fresh);
    assert.equal(ctx.registry.get(LiveCompactEntry)?.fibers.size ?? 0, 0);
    await earlyGate.dispose();
    assert.equal(fresh.options.name, STOCK_ENGINE);
    assert.deepEqual(fresh.options.config, { retainRatio: 0.05 });
    assert.equal(fresh.fiber.state, 2);
    assert.deepEqual(writes, []);
    assert.deepEqual(warnings, []);
  });
}
