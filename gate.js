import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { contextProperty, entryOf, loadBase, rootContext, STOCK_ENGINE as STOCK } from "./adapter.js";
import { bindShadowCapacity, configSnapshot, engineConfig, finite, normalizeRetryConfig, peerConfig, stockRetryKeys } from "./settings.js";
import { peerEngineProfile, presetEngineAdapters, profileAcceptsTakeover } from "./summary-profile.js";

const OURS = "dsh-live-compact";
const PRESET_IDS = new Set(["standard", "ptc", "minimal", "cordis", "preset-standard", "preset-ptc", "preset-minimal", "preset-cordis"]);
const COMPETING_COMPRESSORS = new Set(["bili-native", "billion-context", "dsh-compaction-weave", "dsh-lcm", "penro-loop"]);
const COMPETING_FIBER_STATES = new Set([1, 2]); // Cordis 4.1: LOADING=1, ACTIVE=2.
const standDownNotices = new WeakMap();
export const GATE_SERVICE = "liveCompactPresetGate";
let stockSchema;
try { stockSchema = (await loadBase()).BasicCompactionEngine?.Config; } catch {}
export const PRESET_ENGINE_CONFIG = Object.freeze(engineConfig({}, process.env, stockSchema));
export const ENGINE_GENERATION_KEY = Symbol.for("dsh-live-compact.engine-generation");
export const ENGINE_GENERATION = Symbol("dsh-live-compact.engine-generation");

const PRESET_WRAPPER_KEY = Symbol.for("dsh-live-compact.preset-entry-wrapper");
const ORIGINAL_PRESET_ENTRY_KEY = Symbol.for("dsh-live-compact.preset-original-entry");
const presetOriginalEntries = new WeakMap();
const pinnedTrees = new WeakMap();
const scanContext = new AsyncLocalStorage();

function currentLoaderEntry(entry) {
  return Boolean(entry && entry.parent?.tree?.store?.[entry.options?.id] === entry);
}

// Root HMR counts fibers by exported callback identity, but cannot see PresetTree entries.
function wrapPresetModule(moduleNamespace, loader) {
  const Base = loader.unwrapExports(moduleNamespace);
  if (typeof Base !== "function" || !isCurrentEngine(Base) || Base[PRESET_WRAPPER_KEY]) return moduleNamespace;
  class PresetCompactionEntry extends Base {
    constructor(ctx, config) {
      const entry = entryOf(ctx.fiber, ctx);
      const stock = entry && presetOriginalEntries.get(entry.options);
      if (stock && !entry[ORIGINAL_PRESET_ENTRY_KEY]) {
        entry[ORIGINAL_PRESET_ENTRY_KEY] = { stock };
      }
      return super(ctx, config);
    }
  }
  PresetCompactionEntry[PRESET_WRAPPER_KEY] = true;
  Object.defineProperty(PresetCompactionEntry, "name", { value: `${Base.name || "LiveCompactEntry"}Preset` });
  return { default: PresetCompactionEntry };
}

function countActiveOurs(list) {
  let count = 0;
  for (const item of Array.isArray(list) ? list : []) {
    if (item && typeof item === "object" && item.disabled !== true && item.name === OURS) count += 1;
  }
  return count;
}

function pinPresetTreeImport(tree, expectedCount) {
  if (!tree || expectedCount <= 0) return;
  let state = pinnedTrees.get(tree);
  if (state) {
    state.remaining += expectedCount;
    return;
  }
  const descriptor = Object.getOwnPropertyDescriptor(tree, "import");
  const original = tree.import;
  const unpin = () => {
    if (pinnedTrees.get(tree) !== state) return;
    pinnedTrees.delete(tree);
    if (tree.import === pinned) {
      if (descriptor) Object.defineProperty(tree, "import", descriptor);
      else delete tree.import;
    }
  };
  const pinned = async function (name, stack) {
    const shouldWrap = name === OURS && state.remaining > 0;
    if (shouldWrap && --state.remaining <= 0) unpin();
    const ns = await original.call(this, name, stack);
    return shouldWrap ? wrapPresetModule(ns, this.ctx.loader) : ns;
  };
  state = { remaining: expectedCount };
  pinnedTrees.set(tree, state);
  tree.import = pinned;
  setImmediate(unpin).unref?.();
}

export function isCurrentEngine(value) {
  return value?.[ENGINE_GENERATION_KEY] === ENGINE_GENERATION;
}

/**
 * Return the exact active compressor runtimes that own the session when they
 * are loading or active. Cordis keeps one runtime per plugin callback and
 * exposes every live fiber through `ctx.registry.values()`; a package on disk
 * or a failed/unloading fiber is not an active compressor.
 */
