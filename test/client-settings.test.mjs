import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

// Optional local integration run against the matching host's unmodified model.
const upstream = process.env.DSH_SETTINGS_MODEL_SOURCE;
function createSnapshotStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => state,
    set(next) { state = next; for (const listener of listeners) listener(); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

// Contract double for dependency-free CI; edit takes a FIELD NAME, never field state.
class ContractModel {
  constructor(scope, specs) {
    this.scope = scope;
    this.specs = new Map(specs.map(spec => [spec.field, spec]));
    this.names = new Set(specs.map((spec) => spec.field));
    this.drafts = new Map();
    this.listeners = new Set();
    this.baseline = undefined;
    this.saving = false;
    this.failed = false;
    this.unsubscribe = scope.subscribe(() => this.publish());
  }
  publish() { for (const listener of this.listeners) listener(); }
  bind(project) {
    const store = createSnapshotStore(project());
    this.listeners.add(() => store.set(project()));
    return store;
  }
  shell() {
    const snapshot = this.scope.getSnapshot();
    const plan = this.plan();
    return { available: snapshot.status === "ready", writable: snapshot.writable,
      dirty: plan.length > 0, invalid: plan.some(item => item.op === undefined),
      saving: this.saving, failed: this.failed };
  }
  field(name) {
    assert.equal(this.names.has(name), true, `unknown field: ${String(name)}`);
    const spec = this.specs.get(name);
    const draft = this.drafts.get(name);
    const snapshot = this.scope.getSnapshot();
    if (draft === undefined) return { text: spec.format(snapshot.value?.[name]),
      overridden: Object.hasOwn(snapshot.user ?? {}, name), invalid: false };
    const parsed = draft.clear ? { kind: "clear" } : spec.parse(draft.text);
    return { text: draft.text, overridden: parsed?.kind === "set", invalid: parsed === undefined };
  }
  stage(name, text, clear = false) {
    assert.equal(typeof name, "string", "edit expects a field name, not field state");
    this.field(name);
    this.baseline ??= this.scope.getSnapshot();
    this.drafts.set(name, { text, clear });
    this.failed = false;
    this.publish();
  }
  actions() {
    return {
      edit: (name, text) => { this.stage(name, text); },
      resetField: (name) => {
        this.stage(name, this.specs.get(name).format(this.scope.getSnapshot().base?.[name]), true);
      },
      discard: () => {
        this.drafts.clear(); this.baseline = undefined; this.failed = false; this.publish();
      },
      save: () => { void this.save(); },
    };
  }
  plan() {
    const snapshot = this.scope.getSnapshot();
    const plan = [];
    for (const [name, draft] of this.drafts) {
      if (draft.clear) {
        if (Object.hasOwn(snapshot.user ?? {}, name)) plan.push({ op: { op: "unset", path: [name] } });
        continue;
      }
      const spec = this.specs.get(name);
      if (draft.text === spec.format(snapshot.value?.[name])) continue;
      const parsed = spec.parse(draft.text);
      if (parsed === undefined) plan.push({});
      else if (parsed.kind === "clear") plan.push({ op: { op: "unset", path: [name] } });
      else plan.push({ op: { op: "set", path: [name], value: parsed.value } });
    }
    return plan;
  }
  async save() {
    const plan = this.plan();
    if (!plan.length || this.saving || !this.scope.getSnapshot().writable || plan.some(item => item.op === undefined)) return;
    this.saving = true; this.failed = false; this.publish();
    try {
      const accepted = await this.scope.mutate(plan.map(item => item.op), this.baseline?.revision);
      this.failed = !accepted;
      if (accepted) { this.drafts.clear(); this.baseline = undefined; }
    } catch {
      this.failed = true;
    } finally {
      this.saving = false; this.publish();
    }
  }
  dispose() { this.unsubscribe(); this.listeners.clear(); }
}

let SettingsFormModel = ContractModel;
let settingsNumberField = (field) => ({
  field,
  format: (value) => typeof value === "number" ? String(value) : "",
  parse: (text) => {
    const trimmed = text.trim();
    if (!trimmed) return { kind: "clear" };
    const value = Number(trimmed);
    if (Number.isFinite(value)) return { kind: "set", value };
  },
});
if (upstream) {
  const compiled = stripTypeScriptTypes(readFileSync(upstream, "utf8"), { mode: "transform" })
    .replace(/^import .*$/m, "").replace(/^export /gm, "");
  const context = { createSnapshotStore };
  vm.runInNewContext(`${compiled}\nthis.Model = SettingsFormModel; this.numberField = settingsNumberField;`, context);
  SettingsFormModel = context.Model;
  settingsNumberField = context.numberField;
}

function harness({ roster, capacity, writable = true, accept = true, defaults: defaultOverrides = {}, base = {}, user = {},
  bundleSlot = true, served = true, selectedSlot = "plugins.row.config" } = {}) {
  // Hybrid fields have no schema default: a fresh Host snapshot leaves them undefined.
  const defaults = { takeoverPresets: true, forceCurrentModel: false, minTokens: 20000, pointerTokens: 40000, keepRounds: 3,
    chunkMin: 1000, chunkMax: 32000, keepRoundTokens: 32000, bigGate: 650000,
    cooldownMs: 0, thresholdRatio: 0.8, headroomTokens: 65536, retainTokens: 8192, compactionRetries: 0, maxOverflowRetries: 1,
    ...defaultOverrides };
  let snapshot = { status: "ready", writable, revision: 7, base, user, value: { ...defaults, ...base, ...user } };
  const listeners = new Set();
  const writes = [];
  const scope = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    async mutate(ops, revision) {
      writes.push(JSON.parse(JSON.stringify({ ops, revision })));
      if (!accept) return false;
      const user = { ...snapshot.user };
      for (const op of ops) {
        if (op.op === "unset") delete user[op.path[0]];
        else user[op.path[0]] = op.value;
      }
      snapshot = { ...snapshot, user, value: { ...defaults, ...snapshot.base, ...user }, revision: revision + 1 };
      for (const listener of listeners) listener();
      return true;
    },
  };
  function SettingsForm() {}
  function SettingsValueField() {}
  const primitives = { SettingsFormModel, settingsNumberField, SettingsForm, SettingsValueField };
  const effects = [];
  const entries = new Map();
  let bundle;
  const dictionaries = {};
  const ctx = {
    inject: roster && ((keys, run) => {
      assert.deepEqual(Array.from(keys), ["remote", "remote:agentPresets"]);
      run({ effect: ctx.effect, remote: { agentPresets: { list: roster } } });
    }),
    configForms: {
      get: (ns) => { assert.equal(ns, "compaction-spine"); return scope; },
      whileServed: (names, register) => {
        assert.deepEqual(Array.from(names), ["compaction-spine"]);
        return served ? register(new Set(names)) : () => {};
      },
    },
    locale: {
      bind: (ns) => (key) => dictionaries[ns]?.zh[key] ?? key,
      register: (ns, dict) => { dictionaries[ns] = dict; return () => {}; },
    },
    effect: (run) => { effects.push(run()); },
    slots: {
      inject: (name, register) => name.startsWith("conversation.") || (name === "plugins.bundle.config" && !bundleSlot) ? () => {} : register(),
      register: (options, component) => {
        entries.set(options.name, { options, component });
        return () => entries.delete(options.name);
      },
    },
  };
  // Navigation, disclosure and search state live outside the shared form model.
  const hooks = [];
  let cursor;
  const React = {
    useEffect() {},
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = initial === null ? capacity : initial;
      return [hooks[i], value => { hooks[i] = value; }];
    },
  };
  const window = { __ModuleLoader__: { load: ({ factory }) => {
    bundle = factory((name) => {
      if (name === "react") return React;
      assert.equal(name, "@deepseek-ai/dsh-client-ui-primitives");
      return primitives;
    });
  } } };
  vm.runInNewContext(readFileSync(new URL("../client.js", import.meta.url), "utf8"), { window, requestAnimationFrame() {} });
  bundle.apply(ctx);
  const { options: entry, component: Page } = entries.get(selectedSlot) ?? {};
  const face = entry?.inject();
  const render = (view = "page", locale = "zh") => {
    cursor = 0;
    return Page({ ...face, view,
      t: (key) => dictionaries.liveCompact[locale][key] ?? key,
      useLiveCompact: (select) => select(face.hooks.liveCompact.getSnapshot()) });
  };
  const fields = (locale = "zh") => {
    const result = [];
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (node.type === SettingsValueField || ["SettingsSelectField", "SettingsRoutesField"].includes(node.type?.name)) result.push(node.props);
      for (const child of node.children ?? []) walk(child);
    }
    walk(render("page", locale));
    return result;
  };
  const nodes = (type, locale = "zh") => {
    const result = [];
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (["SettingsSelectField", "SettingsRoutesField"].includes(node.type?.name)) return walk(node.type(node.props));
      if (node.type === type) result.push(node);
      for (const child of node.children ?? []) walk(child);
    }
    walk(render("page", locale));
    return result;
  };
  const save = () => new Promise((resolve) => {
    const store = face.hooks.liveCompact;
    const unsubscribe = store.subscribe(() => {
      if (!store.getSnapshot().saving) { unsubscribe(); resolve(); }
    });
    render().props.onSave();
    if (!store.getSnapshot().saving) { unsubscribe(); resolve(); }
  });
  return { entry, entries, render, fields, nodes, face, writes, save, snapshot: () => snapshot,
    dispose: () => { for (const dispose of effects.reverse()) dispose(); }, listeners };
}

