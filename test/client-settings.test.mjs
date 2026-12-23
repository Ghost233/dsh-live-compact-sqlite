import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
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

function harness({ writable = true, accept = true, defaults: defaultOverrides = {}, base = {}, user = {} } = {}) {
  // Hybrid fields have no schema default: a fresh Host snapshot leaves them undefined.
  const defaults = { takeoverPresets: true, forceCurrentModel: false, minTokens: 20000, pointerTokens: 40000, keepRounds: 3,
    chunkMin: 1000, chunkMax: 32000, keepRoundTokens: 32000, bigGate: 650000,
    cooldownMs: 0, thresholdRatio: 0.8, headroomTokens: 65536, retainTokens: 8192, compactionRetries: 0,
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
  let bundle;
  let entry;
  let Page;
  const dictionaries = {};
  const ctx = {
    configForms: {
      get: (ns) => { assert.equal(ns, "compaction-spine"); return scope; },
      whileServed: (names, register) => { assert.deepEqual(Array.from(names), ["compaction-spine"]); return register(new Set(names)); },
    },
    locale: {
      bind: (ns) => (key) => dictionaries[ns]?.zh[key] ?? key,
      register: (ns, dict) => { dictionaries[ns] = dict; return () => {}; },
    },
    effect: (run) => { effects.push(run()); },
    slots: {
      inject: (name, register) => { assert.equal(name, "plugins.row.config"); return register(); },
      register: (options, component) => { entry = options; Page = component; return () => {}; },
    },
  };
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }) };
  const window = { __ModuleLoader__: { load: ({ factory }) => {
    bundle = factory((name) => {
      if (name === "react") return React;
      assert.equal(name, "@deepseek-ai/dsh-client-ui-primitives");
      return primitives;
    });
  } } };
  vm.runInNewContext(readFileSync(new URL("../client.js", import.meta.url), "utf8"), { window });
  bundle.apply(ctx);
  const face = entry.inject();
  const render = (view = "page", locale = "zh") => Page({ ...face, view,
    t: (key) => dictionaries.liveCompact[locale][key] ?? key,
    useLiveCompact: (select) => select(face.hooks.liveCompact.getSnapshot()) });
  const fields = () => {
    const result = [];
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (node.type === SettingsValueField) result.push(node.props);
      for (const child of node.children ?? []) walk(child);
    }
    walk(render());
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
  return { entry, render, fields, face, writes, save, snapshot: () => snapshot,
    dispose: () => { for (const dispose of effects.reverse()) dispose(); }, listeners };
}

test("native slot exposes takeover, common and advanced fields", () => {
  const ui = harness();
  assert.equal(ui.entry.key, "dsh-live-compact#compaction-spine");
  assert.equal(ui.fields().length, 21);
  const floor = ui.fields().find(field => field.id === "live-compact-turnEndMinGain");
  assert.equal(floor.numeric, true);
  assert.equal(floor.text, "");
  for (const name of ["firstStepPrefix", "ingressOffload", "ingressMinTokens", "stageFold", "foldConservatism"]) {
    assert.ok(ui.fields().some(field => field.id === "live-compact-" + name), name);
  }
  assert.equal(ui.fields().find(field => field.id === "live-compact-firstStepPrefix").label, "首轮前缀优化");
  assert.equal(ui.fields()[0].text, "true");
  assert.equal(ui.fields()[0].disabled, false);
  assert.equal(typeof ui.render("summary"), "string");
  ui.dispose();
});

const HYBRID_FIELDS = ["localCut", "firstStepPrefix", "ingressOffload", "ingressMinTokens", "stageFold", "foldConservatism"];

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
    assert.equal(ui.fields().find(entry => entry.id === `live-compact-${name}`).hint, "留空默认 true；可填 true / false");
  }
  assert.equal(ui.fields().find(entry => entry.id === "live-compact-firstStepPrefix").hint,
    "留空默认 false；可填 true / false");
  assert.equal(ui.fields().find(entry => entry.id === "live-compact-foldConservatism").hint,
    "留空默认 auto；可填 auto / light / standard 或正数倍率");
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
    ui.fields()[2].onEdit(text);
    assert.equal(ui.fields()[2].text, text);
  }
  assert.equal(ui.face.hooks.liveCompact.getSnapshot().dirty, true);
  assert.equal(ui.writes.length, 0, "typing must not write settings");
  ui.dispose();
});

test("discard drops the draft and reset stages an unset", async () => {
  const ui = harness();
  ui.fields()[2].onEdit("25000");
  ui.render().props.onDiscard();
  assert.equal(ui.fields()[2].text, "20000");
  ui.fields()[2].onEdit("25000");
  await ui.save();
  ui.fields()[2].onReset();
  await ui.save();
  assert.deepEqual(ui.writes.at(-1).ops, [{ op: "unset", path: ["minTokens"] }]);
  assert.equal(ui.snapshot().value.minTokens, 20000);
  ui.dispose();
});

test("save writes numeric ops at the starting revision and refreshes the page", async () => {
  const ui = harness();
  ui.fields()[2].onEdit("25000");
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
  assert.equal(ui.fields()[2].text, "25000");
  ui.dispose();
});

test("host refusal preserves drafts and exposes save failure", async () => {
  const ui = harness({ accept: false });
  ui.fields()[2].onEdit("25000");
  await ui.save();
  assert.equal(ui.render().props.state.failed, true);
  assert.equal(ui.fields()[2].text, "25000");
  ui.dispose();
});

test("preset takeover field stages a JSON allowlist", async () => {
  const ui = harness();
  assert.equal(ui.fields()[0].text, "true");
  ui.fields()[0].onEdit('["standard"]');
  assert.equal(ui.fields()[0].text, '["standard"]');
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

test("forceCurrentModel is a boolean opt-in with validation and reset", async () => {
  const ui = harness();
  const field = () => ui.fields().find(entry => entry.id === "live-compact-forceCurrentModel");
  assert.equal(field().text, "false");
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
    ["zh", /默认 true.*前端 UI.*20K/, /设为 false.*架构重构.*排障/],
    ["en", /Default true.*UI\/test loops/, /Set false.*architectural refactors.*investigations/],
  ]) {
    const { children } = ui.render("page", locale);
    const index = children.findIndex(node => node.props.id === "live-compact-localCut");
    assert.ok(index >= 0);
    const hint = children[index + 1];
    assert.equal(hint.type, "p");
    assert.match(hint.children[0], hybrid);
    assert.match(hint.children[0], pure);
    assert.equal(children[index + 2].props.id, "live-compact-minTokens");
  }
  ui.dispose();
});

for (const name of ["localCut", "firstStepPrefix", "ingressOffload", "stageFold", "forceCurrentModel"]) {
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
  const user = { localCut: false, firstStepPrefix: true, ingressOffload: false, ingressMinTokens: 0,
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
  const base = { localCut: true, firstStepPrefix: true, ingressOffload: false, ingressMinTokens: 512,
    stageFold: true, foldConservatism: 2 };
  const user = { localCut: false, firstStepPrefix: false, ingressOffload: true, ingressMinTokens: 1024,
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