export function activeCompactionPeers(ctx) {
  const peers = [];
  if (process.env.SPINE_STAND_DOWN === "1") peers.push("SPINE_STAND_DOWN");
  const registry = contextProperty(ctx, "registry");
  if (!registry || typeof registry.values !== "function") return peers;
  try {
    for (const runtime of registry.values()) {
      const name = runtime?.name;
      if (!COMPETING_COMPRESSORS.has(name)) continue;
      const active = [...(runtime?.fibers || [])].some((fiber) => COMPETING_FIBER_STATES.has(fiber?.state));
      if (active && !peers.includes(name)) peers.push(name);
    }
  } catch {
    // Cordis 4.1 always exposes an iterable registry. If an older/partial host
    // cannot enumerate it, preserve the single-plugin path and do not guess a
    // competing package from installation state.
  }
  return peers;
}

export function compactionStandDown(ctx) {
  return activeCompactionPeers(ctx).length > 0;
}

export function warnCompactionStandDown(ctx, logger = contextProperty(ctx, "logger")) {
  const peers = activeCompactionPeers(ctx);
  if (!peers.length) return peers;
  const root = rootContext(ctx);
  const key = peers.join(",");
  if (root && standDownNotices.get(root) === key) return peers;
  if (root) standDownNotices.set(root, key);
  logger?.warn?.(peers[0] === "SPINE_STAND_DOWN"
    ? peers.length === 1
      ? "spine: SPINE_STAND_DOWN=1，但未检测到活跃对端；本插件保持让位，请确认 owner 配置。"
      : `spine: SPINE_STAND_DOWN=1，已有压缩插件接管（${peers.slice(1).join(", ")}），本插件不切、不改预设。`
    : `spine: 已有压缩插件接管（${peers.join(", ")}），本插件不切、不改预设。`);
  return peers;
}

const require = createRequire(import.meta.url);

export function packageLoadable(load = (name) => require(name)) {
  try {
    load(OURS);
    return true;
  } catch (error) {
    // The shell uses top-level await so a failed engine does not fail this package.
    // require() refuses that shape even when import() can load it.
    if (error?.code !== "ERR_REQUIRE_ASYNC_MODULE" && error?.code !== "ERR_REQUIRE_ESM") return false;
    try {
      require.resolve(OURS);
      return true;
    } catch {
      return false;
    }
  }
}

function isPreset(node) {
  if (!node || typeof node !== "object") return false;
  if (PRESET_IDS.has(node.id)) return true;
  const config = node.config && typeof node.config === "object" && !Array.isArray(node.config) ? node.config : null;
  if (PRESET_IDS.has(config?.id)) return true;
  if (typeof node.id !== "string") return false;
  return ((node.id.startsWith("preset-") || node.name === "@deepseek-ai/dsh-agent-preset") && Array.isArray(config?.plugins))
    || (Array.isArray(node.plugins) && !("name" in node));
}

function takeoverSelected(config, entry, selector) {
  if (typeof selector === "boolean") return selector;
  if (!Array.isArray(selector)) return Boolean(selector);
  if (Array.isArray(config)) {
    return [entry?.presetId, ...(entry?.presetIds ?? [])].some(id => selector.includes(id));
  }
  const ids = [
    config?.id,
    config?.config?.id,
    entry?.id,
    entry?.presetId,
    ...(Array.isArray(entry?.presetIds) ? entry.presetIds : []),
    entry?.options?.id,
  ].filter((id) => typeof id === "string");
  return ids.some((id) => selector.includes(id));
}

function outerPresetIds(fiber) {
  const seen = new Set();
  const queue = [];
  const found = [];
  const push = (value) => {
    if (value && (typeof value === "object" || typeof value === "function") && !seen.has(value)) queue.push(value);
  };
  try { push(fiber?.parent); } catch {}
  try { push(fiber?.fiber?.parent); } catch {}
  while (queue.length) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    let ids = [];
    try {
      const entryOptions = contextProperty(contextProperty(current, "entry"), "options");
      const fiberOptions = contextProperty(entryOf(contextProperty(current, "fiber")), "options");
      ids = [
        contextProperty(entryOptions, "id"),
        contextProperty(fiberOptions, "id"),
        contextProperty(contextProperty(current, "config"), "id"),
        contextProperty(current, "id"),
      ];
    } catch {}
    const candidate = ids.find((id) => typeof id === "string" && id.length > 0);
    if (candidate && !found.includes(candidate)) found.push(candidate);
    try { push(current.parent); } catch {}
    try { push(current.fiber); } catch {}
    try { push(current.parent?.fiber); } catch {}
    try { push(current.fiber?.parent); } catch {}
  }
  return found;
}

