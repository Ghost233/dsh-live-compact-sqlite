import assert from "node:assert/strict";
import { test } from "node:test";
import { installPresetGate, rewritePresetConfig } from "../gate.js";
import { STOCK_ENGINE } from "../adapter.js";

function gateHost() {
  const root = {};
  const listeners = new Set();
  const mount = () => {
    const disposers = [];
    return {
      root,
      effect(run) { disposers.push(run()); },
      on(name, listener) {
        assert.equal(name, "internal/config");
        listeners.add(listener);
        disposers.push(() => listeners.delete(listener));
      },
      dispose() { for (const dispose of disposers.reverse()) dispose(); },
    };
  };
  const preset = { id: "standard", plugins: [{ name: STOCK_ENGINE }] };
  return {
    mount, listeners,
    load(config = preset, fiber = null) {
      const chain = [...listeners];
      const next = () => chain.length ? chain.shift()(fiber, next) : config;
      return next();
    },
  };
}

test("one host installs only one preset listener, not one per engine", () => {
  const host = gateHost();
  const owner = host.mount();
  const child = host.mount();
  installPresetGate(owner);
  installPresetGate(child);
  assert.equal(host.listeners.size, 1);
  assert.equal(host.load().plugins[0].name, "dsh-live-compact");
  child.dispose();
  assert.equal(host.listeners.size, 1);
  owner.dispose();
  assert.equal(host.listeners.size, 0);
  const replacement = host.mount();
  installPresetGate(replacement);
  assert.equal(host.listeners.size, 1);
  replacement.dispose();
});

test("the volatile switch controls future preset loads and preserves existing results", () => {
  const host = gateHost();
  const owner = host.mount();
  let enabled = true;
  installPresetGate(owner, { takeoverPresets: { get: () => enabled } });
  const running = host.load();
  assert.equal(running.plugins[0].name, "dsh-live-compact");
  enabled = false;
  assert.equal(host.load().plugins[0].name, STOCK_ENGINE);
  assert.equal(running.plugins[0].name, "dsh-live-compact");
  enabled = true;
  assert.equal(host.load().plugins[0].name, "dsh-live-compact");
  owner.dispose();
});

test("a preset allowlist only rewrites the selected preset IDs", () => {
  const host = gateHost();
  const owner = host.mount();
  installPresetGate(owner, { takeoverPresets: { get: () => ["standard"] } });
  const standard = host.load({ id: "standard", plugins: [{ name: STOCK_ENGINE }] });
  const qq = host.load({ id: "qq-chat-v2", plugins: [{ name: STOCK_ENGINE }] });
  assert.equal(standard.plugins[0].name, "dsh-live-compact");
  assert.equal(qq.plugins[0].name, STOCK_ENGINE);
  owner.dispose();
});

test("a disabled root gate is not re-enabled by a nested engine", () => {
  const host = gateHost();
  const owner = host.mount();
  const child = host.mount();
  installPresetGate(owner, { takeoverPresets: false });
  installPresetGate(child);
  assert.equal(host.load().plugins[0].name, STOCK_ENGINE);
  owner.dispose();
  child.dispose();
});

test("the symbol root keeps one gate and preserves it when replacement registration fails", () => {
  const host = gateHost();
  const scope = (owner) => {
    const root = owner.root;
    delete owner.root;
    Object.defineProperty(owner, "root", { get() { throw new Error("legacy root read"); } });
    owner[Symbol.for("cordis.root")] = root;
    return owner;
  };
  const legacy = scope(host.mount());
  installPresetGate(legacy, { takeoverPresets: true }, { legacy: true });
  const failing = scope(host.mount());
  failing.on = () => { throw new Error("gate registration failed"); };
  assert.throws(() => installPresetGate(failing), /gate registration failed/);
  const sibling = scope(host.mount());
  installPresetGate(sibling, { takeoverPresets: false }, { legacy: true });
  assert.equal(host.listeners.size, 1);
  assert.equal(host.load().plugins[0].name, "dsh-live-compact");
  failing.dispose();
  sibling.dispose();
  legacy.dispose();
});

const groupEntry = { id: "compaction", name: "cordis:group", group: true, isolate: { compaction: true } };