test("capacity status displays host values separately from the unsaved input", () => {
  const capacity = { defaultBytes: 268435456, effectiveBytes: 2147483648,
    environmentBytes: 536870912, environmentKey: "SPINE_SHADOW_MAX_MB", overrideMiB: 2048 };
  const ui = harness({ capacity, user: { shadowMaxMiB: 2048 } });
  fieldOf(ui, "shadowMaxMiB").onEdit("1024");
  const findNode = (node, pred) => {
    if (!node || typeof node !== "object") return null;
    if (pred(node)) return node;
    for (const child of node.children ?? []) { const hit = findNode(child, pred); if (hit) return hit; }
    return null;
  };
  const view = findNode(ui.render(), n => n?.type?.name === "CapacityStatus");
  assert.ok(view, "CapacityStatus must render inside the fork section");
  const text = textContent(view.type(view.props));
  assert.match(text, /当前生效\s+2048 MiB/);
  assert.match(text, /内置默认.*256 MiB.*环境变量.*512 MiB.*已保存设置.*2048 MiB/);
  assert.match(text, /SPINE_SHADOW_MAX_MB/);
  assert.doesNotMatch(text, /1024/);
  ui.dispose();
});

test("shared capacity is optional, editable, and resettable in either settings slot", async () => {
  for (const selectedSlot of ["plugins.row.config", "plugins.bundle.config"]) {
    const ui = harness({ selectedSlot });
    const field = () => fieldOf(ui, "shadowMaxMiB");
    assert.equal(field().text, "");
    for (const invalid of ["0", "-1", "1.5", "8589934592"]) {
      field().onEdit(invalid);
      assert.equal(field().invalid, true);
    }
    field().onEdit("2048");
    assert.equal(ui.snapshot().user.shadowMaxMiB, undefined);
    await ui.save();
    assert.equal(ui.snapshot().user.shadowMaxMiB, 2048);
    field().onReset();
    await ui.save();
    assert.equal(ui.snapshot().user.shadowMaxMiB, undefined);
    ui.dispose();
  }
});

test("native slot exposes takeover, common and advanced fields", () => {
  const ui = harness();
  assert.equal(ui.entry.key, "dsh-live-compact#compaction-spine");
  assert.equal(ui.fields().length, 42);
  const floor = ui.fields().find(field => field.id === "live-compact-turnEndMinGain");
  assert.equal(floor.numeric, true);
  assert.equal(floor.text, "");
  for (const name of ["showStatusPill", "firstStepPrefix", "penroUsableWindow", "billingMode", "ingressOffload", "ingressMinTokens", "stageFold", "foldConservatism", "engineMode", "appendOnlyReasoningGuard", "statelessResponsesRoutes", "maxOverflowRetries"]) {
    assert.ok(ui.fields().some(field => field.id === "live-compact-" + name), name);
  }
  assert.equal(ui.fields().find(field => field.id === "live-compact-firstStepPrefix").label, "前缀缓存优化");
  assert.equal(selectOf(ui, "takeoverPresets").props.value, "");
  assert.equal(textContent(selectOf(ui, "takeoverPresets").children[0]), "继承 · 全部预设");
  assert.equal(ui.fields().find(field => field.id === "live-compact-precisePreview").label, "精准入站预览");
  assert.equal(ui.fields().find(field => field.id === "live-compact-preciseQuery").label, "长行关键词按列回读");
  assert.equal(ui.fields().find(field => field.id === "live-compact-takeoverPresets").disabled, false);
  assert.equal(typeof ui.render("summary"), "string");
  ui.dispose();
});

const HYBRID_FIELDS = ["localCut", "firstStepPrefix", "precisePreview", "preciseQuery", "ingressOffload", "ingressMinTokens", "stageFold", "foldConservatism"];

test("unconfigured hybrid fields stay empty without overrides or validation errors", async () => {
  const ui = harness();
  for (const name of HYBRID_FIELDS) {
    const field = ui.fields().find(entry => entry.id === `live-compact-${name}`);
    assert.equal(ui.snapshot().value[name], undefined, name);
    assert.equal(field.text, "", name);
    assert.equal(field.overridden, false, name);
    assert.equal(field.invalid, false, name);
    assert.equal(field.numeric, name === "ingressMinTokens", name);
  }
  for (const name of ["localCut", "ingressOffload", "stageFold"]) {
    assert.match(ui.fields().find(entry => entry.id === `live-compact-${name}`).options[0].label, /继承 · 开启/);
  }
  assert.match(ui.fields().find(entry => entry.id === "live-compact-firstStepPrefix").options[0].label, /继承 · 关闭/);
  assert.match(ui.fields().find(entry => entry.id === "live-compact-foldConservatism").options[0].label, /继承 · 自动/);
  assert.match(ui.fields().find(entry => entry.id === "live-compact-precisePreview").options[0].label, /继承 · 关闭/);
  assert.match(ui.fields().find(entry => entry.id === "live-compact-preciseQuery").options[0].label, /继承 · 关闭/);
  assert.equal(ui.render().props.state.dirty, false);
  assert.equal(ui.render().props.state.invalid, false);
  await ui.save();
  assert.deepEqual(ui.writes, [], "opening or saving an untouched form must not create overrides");
  ui.dispose();
});

test("missing takeover and forceCurrentModel values render empty rather than invented values", async () => {
  const ui = harness({ defaults: { takeoverPresets: undefined, forceCurrentModel: undefined } });
  for (const name of ["takeoverPresets", "forceCurrentModel"]) {
    const field = ui.fields().find(entry => entry.id === `live-compact-${name}`);
    assert.equal(field.text, "", name);
    assert.equal(field.overridden, false, name);
    assert.equal(field.invalid, false, name);
  }
  await ui.save();
  assert.deepEqual(ui.writes, []);
  ui.dispose();
});

test("typing and numeric stepping echo through the model without a crash", () => {
  const ui = harness();
  const texts = ["25000", "25001", "25000", "", "20000", "21000"];
  for (const text of texts) {
    ui.fields().find(field => field.id === "live-compact-minTokens").onEdit(text);
    assert.equal(ui.fields().find(field => field.id === "live-compact-minTokens").text, text);
  }
  assert.equal(ui.face.hooks.liveCompact.getSnapshot().dirty, true);
  assert.equal(ui.writes.length, 0, "typing must not write settings");
  ui.dispose();
});

test("discard drops the draft and reset stages an unset", async () => {
  const ui = harness();
  ui.fields().find(field => field.id === "live-compact-minTokens").onEdit("25000");
  ui.render().props.onDiscard();
  assert.equal(ui.fields().find(field => field.id === "live-compact-minTokens").text, "20000");
  ui.fields().find(field => field.id === "live-compact-minTokens").onEdit("25000");
  await ui.save();
  ui.fields().find(field => field.id === "live-compact-minTokens").onReset();
  await ui.save();
  assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: ["minTokens"] }]);
  assert.equal(ui.snapshot().value.minTokens, 20000);
  ui.dispose();
});

test("save writes numeric ops at the starting revision and refreshes the page", async () => {
  const ui = harness();
  ui.fields().find(field => field.id === "live-compact-minTokens").onEdit("25000");
  ui.fields().find((field) => field.id.endsWith("thresholdRatio")).onEdit("0.75");
  const pending = ui.save();
  assert.equal(ui.render().props.state.saving, true);
  await pending;
  assert.deepEqual(ui.writes, [{ revision: 7, ops: [
    { op: "set", path: ["minTokens"], value: 25000 },
    { op: "set", path: ["thresholdRatio"], value: 0.75 },
  ] }]);
  assert.equal(ui.render().props.state.saving, false);
  assert.equal(ui.render().props.state.dirty, false);
  assert.equal(ui.fields().find(field => field.id === "live-compact-minTokens").text, "25000");
  ui.dispose();
});

test("host refusal preserves drafts and exposes save failure", async () => {
  const ui = harness({ accept: false });
  ui.fields().find(field => field.id === "live-compact-minTokens").onEdit("25000");
  await ui.save();
  assert.equal(ui.render().props.state.failed, true);
  assert.equal(ui.fields().find(field => field.id === "live-compact-minTokens").text, "25000");
  ui.dispose();
});