function withEngineConfig(entry, rootConfig, patch = false, peer = false) {
  const snapshot = entry.config && typeof entry.config === "object" && !Array.isArray(entry.config) ? configSnapshot(entry.config) : {};
  const previous = peer ? peerConfig(snapshot, stockSchema) : snapshot;
  if (patch) {
    const compatible = normalizeRetryConfig(previous, stockSchema);
    // A later include patch may replace a gate-generated config wholesale.
    // An explicit value (including the old default) must reset its provenance.
    if (previous.headroomTokens != null) compatible.implicitHeadroomTokens = false;
    return compatible;
  }
  const { takeoverPresets: _takeover, ...root } = configSnapshot(rootConfig);
  const merged = { ...root, ...previous };
  // 较高优先级显式选择 retention 模式时，移除继承的互斥字段。
  if (previous.retainRatio !== undefined && previous.retainTokens === undefined) delete merged.retainTokens;
  if (previous.retainTokens !== undefined && previous.retainRatio === undefined) delete merged.retainRatio;
  const compatible = normalizeRetryConfig(merged, stockSchema);
  const headroom = previous.headroomTokens != null ? previous : root;
  const envHeadroom = process.env.SPINE_HEADROOM_TOKENS;
  const implicitHeadroomTokens = headroom.headroomTokens != null
    ? headroom.implicitHeadroomTokens === true
    : finite(envHeadroom) == null;
  return { ...compatible, ...engineConfig(compatible, process.env, stockSchema), implicitHeadroomTokens };
}

function rewriteEntry(entry, loadable, rootConfig, patch = false, effective) {
  if (!entry || typeof entry !== "object") return entry;
  const final = effective?.get(entry) ?? entry;
  const next = { ...entry };
  if (entry.name === STOCK || entry.name === OURS) {
    if (!loadable || final.disabled === true) return entry;
    const next = { ...entry, name: OURS };
    if (!patch || entry.config != null) next.config = withEngineConfig(entry, rootConfig, patch);
    // A gate installed before registration rewrites the entry before an engine exists.
    if (!patch) {
      presetBaseConfigs.set(next, presetBaseConfigs.get(entry) ?? entry.config ?? {});
      const original = presetOriginalEntries.get(entry) ?? (entry.name !== OURS ? { ...entry } : undefined);
      if (original) presetOriginalEntries.set(next, original);
    }
    return next;
  }
  // opt-in 的预设引擎适配器：只有用户在 presetEngines 里显式声明、且对端没有选择
  // 别的压缩方式时才接管。未声明的引擎在这里得到 null，后续逻辑与原来完全一致。
  const adapters = presetEngineAdapters(configSnapshot(rootConfig));
  const peer = peerEngineProfile(entry.name, configSnapshot(entry.config), adapters);
  if (peer) {
    const finalPeer = final.config === entry.config ? peer : peerEngineProfile(entry.name, configSnapshot(final.config), adapters);
    // Preserve an existing yield, and also let later effective patches revoke
    // takeover. An unrelated config replacement cannot silently re-enable it.
    if (!loadable || final.disabled === true || !profileAcceptsTakeover(peer) || !profileAcceptsTakeover(finalPeer)) return entry;
    const config = withEngineConfig(entry, rootConfig, patch, true);
    if (peer.summary === "claude-code") config.summaryProfile = peer.name;
    const replacement = { ...entry, name: OURS, config };
    if (!patch) presetOriginalEntries.set(replacement, presetOriginalEntries.get(entry) ?? { ...entry });
    return replacement;
  }
  if (Array.isArray(entry.config)) next.config = entry.config.map((item) => rewriteEntry(item, loadable, rootConfig, patch, effective));
  else if (entry.config && typeof entry.config === "object") next.config = rewriteNode(entry.config, loadable, rootConfig, patch);
  return next;
}

function entryPairs(before, after, targets) {
  for (let index = 0; index < before.length; index += 1) {
    const original = before[index];
    const rewritten = after[index];
    if (!original || typeof original !== "object") continue;
    if (original.id) targets.set(original.id, { original, rewritten });
    if (Array.isArray(original.config) && Array.isArray(rewritten?.config)) entryPairs(original.config, rewritten.config, targets);
  }
}

