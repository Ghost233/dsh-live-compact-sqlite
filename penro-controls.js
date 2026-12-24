// Adapted from Penro Loop v1.2.0, Xiangjin Xie (向近), muzhi-xie/penro-loop.
// Apache-2.0, see NOTICE and LICENSE-PENRO. Session controls never rewrite history.
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { directoryIdentity, ensureShadowDirIdentity, sessionDir, shadowDirectory,
  shadowFileIdentity, tightenCreatedShadow } from "./shadow.js";
import { hybridSettings } from "./settings.js";
import { resolvePreset } from "./penro-presets.js";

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
      const { frozen, preset } = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (typeof frozen !== "boolean") throw Error("Invalid control data");
      return { frozen, preset: preset === undefined ? undefined : resolvePreset(preset) };
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code === "ENOENT") return { frozen: false };
    logger?.warn?.("Live Compact session controls unreadable. Frozen until explicitly resumed.");
    return { frozen: true };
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

export function changeControls(state, agent, action, value) {
  const next = { frozen: !!state.frozen, preset: state.preset };
  if (action === "preset" && value) next.preset = resolvePreset(value);
  else if (action === "freeze" || action === "unfreeze") next.frozen = action === "freeze";
  else throw Error("Unsupported Live Compact action");
  saveControls(state.key, next);
  Object.assign(state, next);
  state.penro?.invalidateGrant();
  state.penro?.cancelCorrection();
  if (next.frozen) {
    state.turnEndPending = false;
    state.penro?.readSteps.clear();
    state.penro?.lastRead.clear();
    state.penro?.onSurfaceChanged();
    state.maintenanceAbort?.abort();
  }
  if (action === "preset") state.penro?.refreshPreset(agent);
}

export function observePrompt(state, event) {
  if (!state || event.type !== "assistant/message" || event.data?.interrupted) return;
  const u = event.data?.usage;
  if (!u) return;
  const prompt = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  if (!Number.isSafeInteger(prompt) || prompt <= 0) return;
  state.peakTokens = Math.max(state.peakTokens ?? 0, prompt);
  if (Number.isSafeInteger(u.cacheReadTokens) && u.cacheReadTokens >= 0 && u.cacheReadTokens <= prompt) {
    state.cacheReads = (state.cacheReads ?? 0) + u.cacheReadTokens;
    state.promptTokens = (state.promptTokens ?? 0) + prompt;
  }
}

export function controlStatus(engine, agent, controller, { dock = false } = {}) {
  const state = controller.state;
  const savedByLayer = {
    offloads: state.ingressSavedTokens ?? 0, cuts: state.cutSavedTokens ?? 0, folds: state.foldSavedTokens ?? 0,
  };
  const activeTokens = engine.ctx.tokenMeter.measure(agent.session).totalTokens;
  state.peakTokens = Math.max(state.peakTokens ?? 0, activeTokens);
  return {
    sessionId: state.key, preset: state.preset ?? hybridSettings(engine.liveConfig).penroPreset,
    frozen: !!state.frozen, activeTokens, peakTokens: state.peakTokens,
    savedTokens: savedByLayer.offloads + savedByLayer.cuts + savedByLayer.folds,
    cacheHitRate: state.promptTokens ? state.cacheReads / state.promptTokens : null,
    ...(dock ? {
      savedByLayer,
      cacheReadTokens: state.promptTokens ? state.cacheReads : null,
      measuredPromptTokens: state.promptTokens || null,
    } : {}),
    offloads: state.ingressOffloadCount ?? 0, cuts: state.localCutCount ?? 0,
    folds: state.stageFoldCount ?? 0, nativeCompactions: state.nativeCompactions ?? 0,
    tau: controller.policy.getReuseTau(), offload_q: controller.policy.getOffloadPrior(),
    window: controller.contextWindow,
  };
}