test("preset takeover field stages a JSON allowlist", async () => {
  const ui = harness();
  assert.equal(fieldOf(ui, "takeoverPresets").text, "");
  ui.fields().find(field => field.id === "live-compact-takeoverPresets").onEdit('["standard"]');
  assert.equal(ui.fields().find(field => field.id === "live-compact-takeoverPresets").text, '["standard"]');
  assert.equal(ui.writes.length, 0);
  await ui.save();
  assert.deepEqual(ui.writes[0], { revision: 7, ops: [
    { op: "set", path: ["takeoverPresets"], value: ["standard"] },
  ] });
  // The host and the bundle run in separate VM realms.
  assert.ok(Array.isArray(ui.snapshot().value.takeoverPresets));
  assert.deepEqual(Array.from(ui.snapshot().value.takeoverPresets), ["standard"]);
  ui.dispose();
});

test("read-only host disables fields and disposing releases its subscription", () => {
  const ui = harness({ writable: false });
  assert.equal(ui.fields().every((field) => field.disabled), true);
  ui.dispose();
  assert.equal(ui.listeners.size, 0);
});

for (const first of ["summarizationProvider", "summarizationModel"]) {
  test(`#299 summary IDs validate together and reset from ${first}`, async () => {
    const ui = harness();
    const values = { summarizationProvider: "hosted", summarizationModel: "summary" };
    const second = Object.keys(values).find(name => name !== first);
    const field = (name, locale) => ui.fields(locale).find(f => f.id === "live-compact-" + name);
    assert.equal(ui.fields().filter(f => !f.id.startsWith("live-compact-summarization")).length, 40);
    assert.equal(field(first).numeric, false);
    assert.equal(field(first).text, "");
    field(first).onEdit(" " + values[first] + " ");
    field(second).onEdit("   ");
    assert.equal(field(first).invalid, true);
    assert.equal(field(second).invalid, true);
    assert.equal(field(first).invalidLabel, "请同时填写摘要服务商 ID 和摘要模型 ID，或同时留空。");
    assert.equal(field(second, "en").invalidLabel, "Enter both summary provider and model IDs, or leave both blank.");
    await ui.save();
    assert.deepEqual(ui.writes, []);
    field(second).onEdit(" " + values[second] + " ");
    assert.equal(field(first).invalid, false);
    assert.equal(field(second).invalid, false);
    await ui.save();
    assert.deepEqual(ui.snapshot().user, values);
    field(first).onReset();
    assert.equal(field(second).text, "");
    await ui.save();
    assert.deepEqual(ui.snapshot().user, {});
    assert.deepEqual(ui.writes[1].ops, Object.keys(values).map(name => ({ op: "unset", path: [name] })));
    ui.dispose();
  });
}

test("#299 blank summary IDs remove saved overrides", async () => {
  const ui = harness({ user: { summarizationProvider: "hosted", summarizationModel: "summary" } });
  ui.face.edit("summarizationProvider", " ");
  assert.ok(ui.render().props.state.invalid);
  ui.face.edit("summarizationModel", "");
  assert.equal(ui.render().props.state.invalid, false);
  await ui.save();
  assert.deepEqual(ui.snapshot().user, {});
  ui.dispose();
});

test("forceCurrentModel is a boolean opt-in with validation and reset", async () => {
  const ui = harness();
  const field = () => ui.fields().find(entry => entry.id === "live-compact-forceCurrentModel");
  assert.equal(field().text, "");
  assert.equal(field().numeric, false);
  field().onEdit("other");
  assert.equal(field().invalid, true);
  field().onEdit("true");
  await ui.save();
  assert.equal(ui.snapshot().value.forceCurrentModel, true);
  field().onReset();
  await ui.save();
  assert.equal(ui.snapshot().value.forceCurrentModel, false);
  ui.dispose();
});

test("localCut scenario guidance follows its field in both locales", () => {
  const ui = harness();
  for (const [locale, hybrid, pure] of [
    ["zh", /可用窗口.*高频调试/, /排障.*关闭.*原文/],
    ["en", /available window.*frequent tests/, /Turn off.*detail.*investigations/],
  ]) {
    const hint = ui.nodes("p", locale).find(node => node.props.id === selectOf(ui, "localCut").props["aria-describedby"]);
    assert.match(textContent(hint), hybrid);
    assert.match(textContent(hint), pure);
  }
  ui.dispose();
});

for (const name of ["localCut", "firstStepPrefix", "precisePreview", "preciseQuery", "mixedPreview", "extendedReads", "multiDiagnostics", "queryDetails", "adaptivePreview", "sqliteZstd", "sqliteReclaim", "ingressOffload", "stageFold", "forceCurrentModel"]) {
  test(`${name} validates boolean edits, saves both values, and resets to an unset`, async () => {
    const ui = harness({ defaults: { forceCurrentModel: undefined } });
    const field = () => ui.fields().find(entry => entry.id === `live-compact-${name}`);
    assert.equal(field().text, "");
    assert.equal(field().overridden, false);
    assert.equal(field().invalid, false);
    assert.equal(field().numeric, false);
    field().onEdit("maybe");
    assert.equal(field().invalid, true);
    assert.equal(field().overridden, false);
    assert.equal(ui.render().props.state.invalid, true);
    await ui.save();
    assert.deepEqual(ui.writes, [], "invalid drafts must block mutation");
    assert.equal(field().text, "maybe");
    for (const value of [true, false]) {
      field().onEdit(String(value));
      assert.equal(field().invalid, false);
      assert.equal(field().overridden, true);
      await ui.save();
      assert.deepEqual(ui.writes.at(-1).ops, [{ op: "set", path: [name], value }]);
      assert.equal(ui.snapshot().value[name], value);
      assert.equal(field().text, String(value));
      assert.equal(field().overridden, true);
    }
    field().onReset();
    assert.equal(field().text, "");
    assert.equal(field().overridden, false);
    assert.equal(field().invalid, false);
    await ui.save();
    assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: [name] }]);
    assert.equal(Object.hasOwn(ui.snapshot().user, name), false);
    assert.equal(ui.snapshot().value[name], undefined);
    assert.equal(field().text, "");
    assert.equal(field().overridden, false);
    assert.equal(ui.render().props.state.dirty, false);
    ui.dispose();
  });
}

test("foldConservatism validates modes and positive multipliers, saves typed values, and resets", async () => {
  const ui = harness();
  const field = () => ui.fields().find(entry => entry.id === "live-compact-foldConservatism");
  assert.equal(field().text, "");
  for (const text of ["unknown", "0", "-1", "Infinity", "NaN", "true"]) {
    field().onEdit(text);
    assert.equal(field().invalid, true, text);
    assert.equal(ui.render().props.state.invalid, true, text);
    await ui.save();
    assert.deepEqual(ui.writes, [], text);
  }
  for (const value of ["auto", "light", "standard", 0.75, 2]) {
    field().onEdit(String(value));
    assert.equal(field().invalid, false);
    assert.equal(field().overridden, true);
    await ui.save();
    assert.deepEqual(ui.writes.at(-1).ops, [{ op: "set", path: ["foldConservatism"], value }]);
    assert.equal(ui.snapshot().value.foldConservatism, value);
    assert.equal(field().text, String(value));
    assert.equal(field().overridden, true);
  }
  field().onReset();
  assert.equal(field().text, "");
  assert.equal(field().overridden, false);
  assert.equal(field().invalid, false);
  await ui.save();
  assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: ["foldConservatism"] }]);
  assert.equal(ui.snapshot().value.foldConservatism, undefined);
  assert.equal(field().text, "");
  ui.dispose();
});

test("ingressMinTokens validates numeric drafts, saves zero and positive values, and resets", async () => {
  const ui = harness();
  const field = () => ui.fields().find(entry => entry.id === "live-compact-ingressMinTokens");
  assert.equal(field().text, "");
  assert.equal(field().numeric, true);
  for (const text of ["other", "Infinity"]) {
    field().onEdit(text);
    assert.equal(field().invalid, true, text);
    assert.equal(ui.render().props.state.invalid, true, text);
    await ui.save();
    assert.deepEqual(ui.writes, [], text);
  }
  for (const value of [0, 1536]) {
    field().onEdit(String(value));
    assert.equal(field().invalid, false);
    assert.equal(field().overridden, true);
    await ui.save();
    assert.deepEqual(ui.writes.at(-1).ops, [{ op: "set", path: ["ingressMinTokens"], value }]);
    assert.equal(ui.snapshot().value.ingressMinTokens, value);
    assert.equal(field().text, String(value));
    assert.equal(field().overridden, true);
  }
  field().onReset();
  assert.equal(field().text, "");
  assert.equal(field().overridden, false);
  assert.equal(field().invalid, false);
  await ui.save();
  assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: ["ingressMinTokens"] }]);
  assert.equal(ui.snapshot().value.ingressMinTokens, undefined);
  assert.equal(field().text, "");
  ui.dispose();
});