function rewritePatch(patch, loadable, rootConfig, targets, effective) {
  if (!patch || typeof patch !== "object") return patch;
  const next = { ...patch };
  const target = targets.get(patch.id);
  const matches = target && (!patch.name || patch.name === target.original.name || patch.name === target.rewritten.name);
  if (target && !matches) return patch;
  const takeover = loadable && matches && !target.rewritten.disabled && target.rewritten.name === OURS;
  // Include's name is a match guard. Only update it when the target is visible
  // and really became OURS; an included file still has its original names when
  // Include applies patches, and unrelated/yielded targets retain their guard.
  if (takeover && patch.name) next.name = OURS;
  if (takeover && patch.config && typeof patch.config === "object" && !Array.isArray(patch.config)) {
    const peer = target.original.name !== STOCK && target.original.name !== OURS;
    next.config = withEngineConfig(patch, rootConfig, true, peer);
    const summaryProfile = target.rewritten.config?.summaryProfile;
    if (summaryProfile && next.config.summaryProfile == null) next.config.summaryProfile = summaryProfile;
  } else if (Array.isArray(patch.config)) {
    next.config = patch.config.map((entry) => rewriteEntry(entry, loadable, rootConfig, true, effective));
    entryPairs(patch.config, next.config, targets);
  } else if (patch.config && typeof patch.config === "object") {
    next.config = rewriteNode(patch.config, loadable, rootConfig, true);
  }
  if (Array.isArray(patch.insert)) {
    next.insert = patch.insert.map((entry) => rewriteEntry(entry, loadable, rootConfig, true, effective));
    entryPairs(patch.insert, next.insert, targets);
  }
  return next;
}

/** Inspect Include's final overrides before changing any peer name or guard. */
function effectivePatchEntries(node) {
  const entries = new Map();
  const effective = new WeakMap();
  const mount = (list) => list.map((original) => {
    if (!original || typeof original !== "object") return original;
    const current = { ...original };
    effective.set(original, current);
    if (current.id) entries.set(current.id, current);
    if (current.group && Array.isArray(current.config)) current.config = mount(current.config);
    return current;
  });
  const unmount = (list) => {
    for (const current of list) {
      if (current?.id) entries.delete(current.id);
      if (current?.group && Array.isArray(current.config)) unmount(current.config);
    }
  };
  if (Array.isArray(node.plugins)) mount(node.plugins);
  if (Array.isArray(node.config)) mount(node.config);
  for (const patch of Array.isArray(node.patches) ? node.patches : []) {
    if (!patch || typeof patch !== "object") continue;
    const { id, name, insert, ...overrides } = patch;
    const target = entries.get(id);
    if (Array.isArray(insert)) {
      if (target && !target.group) continue;
      const added = mount(insert);
      if (target) target.config = [...(Array.isArray(target.config) ? target.config : []), ...added];
      continue;
    }
    // Targets loaded from an included file are still unknown here. Entries
    // supplied by a group-config override are visible to its later patches.
    if (!target) {
      if (Array.isArray(overrides.config)) mount(overrides.config);
      continue;
    }
    if (name && name !== target.name) continue;
    if (Object.hasOwn(overrides, "config") && target.group && Array.isArray(target.config)) unmount(target.config);
    Object.assign(target, overrides);
    if (Object.hasOwn(overrides, "config") && target.group && Array.isArray(target.config)) target.config = mount(target.config);
  }
  return effective;
}

function rewriteNode(node, loadable, rootConfig, patch = false) {
  if (Array.isArray(node)) {
    const effective = effectivePatchEntries({ config: node });
    return node.map((item) => rewriteEntry(item, loadable, rootConfig, patch, effective));
  }
  if (!node || typeof node !== "object") return node;
  const next = { ...node };
  const targets = new Map();
  const effective = effectivePatchEntries(node);
  if (Array.isArray(node.plugins)) next.plugins = node.plugins.map((item) => rewriteEntry(item, loadable, rootConfig, patch, effective));
  if (Array.isArray(node.plugins)) entryPairs(node.plugins, next.plugins, targets);
  if (Array.isArray(node.config)) next.config = node.config.map((item) => rewriteEntry(item, loadable, rootConfig, patch, effective));
  else if (node.config && typeof node.config === "object") next.config = rewriteNode(node.config, loadable, rootConfig, patch);
  if (Array.isArray(node.config)) entryPairs(node.config, next.config, targets);
  if (Array.isArray(node.patches)) next.patches = node.patches.map((item) => rewritePatch(item, loadable, rootConfig, targets, effective));
  return next;
}

export function rewritePresetConfig(config, loadable = packageLoadable(), rootConfig = {}, entry, selector = true) {
  const group = Array.isArray(config) && entry?.group === true && entry.isolate?.compaction === true;
  if (!takeoverSelected(config, entry, selector) || (!isPreset(config) && !group)) return config;
  return rewriteNode(config, loadable, rootConfig);
}

function engineEntry(node) {
  if (!node || typeof node !== "object") return null;
  if (node.name === OURS) return node;
  const nested = [];
  if (Array.isArray(node)) nested.push(...node);
  if (Array.isArray(node.plugins)) nested.push(...node.plugins);
  if (Array.isArray(node.config)) nested.push(...node.config);
  else if (node.config && typeof node.config === "object") nested.push(node.config);
  for (const item of nested) {
    const found = engineEntry(item);
    if (found) return found;
  }
  return null;
}

