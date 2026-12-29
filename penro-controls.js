// Adapted from Penro Loop v1.2.0, Xiangjin Xie (向近), muzhi-xie/penro-loop.
// Apache-2.0, see NOTICE and LICENSE-PENRO. Session controls never rewrite history.
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { directoryIdentity, ensureShadowDirIdentity, sessionDir, shadowDirectory,
  shadowFileIdentity, tightenCreatedShadow } from "./shadow.js";
import { hybridSettings } from "./settings.js";
import { resolvePreset } from "./penro-presets.js";
import { firstStepStatus, restoreStats } from "./penro-history.js";
export { observePrompt } from "./penro-history.js";

function location(key) {
  const root = shadowDirectory();
  const dir = sessionDir(root, key);
  // Sanitized directory names may collide for distinct session IDs.
  const id = createHash("sha256").update(key).digest("hex");
  return { root, dir, file: join(dir, "controls-" + id + ".json") };
}

export function readControls(key, logger) {
  const { root, dir, file } = location(key);
  try {
    if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory())
      throw Error("Unsafe control directory");
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 512) throw Error("Unsafe control file");
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      if (!shadowFileIdentity(file, fd)) throw Error("Invalid control file");
      const { frozen, preset, enabled = true } = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (typeof frozen !== "boolean" || typeof enabled !== "boolean") throw Error("Invalid control data");
      return { frozen, enabled, preset: preset === undefined ? undefined : resolvePreset(preset) };
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code === "ENOENT") return { frozen: false, enabled: true };
    logger?.warn?.("Live Compact session controls unreadable. Frozen until explicitly resumed.");
    return { frozen: true, enabled: true };
  }
}

function saveControls(key, value) {
  const { root, dir, file } = location(key);
  ensureShadowDirIdentity(root);
  const parent = ensureShadowDirIdentity(dir);
  const temp = file + "." + randomUUID();
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      tightenCreatedShadow(temp, fd);
      fs.writeFileSync(fd, JSON.stringify(value) + "\n");
      fs.fsyncSync(fd);
      if (!parent || directoryIdentity(dir) !== parent || !shadowFileIdentity(temp, fd))
        throw Error("Control file changed");
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

export const paused = state => state?.enabled === false || !!state?.frozen;

// A command may be routed through a different engine from the maintenance
// writer. Share control changes only within this Session, without pinning it.
const bindings = new WeakMap();
export function bindControls(state, session) {
  if (!session || typeof session !== "object") return;
  let refs = bindings.get(session);
  if (!refs) bindings.set(session, refs = new Set());
  for (const ref of refs) if (!ref.deref()) refs.delete(ref);
  refs.add(new WeakRef(state));
}

export function changeControls(state, agent, action, value) {
  const next = { frozen: !!state.frozen, enabled: state.enabled !== false, preset: state.preset };
  if (action === "preset" && value) {
    next.preset = value === "inherit" ? undefined : resolvePreset(value);
    if (next.preset === state.preset) return;
  } else if (action === "freeze" || action === "unfreeze") next.frozen = action === "freeze";
  else if (action === "enable" || action === "disable") next.enabled = action === "enable";
  else throw Error("Unsupported Live Compact action");
  saveControls(state.key, next);
  const targets = new Set([state]);
  for (const ref of bindings.get(agent?.session) ?? []) {
    const peer = ref.deref();
    if (peer?.statsPrefix?.session.deref() === agent.session) targets.add(peer);
  }
  for (const target of targets) applyControls(target, agent, next, action);
}

function applyControls(state, agent, next, action) {
  Object.assign(state, next);
  state.penro?.invalidateGrant();
  state.penro?.cancelCorrection();
  if (paused(next)) {
    state.turnEndPending = false;
    state.penro?.readSteps.clear();
    state.penro?.lastRead.clear();
    state.penro?.onSurfaceChanged();
    state.maintenanceAbort?.abort();
  }
  if (action === "preset") state.penro?.refreshPreset(agent);
}

// Shared by live sessions and owner-requested, read-only history snapshots.
export function dockStatistics(state, session, sessionTotals, firstStepPrefix) {
  const child = session.header?.origin === "subagent";
  const prefix = child && (session.header.isSeeded || session.inheritedEventCount)
    ? { state: "inherited" } : sessionTotals ? firstStepStatus(state) : { state: "unavailable" };
  const visible = firstStepPrefix || prefix.state === "observed";
  const { children } = state.statsPrefix ?? {};
  return {
    firstStepPrefixEnabled: firstStepPrefix,
    ...(visible && { firstStepPrefix: prefix }),
    ...(visible && children?.size && !child && { childCount: children.size }),
  };
}

export async function controlStatus(engine, agent, controller, { dock = false } = {}) {
  const state = controller.state;
  const session = agent.session;
  const sessionTotals = await restoreStats(state, session, engine.ctx.tokenMeter, engine.ctx.logger, { dock });
  if (agent.session !== session || engine.sessionState.get(state.key) !== state ||
      state.statsPrefix?.session.deref() !== session) return null;
  if (sessionTotals === null) {
    return { sessionId: state.key, restoring: true, showStatusPill: hybridSettings(engine.liveConfig).showStatusPill };
  }
  const savedByLayer = {
    offloads: state.ingressSavedTokens ?? 0, cuts: state.cutSavedTokens ?? 0, folds: state.foldSavedTokens ?? 0,
  };
  const activeTokens = engine.ctx.tokenMeter.measure(agent.session).totalTokens;
  state.peakTokens = Math.max(state.peakTokens ?? 0, activeTokens);
  const { penroPreset: defaultPreset, showStatusPill, firstStepPrefix } = hybridSettings(engine.liveConfig);
  return {
    ...(dock && session.header?.origin === "subagent" && { subagent: true }),
    sessionId: state.key, preset: state.preset ?? defaultPreset,
    frozen: !!state.frozen, enabled: state.enabled !== false, activeTokens, peakTokens: state.peakTokens,
    savedTokens: savedByLayer.offloads + savedByLayer.cuts + savedByLayer.folds,
    cacheHitRate: state.promptTokens ? state.cacheReads / state.promptTokens : null,
    ...(dock ? {
      showStatusPill,
      ...dockStatistics(state, session, sessionTotals, firstStepPrefix),
      sessionTotals, savedByLayer, defaultPreset, presetOverride: state.preset != null,
      ...(state.statsPrefix.afterCompact && firstStepPrefix &&
        { afterCompact: state.statsPrefix.afterCompact }),
      cacheReadTokens: state.promptTokens ? state.cacheReads : null,
      measuredPromptTokens: state.promptTokens || null,
    } : {}),
    offloads: state.ingressOffloadCount ?? 0, cuts: state.localCutCount ?? 0,
    folds: state.stageFoldCount ?? 0, nativeCompactions: state.nativeCompactions ?? 0,
    ...(!dock && { l3SinceAttach: { ...controller.l3SinceAttach } }),
    tau: controller.policy.getReuseTau(), offload_q: controller.policy.getOffloadPrior(),
    window: controller.contextWindow,
  };
}