test("empty edits clear every hybrid override without converting blanks into values", async () => {
  const user = { localCut: false, firstStepPrefix: true, precisePreview: true, preciseQuery: true, ingressOffload: false, ingressMinTokens: 0,
    stageFold: false, foldConservatism: "auto", forceCurrentModel: true };
  const ui = harness({ defaults: { forceCurrentModel: undefined }, user });
  for (const name of Object.keys(user)) {
    const field = () => ui.fields().find(entry => entry.id === `live-compact-${name}`);
    assert.equal(field().overridden, true, name);
    field().onEdit("");
    assert.equal(field().text, "", name);
    assert.equal(field().overridden, false, name);
    assert.equal(field().invalid, false, name);
  }
  await ui.save();
  assert.deepEqual(ui.writes[0], { revision: 7,
    ops: Object.keys(user).map(name => ({ op: "unset", path: [name] })) });
  for (const name of Object.keys(user)) {
    assert.equal(ui.snapshot().value[name], undefined, name);
    assert.equal(ui.fields().find(entry => entry.id === `live-compact-${name}`).text, "", name);
  }
  ui.dispose();
});

test("reset re-inherits composition values without retaining user overrides", async () => {
  const base = { localCut: true, firstStepPrefix: true, precisePreview: true, preciseQuery: true, ingressOffload: false, ingressMinTokens: 512,
    stageFold: true, foldConservatism: 2 };
  const user = { localCut: false, firstStepPrefix: false, precisePreview: false, preciseQuery: false, ingressOffload: true, ingressMinTokens: 1024,
    stageFold: false, foldConservatism: "light" };
  const ui = harness({ base, user });
  for (const name of HYBRID_FIELDS) {
    const field = () => ui.fields().find(entry => entry.id === `live-compact-${name}`);
    assert.equal(field().text, String(user[name]), name);
    field().onReset();
    assert.equal(field().text, String(base[name]), name);
    assert.equal(field().overridden, false, name);
    assert.equal(field().invalid, false, name);
  }
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, HYBRID_FIELDS.map(name => ({ op: "unset", path: [name] })));
  for (const name of HYBRID_FIELDS) {
    assert.equal(ui.snapshot().value[name], base[name], name);
    assert.equal(ui.fields().find(entry => entry.id === `live-compact-${name}`).overridden, false, name);
  }
  ui.dispose();
});

function fieldOf(ui, name, locale = "zh") {
  return ui.fields(locale).find(field => field.id === `live-compact-${name}`);
}
function selectOf(ui, name, locale = "zh") {
  return ui.nodes("select", locale).find(node => node.props.id === `live-compact-${name}`);
}
function change(node, value) {
  node.props.onChange({ target: { value }, currentTarget: { closest: () => ({}) } });
}
function textContent(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node !== "object") return String(node);
  return (node.children ?? []).map(textContent).join(" ");
}

test("the leading status banner and every field are localized", () => {
  const ui = harness();
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const base = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").match(/^## v?([0-9.]+)/m)[1];
  for (const [locale, loaded, mode, ready, slim] of [
    ["zh", "已加载", /当前模式预览: 三层融合/, /GPT-6\.2\+ append-only 已就绪/, /自动 pre-slim 已开启/],
    ["en", "loaded", /Current mode preview: 3-layer fusion/, /GPT-6\.2\+ append-only ready/, /auto pre-slim enabled/],
  ]) {
    const page = ui.render("page", locale);
    assert.equal(page.children[0].props.id, "live-compact-status");
    assert.equal(page.children[0].props.role, "status");
    const banner = textContent(page.children[0]);
    assert.ok(banner.includes(`🟢 Live Compact SQLite v${version} ${loaded}`));
    assert.ok(textContent(page).includes(locale === "zh" ? `上游 v${base}` : `settings (v${base})`));
    for (const expected of [mode, ready, slim, /npx dsh-live-compact stats --review/]) assert.match(banner, expected);
    assert.match(ui.render("summary", locale), mode);
  }
  for (const field of ui.fields("en")) {
    assert.ok(field.label.length > 0);
    assert.doesNotMatch(field.label + field.hint + field.invalidLabel, /[\u3400-\u9fff]/, field.id);
  }
  ui.dispose();
});

test("native select edits update all mode previews before saving and discard restores them", () => {
  const ui = harness();
  const preview = () => ui.face.hooks.liveCompact.getSnapshot().preview;
  let notifications = 0;
  const unsubscribe = ui.face.hooks.liveCompact.subscribe(() => notifications++);
  assert.equal(preview().mode, "modeHybrid");
  change(selectOf(ui, "localCut"), "false");
  assert.equal(preview().mode, "modePenro");
  assert.match(ui.render("summary", "en"), /Pure Penro Loop/);
  change(selectOf(ui, "stageFold"), "false");
  assert.equal(preview().mode, "modeIngress");
  change(selectOf(ui, "ingressOffload"), "false");
  assert.equal(preview().mode, "modeCustom");
  change(selectOf(ui, "engineMode"), "cloud");
  change(selectOf(ui, "appendOnlyReasoningGuard"), "on");
  assert.equal(preview().engineMode, "cloud");
  assert.equal(preview().appendOnlyReasoningGuard, "on");
  assert.match(textContent(ui.render("page", "en").children[0]), /Engine mode: Cloud/);
  assert.deepEqual(ui.writes, []);
  assert.equal(notifications, 5);
  ui.face.discard();
  assert.equal(preview().mode, "modeHybrid");
  assert.equal(preview().engineMode, "auto");
  assert.equal(preview().appendOnlyReasoningGuard, "auto");
  change(selectOf(ui, "engineMode"), "local");
  assert.equal(preview().mode, "modeHybrid", "engine routing must not rewrite the three switches");
  unsubscribe();
  ui.dispose();
});

test("each boolean has three native choices and can force its inherited value explicitly", async () => {
  for (const [name, inherited] of Object.entries({ showStatusPill: true, localCut: true, firstStepPrefix: false, precisePreview: false, preciseQuery: false, ingressOffload: true, stageFold: true, forceCurrentModel: false })) {
    const ui = harness({ base: { [name]: inherited } });
    assert.deepEqual(Array.from(selectOf(ui, name).children, option => option.props.value), ["", "true", "false"], name);
    assert.equal(selectOf(ui, name).props.value, "", name);
    assert.match(textContent(selectOf(ui, name).children[0]), new RegExp(`继承 · ${inherited ? "开启" : "关闭"}`), name);
    change(selectOf(ui, name), String(inherited));
    assert.equal(fieldOf(ui, name).overridden, true, name);
    assert.equal(ui.render().props.state.dirty, true, name);
    assert.equal(ui.nodes("button").filter(node => node.props["aria-label"]?.startsWith("恢复继承")).length, 1, name);
    await ui.save();
    assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: [name], value: inherited }], name);
    assert.equal(ui.snapshot().user[name], inherited, name);
    change(selectOf(ui, name), "");
    assert.equal(fieldOf(ui, name).overridden, false, name);
    assert.equal(selectOf(ui, name).props.value, "", name);
    await ui.save();
    assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: [name] }], name);
    assert.equal(Object.hasOwn(ui.snapshot().user, name), false, name);
    assert.equal(ui.snapshot().value[name], inherited, name);
    ui.dispose();
  }
});

test("inheritance labels and previews follow composition values rather than hardcoded defaults", () => {
  const ui = harness({ base: { localCut: false, firstStepPrefix: true, ingressOffload: true, stageFold: false,
    engineMode: "cloud", appendOnlyReasoningGuard: "off", foldConservatism: 2 } });
  const preview = ui.face.hooks.liveCompact.getSnapshot().preview;
  assert.equal(preview.mode, "modeIngress");
  assert.equal(preview.engineMode, "cloud");
  assert.equal(preview.appendOnlyReasoningGuard, "off");
  const labels = { localCut: "Off", firstStepPrefix: "On", ingressOffload: "On", stageFold: "Off",
    engineMode: "Cloud cache billing", appendOnlyReasoningGuard: "Off", foldConservatism: "2" };
  for (const [name, label] of Object.entries(labels)) {
    assert.equal(selectOf(ui, name).props.value, "", name);
    assert.equal(textContent(selectOf(ui, name, "en").children[0]), "Inherit · " + label, name);
  }
  assert.equal(ui.render().props.state.dirty, false);
  ui.dispose();
});

for (const [name, choices] of Object.entries({ billingMode: ["auto", "metered", "local", "flat"], engineMode: ["auto", "cloud", "local"], appendOnlyReasoningGuard: ["auto", "on", "off"] })) {
  test(`${name} uses a native enum select and preserves explicit auto and reset`, async () => {
    const ui = harness();
    assert.deepEqual(Array.from(selectOf(ui, name).children, option => option.props.value), ["", ...choices]);
    fieldOf(ui, name).onEdit("unknown");
    assert.equal(fieldOf(ui, name).invalid, true);
    assert.equal(selectOf(ui, name).props["aria-invalid"], true);
    await ui.save();
    assert.deepEqual(ui.writes, []);
    for (const value of choices) {
      change(selectOf(ui, name), value);
      await ui.save();
      assert.deepEqual(ui.writes.at(-1).ops, [{ op: "set", path: [name], value }]);
      assert.equal(ui.snapshot().user[name], value);
      assert.equal(selectOf(ui, name).props.value, value);
    }
    change(selectOf(ui, name), "");
    await ui.save();
    assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: [name] }]);
    assert.equal(selectOf(ui, name).props.value, "");
    ui.dispose();
  });
}