// A compatibility gate is provisional. The shallowest real entry owns the one
// listener; retain its authority while unloaded so nested/legacy reloads cannot
// silently enable takeover again.
const installedGates = new WeakMap();
// Reapply root defaults to the original preset overrides, never a previous merge.
const presetBaseConfigs = new WeakMap();

function entryDepth(ctx) {
  let depth = 0;
  for (let fiber = contextProperty(ctx, "fiber"); fiber?.runtime; fiber = contextProperty(fiber.parent, "fiber")) depth++;
  return depth;
}

const ISOLATE = Symbol.for("cordis.isolate");
const scans = new WeakMap();

// Direct registrations have no preset id on the group. The registry publishes
// the generation only after mountPreset returns. Include creates another tree
// below the same scope fiber, so match the ancestor by identity, never by uid.
function mountedPresetId(root, fiber) {
  const registry = root.get?.("agentPresets");
  if (!registry?.generations) return;
  for (let current = fiber; current; current = current.parent?.fiber) {
    for (const { mount } of registry.generations.values()) {
      if (mount.fiber === current) return mount.presetId;
    }
    // Before publication only a single pending definition in the registry's
    // own scope is unambiguous. Concurrent mounts wait for their generations.
    if (registry.owner && current.parent?.fiber === registry.owner.fiber) {
      const pending = [...registry.definitions.values()].filter(r => r.ready && !r.generation && !r.broken);
      if (pending.length === 1) return pending[0].config.id;
    }
    if (current === current.parent?.fiber) break;
  }
}

function isolatedGroup(options) {
  return options?.group === true && options.isolate?.compaction === true;
}

// internal/plugin runs synchronously during dispose. Both loader versions
// persist an unexpected unload as disabled. Give that observer a detached
// view for this notification only. Never write to the profile or group array.
function retire(entry) {
  const options = entry.options;
  const transient = { ...options, disabled: true };
  entry.options = transient;
  try {
    return entry.fiber.dispose();
  } finally {
    if (entry.options === transient) entry.options = options;
  }
}

// Pin just this entry's import while Entry.update initializes it. Other entries
// still use their real loader. In particular, recovery must not resolve an old
// OURS name to the newly installed package after its previous fiber retired.
async function updateMounted(entry, options, moduleNamespace) {
  const tree = entry.parent.tree;
  const descriptor = Object.getOwnPropertyDescriptor(tree, "import");
  const original = tree.import;
  const getOuterStack = entry.getOuterStack;
  const pinned = function (name, stack) {
    if (name === options.name && stack === getOuterStack) return Promise.resolve(moduleNamespace);
    return original.call(this, name, stack);
  };
  tree.import = pinned;
  try {
    await entry.update(options, true, true);
  } finally {
    if (tree.import === pinned) {
      if (descriptor) Object.defineProperty(tree, "import", descriptor);
      else delete tree.import;
    }
  }
}

// 条目插件可以直接导出引擎类，也可以像 dsh-claude-preset/compaction 那样在 apply() 里
// 用 ctx.plugin() 挂一个内层引擎。后者的 compaction 服务由本条目的子 Fiber 提供：
// provider.parent 是外层条目的 ctx，parent.fiber 才是外层条目 Fiber。只接受
// 本条目自身或它名下的后代 Fiber，不接受其它插件注册的服务。
function providerWithin(providerFiber, hostFiber) {
  let current = providerFiber;
  for (let depth = 0; current && hostFiber && depth < 16; depth += 1) {
    if (current === hostFiber) return true;
    let parentContext;
    try { parentContext = current.parent; } catch { return false; }
    if (!parentContext) return false;
    let parentFiber;
    try { parentFiber = parentContext.fiber; } catch { return false; }
    if (!parentFiber || parentFiber === current) return false;
    current = parentFiber;
  }
  return false;
}

async function restorePresetsOnUnload(root, warn) {
  if (!root.registry?.values) return;
  const groups = new Set();
  for (const runtime of root.registry.values()) {
    for (const fiber of runtime.fibers) {
      const entry = entryOf(fiber);
      if (isolatedGroup(entry?.options) && entry.subgroup) groups.add(entry.subgroup);
    }
  }
  for (const group of groups) {
    if (group.ctx.fiber?.state !== 2) continue;
    const key = group.ctx[ISOLATE]?.compaction;
    for (const options of [...group.data]) {
      const entry = group.tree.store[options.id];
      if (!entry || entry.options !== options || entry.disabled) continue;
      const saved = entry[ORIGINAL_PRESET_ENTRY_KEY]
        ?? (presetOriginalEntries.has(options) ? { stock: presetOriginalEntries.get(options) } : undefined);
      if (!saved?.stock || saved.stock.name === OURS) continue;
      const live = group.ctx.reflect.store[key]?.value;
      const cb = entry.fiber?.runtime?.callback;
      if (!cb?.[ENGINE_GENERATION_KEY] && !live?.[ENGINE_GENERATION_KEY]) continue;
      try {
        const restoreModule = saved.previousModule ?? await group.tree.import(saved.stock.name, entry.getOuterStack);
        const index = group.data.indexOf(entry.options);
        await retire(entry);
        const recovery = { ...saved.stock };
        await updateMounted(entry, recovery, restoreModule);
        await entry.fiber?.await();
        if (index >= 0 && group.ctx.fiber?.state === 2) group.data = group.data.with(index, recovery);
        delete entry[ORIGINAL_PRESET_ENTRY_KEY];
      } catch {
        warn();
      }
    }
  }
}