function groupRows() {
  return [
    { id: "compaction-basic", name: STOCK_ENGINE, config: { thresholdRatio: 0.2, retainRatio: 0.05 } },
    { id: "command-compact", name: "command-fixture" },
    { id: "tool-result-pruner", name: "pruner-fixture" },
  ];
}

test("isolated compaction groups replace stock in place without a preset id", () => {
  const rows = groupRows();
  const original = structuredClone(rows);
  const rewritten = rewritePresetConfig(rows, true, { thresholdRatio: 0.8, retainTokens: 8192, minTokens: 9000 }, groupEntry);
  assert.equal(rewritten[0].name, "dsh-live-compact");
  assert.equal(rewritten[0].id, rows[0].id);
  assert.equal(rewritten[0].config.thresholdRatio, 0.2);
  assert.equal(rewritten[0].config.retainRatio, 0.05);
  assert.equal(rewritten[0].config.retainTokens, undefined);
  assert.equal(rewritten[0].config.minTokens, 9000);
  assert.deepEqual(rewritten.slice(1), rows.slice(1));
  assert.deepEqual(rows, original);
  assert.equal(rewritePresetConfig(rows, false, {}, groupEntry)[0], rows[0]);
});

test("a preset allowlist leaves an unselected isolated group unchanged", () => {
  const rows = groupRows();
  const unchanged = rewritePresetConfig(rows, true, {}, groupEntry, ["standard"]);
  assert.equal(unchanged, rows);
  assert.equal(unchanged[0].name, STOCK_ENGINE);
});

test("a group inherits the outer preset ID for allowlist selection", () => {
  const rows = groupRows();
  const selected = rewritePresetConfig(rows, true, {}, { ...groupEntry, presetId: "standard" }, ["standard"]);
  assert.equal(selected[0].name, "dsh-live-compact");
});

test("a nested group follows parent.fiber for allowlist selection", () => {
  const host = gateHost();
  const owner = host.mount();
  installPresetGate(owner, { takeoverPresets: { get: () => ["standard"] } });
  const rows = groupRows();
  const nested = { entry: { options: groupEntry }, parent: { fiber: { entry: { options: { id: "standard" } } } } };
  const selected = host.load(rows, nested);
  assert.equal(selected[0].name, "dsh-live-compact");
  owner.dispose();
});

test("a nested group follows an arbitrary outer preset ID", () => {
  const host = gateHost();
  const owner = host.mount();
  installPresetGate(owner, { takeoverPresets: { get: () => ["deep-ptc"] } });
  const rows = groupRows();
  const nested = { entry: { options: groupEntry }, parent: { fiber: { entry: { options: { id: "deep-ptc" } } } } };
  const selected = host.load(rows, nested);
  assert.equal(selected[0].name, "dsh-live-compact");
  owner.dispose();
});

test("ordinary arrays and non-isolated groups are not takeover targets", () => {
  const rows = groupRows();
  for (const entry of [undefined, {}, { id: "compaction", group: true },
    { ...groupEntry, group: false }, { ...groupEntry, isolate: { compaction: false } },
    { ...groupEntry, isolate: { tools: true } }]) {
    assert.equal(rewritePresetConfig(rows, true, {}, entry), rows);
  }
  const empty = [{ id: "command-compact", name: "command-fixture" }];
  assert.deepEqual(rewritePresetConfig(empty, true, {}, groupEntry), empty);
});

test("group loads use the existing switch, logging and listener lifecycle", () => {
  const host = gateHost();
  const owner = host.mount();
  const logs = [];
  owner.logger = { info: (line) => logs.push(line) };
  let enabled = true;
  installPresetGate(owner, { takeoverPresets: { get: () => enabled } });
  const rows = groupRows();
  const fiber = { entry: { options: groupEntry } };
  const loaded = host.load(rows, fiber);
  assert.equal(loaded[0].name, "dsh-live-compact");
  assert.match(logs[0], /已换包 dsh-live-compact/);
  host.load(rows, fiber);
  assert.equal(logs.length, 1);
  enabled = false;
  assert.equal(host.load(rows, fiber), rows);
  assert.equal(loaded[0].name, "dsh-live-compact");
  owner.dispose();
  assert.equal(host.load(rows, fiber), rows);
});

const gateUrl = new URL("../gate.js", import.meta.url);
let importId = 0;