test("custom fold selection exposes a positive numeric input and writes a number", async () => {
  const ui = harness();
  const customInput = () => ui.nodes("input").find(node => node.props.id === "live-compact-foldConservatism-custom");
  assert.deepEqual(Array.from(selectOf(ui, "foldConservatism").children, option => option.props.value), ["", "auto", "light", "standard", "custom"]);
  assert.equal(customInput(), undefined);
  change(selectOf(ui, "foldConservatism"), "custom");
  assert.equal(customInput().props.type, "number");
  assert.equal(customInput().props["aria-invalid"], true);
  for (const text of ["", "0", "-1", "Infinity", "NaN"]) {
    change(customInput(), text);
    assert.equal(fieldOf(ui, "foldConservatism").invalid, true, text);
    await ui.save();
    assert.deepEqual(ui.writes, [], text);
  }
  change(customInput(), "0.75");
  assert.equal(customInput().props["aria-invalid"], false);
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: ["foldConservatism"], value: 0.75 }]);
  assert.equal(customInput().props.value, "0.75");
  change(selectOf(ui, "foldConservatism"), "");
  assert.equal(customInput(), undefined);
  await ui.save();
  assert.equal(Object.hasOwn(ui.snapshot().user, "foldConservatism"), false);
  ui.dispose();
});

test("all count fields validate safe integers and their individual lower bounds inline", async () => {
  const bounds = { minTokens: 1, pointerTokens: 0, keepRounds: 1, ingressMinTokens: 0, chunkMin: 0, chunkMax: 1,
    turnEndMinGain: 0, keepRoundTokens: 0, bigGate: 1, cooldownMs: 0, headroomTokens: 0,
    retainTokens: 0, compactionRetries: 0, maxOverflowRetries: 0 };
  for (const [name, min] of Object.entries(bounds)) {
    const ui = harness();
    for (const text of ["other", "Infinity", "NaN", "-1", "1.5", "9007199254740992", ...(min === 1 ? ["0"] : [])]) {
      fieldOf(ui, name).onEdit(text);
      assert.equal(fieldOf(ui, name).invalid, true, `${name}: ${text}`);
      assert.match(fieldOf(ui, name).invalidLabel, new RegExp(String(min)));
      await ui.save();
      assert.deepEqual(ui.writes, [], `${name}: ${text}`);
    }
    fieldOf(ui, name).onEdit(String(min));
    assert.equal(fieldOf(ui, name).invalid, false, name);
    fieldOf(ui, name).onEdit(String(Number.MAX_SAFE_INTEGER));
    await ui.save();
    assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: [name], value: Number.MAX_SAFE_INTEGER }], name);
    fieldOf(ui, name).onEdit(" \t ");
    assert.equal(fieldOf(ui, name).invalid, false, name);
    await ui.save();
    assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: [name] }], name);
    ui.dispose();
  }
});

test("the compaction ratio accepts only the open interval between zero and one", async () => {
  const ui = harness();
  for (const text of ["0", "1", "-0.1", "1.1", "Infinity", "NaN", "other"]) {
    fieldOf(ui, "thresholdRatio").onEdit(text);
    assert.equal(fieldOf(ui, "thresholdRatio").invalid, true, text);
    await ui.save();
    assert.deepEqual(ui.writes, [], text);
  }
  for (const value of [0.0001, 0.5, 0.9999]) {
    fieldOf(ui, "thresholdRatio").onEdit(String(value));
    await ui.save();
    assert.equal(ui.snapshot().user.thresholdRatio, value);
  }
  ui.dispose();
});

test("preset takeover rejects garbage and empty IDs while whitespace clears the override", async () => {
  const ui = harness();
  for (const text of ["garbage", "yes", "null", "1", "{}", "[]", '[""]', '["   "]', "[true]", '["standard", 1]', '["standard"']) {
    fieldOf(ui, "takeoverPresets").onEdit(text);
    assert.equal(fieldOf(ui, "takeoverPresets").invalid, true, text);
    await ui.save();
    assert.deepEqual(ui.writes, [], text);
  }
  for (const [text, value] of [[" false ", false], ["true", true], [' ["standard", "planner"] ', ["standard", "planner"]]]) {
    fieldOf(ui, "takeoverPresets").onEdit(text);
    await ui.save();
    assert.deepEqual(ui.writes.at(-1).ops, [{ op: "set", path: ["takeoverPresets"], value }]);
  }
  fieldOf(ui, "takeoverPresets").onEdit(" \t ");
  assert.equal(fieldOf(ui, "takeoverPresets").overridden, false);
  assert.equal(fieldOf(ui, "takeoverPresets").invalid, false);
  await ui.save();
  assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: ["takeoverPresets"] }]);
  assert.equal(ui.snapshot().value.takeoverPresets, true);
  ui.dispose();
});

test("native selects, custom numeric input and reset buttons honor read-only state", async () => {
  const ui = harness({ writable: false, user: { localCut: false, foldConservatism: 2, takeoverPresets: ["one", "two"] } });
  for (const type of ["select", "input", "button"]) {
    const controls = ui.nodes(type).filter(node => node.props.type !== "search" && !node.props["aria-controls"]);
    assert.ok(controls.length > 0, type);
    assert.equal(controls.every(node => node.props.disabled), true, type);
  }
  assert.ok(!searchBox(ui).props.disabled);
  nav(ui, "archive").props.onClick();
  assert.deepEqual(visible(ui), ["archive"]);
  change(selectOf(ui, "localCut"), "true");
  await ui.save();
  assert.deepEqual(ui.writes, []);
  ui.dispose();
});

test("summary validation and overflow retry fields remain independent with accurate compatibility hints", async () => {
  const ui = harness();
  for (const locale of ["zh", "en"]) {
    assert.match(fieldOf(ui, "compactionRetries", locale).hint, /0\.2 \/ 0\.3.*0\.4.*maxOverflowRetries/);
    assert.match(fieldOf(ui, "maxOverflowRetries", locale).hint, /0\.2 \/ 0\.3.*0\.4/);
  }
  fieldOf(ui, "compactionRetries").onEdit("2");
  fieldOf(ui, "maxOverflowRetries").onEdit("5");
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [
    { op: "set", path: ["compactionRetries"], value: 2 },
    { op: "set", path: ["maxOverflowRetries"], value: 5 },
  ]);
  ui.dispose();
});

test("explicitly disabled append-only protection is labeled disabled in both locales", () => {
  const ui = harness({ user: { appendOnlyReasoningGuard: "off" } });
  for (const [locale, expected] of [["zh", /append-only 已关闭/], ["en", /append-only disabled/]]) {
    const banner = textContent(ui.render("page", locale).children[0]);
    assert.match(banner, expected);
    assert.doesNotMatch(banner, /append-only (?:ready|已就绪)/);
  }
  change(selectOf(ui, "appendOnlyReasoningGuard"), "on");
  assert.match(textContent(ui.render("page", "en").children[0]), /append-only forced on/);
  change(selectOf(ui, "appendOnlyReasoningGuard"), "auto");
  assert.match(textContent(ui.render("page", "en").children[0]), /GPT-6\.2\+ \/ Responses \/ signed thinking/);
  ui.dispose();
});

test("Penro settings accept typed presets, decimal hysteresis and reset", async () => {
  const ui = harness();
  assert.deepEqual(Array.from(selectOf(ui, "penroPreset").children, item => item.props.value),
    ["", "latest", "paper-v1", "experimental"]);
  change(selectOf(ui, "penroPreset"), "experimental");
  const multiplier = () => fieldOf(ui, "activeWorkHysteresis");
  for (const value of ["0", "-1", "Infinity", "NaN"]) {
    multiplier().onEdit(value);
    assert.equal(multiplier().invalid, true);
  }
  multiplier().onEdit("2.25");
  await ui.save();
  assert.equal(ui.snapshot().user.activeWorkHysteresis, 2.25);
  assert.equal(ui.snapshot().user.penroPreset, "experimental");
  multiplier().onReset();
  change(selectOf(ui, "penroPreset"), "");
  await ui.save();
  assert.equal(ui.snapshot().user.activeWorkHysteresis, undefined);
  assert.equal(ui.snapshot().user.penroPreset, undefined);
  ui.dispose();
});

function changeText(ui, name = "firstStepPrefix", locale = "zh") {
  const node = ui.nodes("div", locale).find(n => n.props.id === "live-compact-" + name + "-change");
  function collect(x) {
    if (typeof x === "string") return x;
    return (x?.children ?? []).map(collect).join("");
  }
  return collect(node);
}