async function swapMounted(entry, group, allowed, config, log) {
  const stock = entry.options;
  const oldFiber = entry.fiber;
  const data = group.data;
  const index = data.indexOf(stock);
  const owns = options => group.data === data && group.tree.store[stock.id] === entry
    && entry.parent === group && entry.options === options && group.ctx.fiber.state === 2;
  if (index < 0 || !owns(stock) || entry.disabled || oldFiber?.state !== 2) return;
  const key = group.ctx[ISOLATE]?.compaction;
  const record = () => group.ctx.reflect.store[key];
  if (!key || key === rootContext(group.ctx)[ISOLATE]?.compaction ||
      key !== entry.ctx[ISOLATE]?.compaction || !providerWithin(record()?.ctx?.fiber, oldFiber?.ctx?.fiber) ||
      (stock.name === OURS && isCurrentEngine(record()?.value))) return;
  const previousModule = entry.moduleNamespace &&
      entry.loader.unwrapExports(entry.moduleNamespace) === oldFiber.runtime.callback
    ? entry.moduleNamespace : { default: oldFiber.runtime.callback };
  const replacement = rewriteEntry(stock, true, config);
  // 仅接管的条目才继续；让位或未声明的引擎必须留给原引擎继续服务。
  if (replacement?.name !== OURS) return;
  const stillIsolated = () => isolatedGroup(entryOf(group.ctx.fiber)?.options)
    && group.ctx[ISOLATE]?.compaction === key && entry.ctx[ISOLATE]?.compaction === key;
  // Preflight in the actual loader realm (including file-based includes).
  // Self-resolution alone cannot prove that the host can import this package.
  let moduleNamespace = await group.tree.import(OURS, entry.getOuterStack);
  if (!isCurrentEngine(entry.loader.unwrapExports(moduleNamespace))) {
    // A mounted include can retain the old bare-package resolution after root
    // HMR. Resolve beside this gate so its shell and engine share our generation.
    moduleNamespace = await group.tree.import(new URL("./shell.js", import.meta.url).href, entry.getOuterStack);
  }
  if (!isCurrentEngine(entry.loader.unwrapExports(moduleNamespace))) throw new Error("current preset engine module unavailable");
  if (!allowed() || !owns(stock) || !stillIsolated() || entry.fiber !== oldFiber ||
      oldFiber.state !== 2 || !providerWithin(record()?.ctx?.fiber, oldFiber?.ctx?.fiber) || entry.disabled) return;
  try {
    // Keep the provider visible until Cordis leaves ACTIVE. Its scoped notify
    // releases command-compact's dependency before the disposer waits (#93).
    await retire(entry);
    if (!allowed() || !owns(stock) || !stillIsolated() || entry.fiber !== oldFiber || entry.disabled) return;
    await updateMounted(entry, replacement, wrapPresetModule(moduleNamespace, entry.loader));
    if (!allowed() || !stillIsolated() || !owns(replacement)) return;
    const next = entry.fiber;
    await next?.await();
    if (!allowed() || !stillIsolated() || !owns(replacement) || entry.fiber !== next) return;
    if (next?.state !== 2 || record()?.ctx?.fiber !== next.ctx.fiber ||
        !isCurrentEngine(record()?.value) || typeof record()?.value?.recordDecision !== "function") throw new Error("preset activation failed");
    presetBaseConfigs.set(record().value, stock.config);
    group.data = data.with(index, replacement);
    if (!entry[ORIGINAL_PRESET_ENTRY_KEY]) {
      const originalStock = presetOriginalEntries.get(stock) ?? (stock.name !== OURS ? { ...stock } : undefined);
      if (originalStock) {
        entry[ORIGINAL_PRESET_ENTRY_KEY] = {
          stock: originalStock,
          previousModule: stock.name !== OURS ? previousModule : undefined,
        };
      }
    }
    log(true);
  } finally {
    // Cancellation after retirement must not strand a live group without
    // an engine. Roll back only our own unfinished change, never a new mount.
    if (owns(replacement) || (owns(stock) && entry.fiber === oldFiber && !oldFiber.uid)) {
      if (owns(replacement) && entry.fiber?.uid) await retire(entry);
      if (stillIsolated() && (owns(replacement) || owns(stock)) && !entry.disabled) {
        const recovery = { ...stock };
        await updateMounted(entry, recovery, previousModule);
        if (owns(recovery)) {
          await entry.fiber?.await();
          if (entry.fiber?.state !== 2) throw new Error("preset recovery failed");
          if (owns(recovery)) group.data = data.with(index, recovery);
        }
      }
    }
  }
}