function rewrittenEngineConfig(rewritePresetConfig) {
  const rewritten = rewritePresetConfig({
    id: "standard",
    plugins: [{ name: "@deepseek-ai/dsh-compaction-basic" }],
  }, true);
  return rewritten.plugins[0].config;
}

test("gate 使用三项配置的默认值", async () => {
  const keys = ["SPINE_THRESHOLD_RATIO", "SPINE_HEADROOM_TOKENS", "SPINE_RETAIN_TOKENS"];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];

  try {
    const { rewritePresetConfig } = await import(`${gateUrl.href}?config=${importId++}`);
    const config = rewrittenEngineConfig(rewritePresetConfig);
    assert.strictEqual(config.thresholdRatio, 0.8);
    assert.strictEqual(config.headroomTokens, 65536);
    assert.strictEqual(config.retainTokens, 8192);
  } finally {
    for (const key of keys) {
      if (previous.get(key) === undefined) delete process.env[key];
      else process.env[key] = previous.get(key);
    }
  }
});

test("gate 在加载时读取 SPINE_HEADROOM_TOKENS 并复制数字", async () => {
  const previous = process.env.SPINE_HEADROOM_TOKENS;
  process.env.SPINE_HEADROOM_TOKENS = "16384";

  try {
    const { rewritePresetConfig } = await import(`${gateUrl.href}?config=${importId++}`);
    const config = rewrittenEngineConfig(rewritePresetConfig);
    assert.strictEqual(config.headroomTokens, 16384);
  } finally {
    if (previous === undefined) delete process.env.SPINE_HEADROOM_TOKENS;
    else process.env.SPINE_HEADROOM_TOKENS = previous;
  }
});

test("custom preset ids are recognized without a static allowlist (#97)", () => {
  const rows = () => [{ ...groupEntry, config: groupRows() }];
  for (const id of ["qq-chat", "standard-dscompact", "redteam", "unrestricted", "agentic-ci-security-zh-mode", "scientific-evidence-zh-mode", "my-custom-preset"]) {
    const body = { id, plugins: rows() };
    assert.equal(rewritePresetConfig(body, true).plugins[0].config[0].name, "dsh-live-compact", id);
    assert.equal(rewritePresetConfig(body, true, {}, undefined, ["standard"]), body);
    assert.equal(rewritePresetConfig(body, true, {}, undefined, [id]).plugins[0].config[0].name, "dsh-live-compact");
    assert.equal(body.plugins[0].config[0].name, STOCK_ENGINE);
  }
  for (const [id, name] of [["preset-qq-chat", "@deepseek-ai/dsh-agent-preset"], ["arbitrary", "@deepseek-ai/dsh-agent-preset"], ["preset-custom", "fixture"]]) {
    const row = { id, name, config: { id: "qq-chat", plugins: rows() } };
    assert.equal(rewritePresetConfig(row, true).config.plugins[0].config[0].name, "dsh-live-compact");
    assert.equal(rewritePresetConfig(row, true, {}, undefined, ["qq-chat"]).config.plugins[0].config[0].name, "dsh-live-compact");
    assert.equal(rewritePresetConfig(row, true, {}, undefined, ["standard"]), row);
  }
  for (const node of [
    { id: "some-plugin", name: "dsh-live-compact", config: { plugins: [] } },
    { id: "qq-chat", name: "ordinary", plugins: rows(), config: { plugins: rows() } },
    { id: "qq-chat", name: undefined, plugins: rows() },
    { id: "preset-fish", config: Object.assign([], { plugins: rows() }) },
    { id: "preset-fish", config: { plugins: {} } },
    { id: 5, plugins: rows() },
    { name: "@deepseek-ai/dsh-agent-preset", config: { plugins: rows() } },
  ]) assert.equal(rewritePresetConfig(node, true), node);
});

test("a group id cannot override the preset allowlist", () => {
  const rows = groupRows();
  assert.equal(rewritePresetConfig(rows, true, {}, { ...groupEntry, id: "standard", presetId: "fish" }, ["standard"]), rows);
  assert.equal(rewritePresetConfig(rows, true, {}, { ...groupEntry, presetId: "fish" }, ["fish"])[0].name, "dsh-live-compact");
});