test("bundle and component pages have one edit session and display the saved prefix separately", async () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config" });
  const row = ui.entries.get("plugins.row.config");
  assert.equal(ui.entry.key, "dsh-live-compact");
  assert.equal(row.options.key, "dsh-live-compact#compaction-spine");
  assert.equal(row.component, ui.entries.get(ui.entry.name).component);
  assert.equal(row.options.inject().hooks.liveCompact, ui.face.hooks.liveCompact);
  assert.equal(ui.fields().length, 42);
  assert.equal(new Set(ui.fields().map(f => f.id)).size, 42);
  assert.deepEqual(ui.writes, []);
  assert.equal(changeText(ui), "");
  const select = () => ui.nodes("select").find(n => n.props.id === "live-compact-firstStepPrefix");
  assert.equal(select().props.value, "");
  select().props.onChange({ target: { value: "true" } });
  assert.match(changeText(ui), /已保存.*继承.*关闭.*待保存.*开启/);
  assert.match(changeText(ui, "firstStepPrefix", "en"), /Pending.*On/);
  assert.deepEqual(ui.writes, []);
  await ui.save();
  assert.deepEqual(ui.writes[0], { revision: 7, ops: [{ op: "set", path: ["firstStepPrefix"], value: true }] });
  assert.equal(select().props.value, "true");
  assert.doesNotMatch(changeText(ui), /待保存/);
  assert.equal(row.options.inject().hooks.liveCompact.getSnapshot().firstStepPrefix.text, "true");
  select().props.onChange({ target: { value: "" } });
  assert.match(changeText(ui), /开启.*待保存.*继承/);
  await ui.save();
  assert.deepEqual(ui.writes[1], { revision: 8, ops: [{ op: "unset", path: ["firstStepPrefix"] }] });
  assert.doesNotMatch(changeText(ui), /待保存/);
  ui.dispose();
  assert.equal(ui.entries.size, 0);
  assert.equal(ui.listeners.size, 0);
});

test("a legacy component entry survives a missing bundle slot, and both depend on the form", () => {
  const old = harness({ bundleSlot: false });
  assert.deepEqual([...old.entries.keys()], ["plugins.row.config"]);
  assert.equal(old.fields().length, 42);
  old.dispose();
  const absent = harness({ served: false });
  assert.equal(absent.entries.size, 0);
  absent.dispose();
});

test("failed saves preserve the draft and discard restores explicit false over inherited true", async () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config", accept: false, base: { firstStepPrefix: true }, user: { firstStepPrefix: false } });
  assert.equal(selectOf(ui, "firstStepPrefix").props.value, "false");
  ui.fields().find(f => f.id === "live-compact-firstStepPrefix").onReset();
  await ui.save();
  assert.match(changeText(ui), /已保存.*关闭.*待保存.*继承.*开启/);
  ui.render().props.onDiscard();
  assert.doesNotMatch(changeText(ui), /待保存/);
  assert.equal(selectOf(ui, "firstStepPrefix").props.value, "false");
  ui.dispose();
});

function nav(ui, id) {
  return ui.nodes("button").find(node => node.props["aria-controls"] === "live-compact-group-" + id);
}
function visible(ui) {
  return ui.nodes("section").filter(node => node.props.id.startsWith("live-compact-group-") && !node.props.hidden).map(node => node.props.id.replace("live-compact-group-", ""));
}
function searchBox(ui) {
  return ui.nodes("input").find(node => node.props.type === "search");
}

test("the first-step control is visible by default and other sections flag invalid drafts", () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config" });
  assert.deepEqual(visible(ui), ["basic"]);
  assert.ok(ui.nodes("section")[0].children.at(-1).children.some(node => node.props.id === "live-compact-firstStepPrefix"));
  nav(ui, "archive").props.onClick();
  assert.deepEqual(visible(ui), ["archive"]);
  const archive = ui.nodes("section")[1].children.at(-1).children;
  assert.ok(archive.some(node => node.props.id === "live-compact-penroPreset"));
  assert.ok(archive.some(node => node.children[0]?.props.id === "live-compact-activeWorkHysteresis"));
  fieldOf(ui, "thresholdRatio").onEdit("2");
  assert.match(textContent(nav(ui, "summary")), /!/);
  assert.ok(ui.nodes("button").some(node => textContent(node).includes("去修正「大压缩触发比例」")));
  ui.render().props.onDiscard();
  assert.doesNotMatch(textContent(nav(ui, "summary")), /!/);
  ui.dispose();
});

test("settings preview distinguishes a pending draft, a failed save and the saved value", async () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config", accept: false });
  const banner = () => textContent(ui.render().children[0]).replace(/\s+/g, " ");
  assert.deepEqual(ui.fields().slice(0, 8).map(f => f.id.replace("live-compact-", "")),
    ["engineMode", "billingMode", "takeoverPresets", "showStatusPill", "localCut", "appendOnlyReasoningGuard", "statelessResponsesRoutes", "firstStepPrefix"]);
  assert.doesNotMatch(banner(), /首轮前缀/);
  assert.match(banner(), /入站归档 · 开启/);
  assert.doesNotMatch(banner(), /有未保存的改动/);
  ui.fields().find(f => f.id === "live-compact-ingressOffload").onEdit("false");
  assert.match(banner(), /入站归档 · 关闭/);
  assert.match(changeText(ui, "ingressOffload"), /已保存.*继承.*开启.*待保存.*关闭/);
  assert.match(banner(), /有未保存的改动/);
  await ui.save();
  assert.match(banner(), /保存失败/);
  ui.render().props.onDiscard();
  assert.match(banner(), /入站归档 · 开启/);
  ui.dispose();
});

test("groups are visible in both languages and reset controls identify their own setting", () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config", user: { firstStepPrefix: true, localCut: false } });
  for (const locale of ["zh", "en"]) {
    const groups = ui.nodes("section", locale).filter(node => node.props.id.startsWith("live-compact-group-"));
    assert.equal(groups.length, 4);
    assert.equal(new Set(groups.map(node => node.props.id)).size, 4);
    for (const group of groups) {
      const button = ui.nodes("button", locale).find(node => node.props["aria-controls"] === group.props.id);
      assert.equal(textContent(button).trim(), group.props["aria-label"]);
    }
    const resets = ui.nodes("button", locale).filter(node => node.props["aria-label"]);
    assert.equal(new Set(resets.map(node => node.props["aria-label"])).size, 2);
    assert.equal(ui.nodes("select", locale).every(node => node.props["aria-describedby"]), true);
  }
  ui.dispose();
});

test("all selection changes stay beside their controls and clear on discard", () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config", user: { engineMode: "local", foldConservatism: 1.5 } });
  for (const [name, value, expected] of [
    ["engineMode", "cloud", /纯本地.*云端缓存计费/],
    ["foldConservatism", "custom:2.5", /1\.5.*2\.5/],
    ["firstStepPrefix", "false", /继承.*关闭.*待保存.*关闭/],
  ]) {
    ui.fields().find(f => f.id === "live-compact-" + name).onEdit(value);
    assert.match(changeText(ui, name), expected);
    assert.ok(selectOf(ui, name).props["aria-describedby"].includes("live-compact-" + name + "-change"));
  }
  assert.doesNotMatch(textContent(ui.render().children[0]), /首轮前缀/);
  assert.equal(changeText(ui, "localCut"), "");
  ui.render().props.onDiscard();
  assert.equal(ui.nodes("div").filter(n => n.props.className === "lc-change").length, 0);
  ui.dispose();
});

test("giant divider and dedicated fork section cleanly separate upstream settings from SQLite fork extensions", () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config" });
  const findNode = (node, pred) => {
    if (!node || typeof node !== "object") return null;
    if (pred(node)) return node;
    for (const child of node.children ?? []) { const hit = findNode(child, pred); if (hit) return hit; }
    return null;
  };
  const collectFieldIds = (node, acc = []) => {
    if (!node || typeof node !== "object") return acc;
    if (typeof node.props?.id === "string" && node.props.id.startsWith("live-compact-") &&
        (node.type?.name === "SettingsValueField" || node.type?.name === "SettingsSelectField")) {
      acc.push(node.props.id.replace("live-compact-", ""));
    }
    for (const child of node.children ?? []) collectFieldIds(child, acc);
    return acc;
  };
  for (const locale of ["zh", "en"]) {
    const tree = ui.render("page", locale);
    const children = tree.children;
    const advIdx = children.findIndex(n => n?.props?.id === "live-compact-group-summary" || findNode(n, c => c?.props?.id === "live-compact-group-summary"));
    const divIdx = children.findIndex(n => n?.props?.id === "live-compact-fork-divider");
    const forkWrapperIdx = children.findIndex(n => Boolean(findNode(n, c => c?.props?.id === "live-compact-fork-section")));
    assert.ok(advIdx >= 0 && divIdx > advIdx && forkWrapperIdx > divIdx, `${locale}: divider must sit between upstream advanced groups and fork section`);
    assert.equal(children[divIdx].props.role, "separator");
    const forkSection = findNode(children[forkWrapperIdx], c => c?.props?.id === "live-compact-fork-section");
    assert.ok(findNode(forkSection, c => c?.type?.name === "CapacityStatus"), `${locale}: CapacityStatus belongs in fork section`);
    assert.deepEqual(collectFieldIds(forkSection), ["shadowMaxMiB", "sqliteZstd", "sqliteReclaim", "precisePreview", "preciseQuery", "mixedPreview", "extendedReads", "multiDiagnostics", "queryDetails", "adaptivePreview"]);
    const allIds = ui.fields(locale).map(f => f.id.replace("live-compact-", ""));
    assert.deepEqual(allIds.slice(-10), ["shadowMaxMiB", "sqliteZstd", "sqliteReclaim", "precisePreview", "preciseQuery", "mixedPreview", "extendedReads", "multiDiagnostics", "queryDetails", "adaptivePreview"]);
    const upstreamIds = allIds.slice(0, -10);
    for (const forkKey of ["shadowMaxMiB", "sqliteZstd", "sqliteReclaim", "precisePreview", "preciseQuery", "mixedPreview", "extendedReads", "multiDiagnostics", "queryDetails", "adaptivePreview"]) {
      assert.equal(upstreamIds.includes(forkKey), false, `${locale}: ${forkKey} must not appear in upstream section`);
    }
  }
  // Toggling fork switches updates live pills in the fork section without polluting the upstream status banner.
  const forkBanner = () => textContent(findNode(ui.render(), c => c?.props?.id === "live-compact-fork-section")).replace(/\s+/g, " ");
  const upstreamBanner = () => textContent(ui.render().children[0]).replace(/\s+/g, " ");
  assert.match(forkBanner(), /精准入站预览 · 关闭/);
  assert.match(forkBanner(), /长行按列回读 · 关闭/);
  ui.fields().find(f => f.id === "live-compact-precisePreview").onEdit("true");
  assert.match(forkBanner(), /精准入站预览 · 开启/);
  assert.doesNotMatch(upstreamBanner(), /精准入站预览/);
  ui.dispose();
});