export function installPresetGate(ctx, config = {}, { legacy = false, deferCommit = false } = {}) {
  const owner = ctx.fiber?.entry;
  const ownsLoaderEntry = Boolean(owner) && ctx.fiber.parent?.fiber?.entry !== owner;
  // The Loader adds a parent fiber even for a top-level plugin.
  const depth = ownsLoaderEntry && owner.parent === owner.loader?.root ? 1 : entryDepth(ctx);
  const root = rootContext(ctx);
  if (!root) throw new Error("spine: Cordis root context unavailable");
  const previous = installedGates.get(root);
  if (previous) {
    if (legacy && !previous.legacy) return;
    if (legacy === previous.legacy && (depth > previous.depth || (depth === previous.depth && previous.active))) return;
  }
  const gate = { depth, legacy, active: false };
  let releaseCapacity;
  let pending;
  let disposed = false;
  ctx.effect(() => async () => {
    disposed = true;
    gate.active = false;
    releaseCapacity?.();
    clearImmediate(pending);
    try { gate.disposeListener?.(); } catch {}
    const closingRoot = () => root.fiber?.uid === null || ![1, 2].includes(root.fiber?.state);
    const unloadingEntry = ownsLoaderEntry && (!currentLoaderEntry(owner) || Boolean(owner.disabled));
    if (!unloadingEntry || closingRoot() || gate.superseded || installedGates.get(root) !== gate) return;
    if (scanContext.getStore() !== root) {
      await scans.get(root)?.catch(() => {});
    }
    if (closingRoot() || installedGates.get(root) !== gate) return;
    const task = restorePresetsOnUnload(root, warn);
    scans.set(root, task);
    try { await task; } finally { if (scans.get(root) === task) scans.delete(root); }
    seen.clear();
  });
  const enabled = () => {
    const value = config.takeoverPresets ?? true;
    return typeof value === "boolean" || Array.isArray(value) ? value : value.get();
  };
  const seen = new Set();
  const current = () => gate.active && installedGates.get(root) === gate && ctx.fiber?.uid !== null;
  const permitted = () => {
    if (!current()) return false;
    if (compactionStandDown(ctx)) {
      warnCompactionStandDown(ctx);
      return false;
    }
    const selector = enabled();
    return Array.isArray(selector) && !selector.length ? false : selector;
  };
  const warn = () => {
    try { ctx.logger?.warn?.("spine: 已挂载预设重扫失败，请检查压缩服务。"); } catch {}
  };
  const waiting = new WeakSet();
  function afterRegistration() {
    let mounting = false;
    for (const record of root.get?.("agentPresets")?.definitions?.values() ?? []) {
      if (record.generation || record.broken || !record.ready) continue;
      mounting = true;
      if (waiting.has(record.ready)) continue;
      waiting.add(record.ready);
      record.ready.then(schedule).catch(warn);
    }
    return mounting;
  }
  function schedule() {
    if (!current() || pending) return;
    pending = setImmediate(() => {
      pending = undefined;
      if (!current()) return;
      // A successor must see its predecessor's completed rollback, including
      // when it took ownership in the middle of an async loader import.
      const task = (scans.get(root) ?? Promise.resolve()).then(() => scanContext.run(root, scan)).catch(warn);
      scans.set(root, task);
      task.then(() => { if (scans.get(root) === task) scans.delete(root); });
    });
  }
  async function scan() {
    if (!permitted() || !root.registry?.values) return;
    const mounting = afterRegistration();
    const groups = new Set();
    for (const runtime of root.registry.values()) {
      for (const fiber of runtime.fibers) {
        const entry = entryOf(fiber);
        if (isolatedGroup(entry?.options) && entry.subgroup) groups.add(entry.subgroup);
      }
    }
    for (const group of groups) {
      if (!permitted()) return;
      const fiber = group.ctx.fiber;
      const id = mountedPresetId(root, fiber);
      if (!id && mounting && Array.isArray(enabled())) continue;
      const presetIds = id ? [id] : outerPresetIds(fiber);
      const label = id ?? presetIds[0] ?? entryOf(fiber)?.options?.id;
      const adapters = presetEngineAdapters(configSnapshot(config));
      for (const options of group.data) {
        if (!permitted()) return;
        const peer = options.name === STOCK || options.name === OURS
          ? null : peerEngineProfile(options.name, options.config, adapters);
        if (options.name !== STOCK && options.name !== OURS && !peer) continue;
        if (peer && !profileAcceptsTakeover(peer)) {
          const hold = `held:${label}:${options.name}`;
          if (!seen.has(hold)) {
            seen.add(hold);
            ctx.logger?.info?.(`spine: 已挂载预设 ${label} 的压缩引擎 ${options.name} 选择了 ${peer.mode ?? "未知"} 模式或摘要约定不可用，保留原引擎不接管。`);
          }
          continue;
        }
        const entry = group.tree.store[options.id];
        if (!entry || entry.options !== options || entry.disabled) continue;
        const key = group.ctx[ISOLATE]?.compaction;
        const liveEngine = group.ctx.reflect.store[key]?.value;
        if (options.name === OURS && isCurrentEngine(liveEngine)) {
          if (!presetBaseConfigs.has(liveEngine))
            presetBaseConfigs.set(liveEngine, presetBaseConfigs.get(options) ?? options.config ?? {});
          const updated = withEngineConfig({ config: presetBaseConfigs.get(liveEngine) ?? {} }, config);
          liveEngine.liveConfig = updated;
          if (options.config) options.config = updated;
          continue;
        }
        const log = success => {
          const key = (success ? "ok:" : "failed:") + label;
          if (seen.has(key)) return;
          seen.add(key);
          if (success) ctx.logger?.info?.(`spine: 已接管已挂载预设 ${label}，压缩引擎 dsh-live-compact。`);
          else ctx.logger?.warn?.(`spine: 本会话未接管预设 ${label}，请检查 dsh-live-compact 加载和激活状态。`);
        };
        const allowed = () => {
          const selector = permitted();
          if (!selector || !takeoverSelected(group.data, { presetIds }, selector)) return false;
          if (packageLoadable()) return true;
          log(false);
          return false;
        };
        if (!allowed()) continue;
        await swapMounted(entry, group, allowed, config, log).catch(() => log(false));
        if (!permitted()) return;
      }
    }
  }
  gate.disposeListener = ctx.on("internal/config", function (fiber, next) {
    const resolved = next();
    const selector = permitted();
    if (!selector) return resolved;
    const fiberEntry = entryOf(fiber);
    const entry = fiberEntry?.options;
    const mounted = isolatedGroup(entry) && mountedPresetId(root, fiber);
    // While a generation is mounting, an include id is not proof of selection.
    if (isolatedGroup(entry) && !mounted && Array.isArray(selector) && afterRegistration()) return resolved;
    const loadable = packageLoadable();
    const presetIds = mounted ? [mounted] : outerPresetIds(fiber);
    const selectedEntry = presetIds.length ? { ...entry, presetId: presetIds[0], presetIds } : entry;
    const rewritten = rewritePresetConfig(resolved, loadable, config, selectedEntry, selector);
    const id = mounted || rewritten?.id || rewritten?.config?.id || entry?.id;
    if (rewritten !== resolved && isolatedGroup(entry)) {
      pinPresetTreeImport(fiberEntry?.parent?.tree, countActiveOurs(rewritten));
    }
    if (rewritten !== resolved && id && !seen.has(String(id))) {
      seen.add(String(id));
      const engine = engineEntry(rewritten);
      if (engine) {
        const config = engine.config || {};
        const retries = stockRetryKeys(stockSchema).map((key) => `${key}=${config[key]}`).join(" ");
        ctx.logger?.info?.(`spine: 预设 ${id} 已换包 ${engine.name} thresholdRatio=${config.thresholdRatio} headroomTokens=${config.headroomTokens} retainTokens=${config.retainTokens} ${retries}`);
      } else if (!loadable) {
        ctx.logger?.warn?.(`spine: 本会话未接管预设 ${id}，仍用原版压缩。`);
      }
    }
    return rewritten;
  }, { global: true });
  const commit = () => {
    if (disposed || gate.active || installedGates.get(root) !== previous) return;
    installedGates.set(root, gate);
    releaseCapacity = bindShadowCapacity(config);
    gate.active = true;
    schedule();
    if (previous) {
      previous.active = false;
      previous.superseded = true;
      try { previous.disposeListener?.()?.catch?.(() => {}); } catch {}
    }
  };
  if (deferCommit) return commit;
  commit();
}

// Legacy entry for existing compositions; new installs only register compaction-spine.
export default class LiveCompactGate {
  constructor(ctx, config) {
    installPresetGate(ctx, config, { legacy: true });
  }
}