test("bilingual search spans sections and never drops or commits a hidden draft", async () => {
  const ui = harness();
  nav(ui, "limits").props.onClick();
  fieldOf(ui, "minTokens").onEdit("12345");
  assert.match(textContent(nav(ui, "limits")), /•/);
  change(searchBox(ui), "精准入站预览");
  assert.deepEqual(ui.fields().map(f => f.id), ["live-compact-precisePreview"]);
  change(searchBox(ui), "  PREFIX  ");
  assert.deepEqual(visible(ui), ["basic"]);
  assert.deepEqual(ui.fields().map(f => f.id), ["live-compact-firstStepPrefix"]);
  for (const query of ["前缀缓存优化", "首轮前缀优化", "大压缩前缀复用", "compactPrefix",
                       "First-step prefix optimization", "Reuse prefix after compaction"]) {
    change(searchBox(ui), query);
    assert.deepEqual(ui.fields().map(f => f.id), ["live-compact-firstStepPrefix"]);
  }
  change(searchBox(ui), "折叠");
  assert.deepEqual(visible(ui), ["archive"]);
  change(searchBox(ui), "cut threshold");
  assert.ok(fieldOf(ui, "minTokens"));
  change(searchBox(ui), "tokens");
  assert.deepEqual(visible(ui), ["archive", "limits", "summary"]);
  change(searchBox(ui), "noSuchSetting");
  assert.deepEqual(visible(ui), []);
  assert.ok(ui.nodes("div").some(node => node.props.role === "status" && textContent(node).includes("没有找到")));
  searchBox(ui).props.onKeyDown({ key: "Escape" });
  assert.deepEqual(visible(ui), ["limits"]);
  assert.equal(fieldOf(ui, "minTokens").text, "12345");
  change(searchBox(ui), "ratio");
  fieldOf(ui, "thresholdRatio").onEdit("0");
  nav(ui, "archive").props.onClick();
  assert.equal(searchBox(ui).props.value, "");
  assert.deepEqual(visible(ui), ["archive"]);
  assert.match(textContent(nav(ui, "summary")), /!/);
  await ui.save();
  assert.deepEqual(ui.writes, []);
  ui.nodes("button").find(node => textContent(node) === "放弃更改").props.onClick();
  assert.equal(ui.render().props.state.invalid, false);
  assert.equal(ui.render().props.state.dirty, false);
  ui.dispose();
});

const routesKey = "statelessResponsesRoutes";
const routeId = "live-compact-" + routesKey;
function routeEditor(ui) {
  const event = { currentTarget: { closest: () => ({}) } };
  const button = id => ui.nodes("button").find(n => n.props.id === id);
  return {
    field: () => fieldOf(ui, routesKey),
    toggle: () => button(routeId).props.onClick(),
    header: () => button(routeId),
    add: () => button(routeId + "-add").props.onClick(event),
    input: (i, key) => ui.nodes("input").find(n => n.props.id === routeId + "-" + i + "-" + key),
    remove: i => ui.nodes("button").find(n => n.props["aria-label"] === "移除路由 " + (i + 1)).props.onClick(event),
  };
}

test("advanced Responses routes start collapsed, empty and untouched, including after add/remove", async () => {
  const ui = harness();
  const routes = routeEditor(ui);
  assert.equal(routes.header().props["aria-expanded"], false);
  assert.match(textContent(routes.header()), /无状态 Responses 路由.*高级.*未配置/);
  assert.equal(routes.field().text, "");
  routes.toggle();
  assert.equal(routes.header().props["aria-expanded"], true);
  assert.equal(routes.input(0, "provider"), undefined);
  assert.equal(ui.render().props.state.dirty, false);
  routes.add();
  assert.equal(routes.input(0, "provider").props.value, "");
  assert.equal(routes.input(0, "model").props.value, "");
  assert.equal(routes.field().invalid, true);
  routes.remove(0);
  assert.equal(ui.render().props.state.dirty, false);
  change(selectOf(ui, "localCut"), "false");
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: ["localCut"], value: false }]);
  ui.dispose();
});

test("exact route pairs preserve case and model paths in one shared draft and save", async () => {
  const ui = harness({ selectedSlot: "plugins.bundle.config" });
  const routes = routeEditor(ui);
  change(searchBox(ui), "  STATELESSRESPONSESROUTES ");
  assert.equal(routes.header().props["aria-expanded"], true);
  assert.deepEqual(ui.fields().map(field => field.id), [routeId]);
  routes.add();
  change(routes.input(0, "provider"), " Bridge-A  ");
  change(routes.input(0, "model"), " org/project/gpt-6.3 ");
  routes.add();
  change(routes.input(1, "provider"), "bridge-a");
  change(routes.input(1, "model"), "org/project/gpt-6.3");
  assert.equal(routes.field().invalid, false);
  assert.match(textContent(routes.header()), /待保存 2 条/);
  const other = ui.entries.get("plugins.row.config").options.inject().hooks.liveCompact;
  assert.equal(other.getSnapshot()[routesKey].text, routes.field().text);
  nav(ui, "summary").props.onClick();
  await ui.save();
  const pairs = [{ provider: "Bridge-A", model: "org/project/gpt-6.3" }, { provider: "bridge-a", model: "org/project/gpt-6.3" }];
  assert.deepEqual(ui.writes, [{ revision: 7, ops: [{ op: "set", path: [routesKey], value: pairs }] }]);
  change(searchBox(ui), "无状态");
  assert.match(textContent(routes.header()), /已配置 2 条/);
  assert.equal(routes.input(0, "provider").props.value, "Bridge-A");
  routes.remove(0);
  assert.equal(routes.input(0, "provider").props.value, "bridge-a");
  routes.remove(0);
  await ui.save();
  assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: [routesKey] }]);
  ui.dispose();
});

test("invalid, wildcard, duplicate or incomplete routes block all saves even when collapsed", async () => {
  const ui = harness();
  const routes = routeEditor(ui);
  for (const input of ["null", "bad JSON", "{}", "[null]", "[{}]", '[{"provider":false,"model":"m"}]',
    '[{"provider":"x","model":"m","other":true}]']) {
    routes.field().onEdit(input);
    assert.equal(routes.field().invalid, true, input);
    await ui.save();
  }
  ui.face.discard();
  routes.toggle();
  routes.add();
  change(routes.input(0, "provider"), "bridge");
  assert.equal(routes.input(0, "provider").props["aria-invalid"], false);
  for (const value of [" ", "*", "gpt-?", "project/*"]) {
    change(routes.input(0, "model"), value);
    assert.equal(routes.input(0, "model").props["aria-invalid"], true);
    assert.equal(routes.field().invalid, true);
    await ui.save();
  }
  change(routes.input(0, "model"), "project/gpt-6.3");
  routes.add();
  change(routes.input(1, "provider"), " bridge ");
  change(routes.input(1, "model"), "project/gpt-6.3");
  assert.ok(ui.nodes("p").some(n => n.props.role === "alert" && textContent(n).includes("已在列表中")));
  assert.equal(routes.input(1, "provider").props["aria-invalid"], true);
  routes.toggle();
  nav(ui, "archive").props.onClick();
  change(selectOf(ui, "stageFold"), "false");
  assert.match(textContent(nav(ui, "basic")), /!/);
  await ui.save();
  assert.deepEqual(ui.writes, []);
  ui.nodes("button").find(n => n.props.className === "lc-link lc-error")
    .props.onClick({ currentTarget: { closest: () => ({ parentElement: {} }) } });
  assert.deepEqual(visible(ui), ["basic"]);
  assert.equal(routes.header().props["aria-expanded"], true);
  change(routes.input(1, "provider"), "bridge2");
  assert.equal(ui.render().props.state.invalid, false);
  ui.face.discard();
  assert.equal(routes.input(0, "provider"), undefined);
  assert.equal(ui.render().props.state.dirty, false);
  ui.dispose();
});

test("removing inherited routes masks the base with [] until restore inheritance unsets the field", async () => {
  const base = { [routesKey]: [{ provider: "primary", model: "org/gpt-6.3" }] };
  const ui = harness({ base });
  const routes = routeEditor(ui);
  assert.match(textContent(routes.header()), /继承 1 条/);
  routes.toggle();
  assert.equal(routes.input(0, "provider").props.value, "primary");
  routes.add();
  routes.remove(1);
  assert.equal(ui.render().props.state.dirty, false);
  routes.remove(0);
  assert.equal(routes.input(0, "provider"), undefined);
  assert.equal(routes.field().invalid, false);
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: [routesKey], value: [] }]);
  assert.match(textContent(routes.header()), /已清空/);
  routes.field().onReset();
  assert.equal(routes.input(0, "model").props.value, "org/gpt-6.3");
  await ui.save();
  assert.deepEqual(ui.writes[1].ops, [{ op: "unset", path: [routesKey] }]);
  assert.equal(routes.field().overridden, false);
  assert.equal(base[routesKey].length, 1);
  ui.dispose();
});

test("non-auto guard modes explain the inactive list without changing the guard or losing rejected edits", async () => {
  const ui = harness({ accept: false, base: { appendOnlyReasoningGuard: "on" } });
  const routes = routeEditor(ui);
  routes.toggle();
  routes.add();
  change(routes.input(0, "provider"), "my-bridge");
  change(routes.input(0, "model"), "m");
  assert.ok(ui.nodes("p").some(n => /强制开启.*自动/.test(textContent(n))));
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: [routesKey], value: [{ provider: "my-bridge", model: "m" }] }]);
  assert.equal(ui.render().props.state.failed, true);
  assert.equal(routes.input(0, "model").props.value, "m");
  change(selectOf(ui, "appendOnlyReasoningGuard"), "off");
  assert.ok(ui.nodes("p", "en").some(n => /Off.*Auto mode/.test(textContent(n))));
  change(selectOf(ui, "appendOnlyReasoningGuard"), "auto");
  assert.ok(!ui.nodes("p", "en").some(n => /guard is set/.test(textContent(n))));
  assert.equal(routes.input(0, "model").props.value, "m");
  ui.dispose();
});

test("read-only route rows are inspectable and a saved empty override survives unrelated edits", async () => {
  const ui = harness({ writable: false, user: { [routesKey]: [{ provider: "visible", model: "m" }] } });
  const routes = routeEditor(ui);
  routes.toggle();
  assert.equal(routes.input(0, "provider").props.value, "visible");
  assert.equal(routes.input(0, "model").props.disabled, true);
  for (const node of ui.nodes("button").filter(n => n.props.id === routeId + "-add" || /路由/.test(n.props["aria-label"]))) {
    assert.equal(node.props.disabled, true);
  }
  ui.dispose();
  const empty = harness({ user: { [routesKey]: [] } });
  const list = routeEditor(empty);
  list.toggle();
  list.add();
  list.remove(0);
  change(selectOf(empty, "showStatusPill"), "false");
  await empty.save();
  assert.deepEqual(empty.writes[0].ops, [{ op: "set", path: ["showStatusPill"], value: false }]);
  assert.equal(list.field().overridden, true);
  empty.dispose();
});

test("preset rows preserve custom IDs, reject incomplete lists and save a typed selection", async () => {
  const ui = harness({ base: { takeoverPresets: ["custom-agent"] } });
  const select = () => selectOf(ui, "takeoverPresets");
  const row = i => ui.nodes("input").find(node => node.props.id === "live-compact-takeoverPresets-" + i);
  const event = { currentTarget: { closest: () => ({}) } };
  assert.deepEqual(Array.from(select().children, option => option.props.value), ["", "true", "false", "list"]);
  assert.match(textContent(select().children[0]), /继承.*custom-agent/);
  change(select(), "list");
  assert.equal(row(0).props.value, "custom-agent");
  ui.nodes("button").find(n => textContent(n).includes("添加预设")).props.onClick(event);
  assert.equal(row(1).props["aria-invalid"], true);
  assert.match(textContent(nav(ui, "basic")), /!/);
  await ui.save();
  assert.deepEqual(ui.writes, []);
  change(row(1), "  planner  ");
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: ["takeoverPresets"], value: ["custom-agent", "planner"] }]);
  ui.nodes("button").find(n => n.props["aria-label"] === "移除预设 1").props.onClick(event);
  assert.equal(row(0).props.value, "planner");
  assert.equal(row(1), undefined);
  await ui.save();
  assert.deepEqual(Array.from(ui.snapshot().user.takeoverPresets), ["planner"]);
  change(select(), "");
  await ui.save();
  assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: ["takeoverPresets"] }]);
  assert.equal(select().props.value, "");
  ui.dispose();
});

test("preset suggestions use the optional DSH roster, with an editable fallback", async () => {
  let reads = 0;
  const ui = harness({ roster: async () => {
    reads++;
    return { ok: true, value: { presets: [
      { id: "standard", name: "Standard" }, { id: "broken", broken: "missing" }, { id: "local" },
    ] } };
  } });
  assert.equal(reads, 0);
  const presets = await ui.face.loadPresets();
  assert.deepEqual(Array.from(presets, entry => entry.id), ["standard", "local"]);
  assert.equal(reads, 1);
  assert.deepEqual(ui.writes, []);
  ui.dispose();
  for (const roster of [undefined, async () => ({ ok: false }), async () => { throw Error("offline"); }]) {
    const fallback = harness({ roster, user: { takeoverPresets: ["custom"] } });
    assert.equal((await fallback.face.loadPresets()).length, 0);
    assert.equal(selectOf(fallback, "takeoverPresets").props.value, "list");
    assert.equal(fallback.nodes("input").find(n => n.props.id?.endsWith("Presets-0")).props.value, "custom");
    assert.deepEqual(fallback.writes, []);
    fallback.dispose();
  }
});

test("legacy aliases and empty preset lists stay untouched until explicitly edited", async () => {
  const ui = harness({ user: { takeoverPresets: [], penroPreset: "vnext" } });
  assert.equal(selectOf(ui, "takeoverPresets").props.value, "false");
  assert.equal(selectOf(ui, "penroPreset").props.value, "latest");
  await ui.save();
  assert.deepEqual(ui.writes, []);
  change(selectOf(ui, "localCut"), "false");
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: ["localCut"], value: false }]);
  assert.equal(ui.snapshot().user.penroPreset, "vnext");
  assert.deepEqual(ui.snapshot().user.takeoverPresets, []);
  ui.dispose();
});

test("building the dock preserves bundle line endings and blank lines", async (t) => {
  const fixture = [
    '    const packageVersion = "10.4.9", upstreamVersion = "1.3.7";', "    // BEGIN GENERATED DOCK — npm run build:client",
    "    first", "", "    last", "    // END GENERATED DOCK", "after", "",
  ];
  const root = mkdtempSync(join(tmpdir(), "dock-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "client"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "10.4.9" }));
  writeFileSync(join(root, "CHANGELOG.md"), "## v1.3.7 (fixture)\n");
  const build = join(root, "client/build.mjs");
  copyFileSync(new URL("../client/build.mjs", import.meta.url), build);
  const target = join(root, "client.js");
  let run = 0;
  for (const eol of ["\n", "\r\n"]) {
    for (const sourceEol of ["\n", "\r\n"]) {
      const expected = fixture.join(eol);
      writeFileSync(target, expected.replace("    first", "    stale").replace("10.4.9", "10.4.1").replace("1.3.7", "1.3.0"));
      writeFileSync(join(root, "client/live-compact-dock.js"), ["first", "", "last", ""].join(sourceEol));
      for (let i = 0; i < 2; i++) {
        await import(pathToFileURL(build).href + "?run=" + ++run);
        assert.equal(readFileSync(target, "utf8"), expected);
      }
    }
  }
});

test("a compact-only trial setting appears as inherited without saving a second toggle", async () => {
  const ui = harness({ user: { compactPrefix: true } });
  const field = () => selectOf(ui, "firstStepPrefix");
  assert.equal(field().props.value, "");
  assert.match(textContent(field().children[0]), /继承 · 开启/);
  assert.deepEqual(ui.writes, []);
  change(field(), "false");
  await ui.save();
  assert.deepEqual(ui.writes[0].ops, [{ op: "set", path: ["firstStepPrefix"], value: false }]);
  ui.dispose();
  const forced = harness({ user: { compactPrefix: true }, base: { firstStepPrefix: false } });
  assert.match(textContent(selectOf(forced, "firstStepPrefix").children[0]), /继承 · 关闭/);
  forced.dispose();
});
