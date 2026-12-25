// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { paused } from "./penro-controls.js";
import { archive } from "./penro-vault.js";
import { validArchiveId } from "./penro-ids.js";
import { shadowDirectory } from "./shadow.js";
import { backgroundJobReceipt, exitCodeOf } from "./plan.js";
import {
  POLICY_PRIORS, computeBashIngressThreshold, measuredPreviewFloorBase, shouldOffloadMeasuredIngress,
} from "./penro-policy.js";
import { collectReadTargets, readTargets, ptcDispatches } from "./penro-read-targets.js";

const excluded = new Set([
  "live_compact_context", "edit", "write", "todo_write", "subagent_run", "job_kill", "job_list",
]);
const reads = new Set(["read", "read_file", "view", "fs_read", "str_replace_editor"]);
const ptcReads = new Set(["read", "read_file", "view", "fs_read"]);
const MAX_TRACKED_OFFLOADS = 256;
const diagnostic = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i;

function touchesVault(name, args) {
  const root = resolve(shadowDirectory());
  if (readTargets(name, args, root).length) return true;
  for (const path of collectReadTargets(name, args, root)) {
    let full = resolve(path);
    try {
      full = realpathSync(full);
    } catch {}
    if (full === root || full.startsWith(root + sep)) return true;
  }
  return false;
}

function structured(text, lines) {
  if (!/^\s*[[{]/.test(text)) return;
  const sample = (v) => JSON.stringify(v).slice(0, 500);
  const keys = (v) => Object.keys(v).slice(0, 32).join(", ").slice(0, 500);
  try {
    const obj = JSON.parse(text);
    if (Array.isArray(obj))
      return `JSON array (${obj.length})\nFirst: ${sample(obj[0])}\nLast: ${sample(obj.at(-1))}`;
    return `JSON object keys: ${keys(obj)}\nSample: ${text.trimStart().slice(0, 1000)}`;
  } catch {}
  const records = lines.filter((s) => s.trim());
  if (records.length < 2) return;
  try {
    const first = JSON.parse(records[0]);
    if (
      ![...records.slice(0, 16), ...records.slice(-16)].every(
        (s) => s.trimStart().startsWith("{") && JSON.parse(s),
      )
    )
      return;
    return `NDJSON (${records.length} records) keys: ${keys(first)}\nFirst: ${records[0].slice(0, 700)}\nLast: ${records.at(-1).slice(0, 700)}`;
  } catch {}
}

function excerpt(lines) {
  const head = lines.slice(0, 30).join("\n").slice(0, 1500);
  const tail = lines.slice(-35).join("\n").slice(-1750);
  const error = lines.findIndex((line) => diagnostic.test(line));
  const parts = [head];
  if (error >= 0) {
    const at = lines[error].search(diagnostic);
    parts.push(`[first error @ line ${error + 1}] ${lines[error].slice(Math.max(0, at - 150), at + 450)}`);
  }
  parts.push(
    lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]",
    tail,
  );
  return parts.join("\n");
}

// The host retains isError when content is replaced, but successful tool dispatch
// can still carry a non-zero shell exit code. Its value is not in the session log.
function shellExitMarker(name, result, text) {
  if (result.isError || !["bash", "pwsh", "shell"].includes(name)) return "";
  const value = result.value;
  if (value?.kind && value.kind !== "foreground") return "";
  const code = value?.kind === "foreground" ? value.exitCode : exitCodeOf(text);
  if (!Number.isSafeInteger(code)) return "";
  if (code === 0 && (value?.timedOut || value?.stopped != null || value?.aborted || value?.signal || value?.sandbox?.denied))
    return "";
  return `\n[exit code: ${code}]`;
}

const searches = new Set(["grep", "glob", "fs_search", "ls"]);

// A pressure exception may only shorten a new, successful text result. For
// PTC use the outer result and require evidence of completed searches only.
function pressureCandidate(exec, result, text, dispatches) {
  if (exec.parent || (exec.rootCallId && exec.rootCallId !== exec.callId) ||
      result.isError !== false || result.content.length !== 1) return false;
  if (exec.name !== "run_code") {
    return searches.has(exec.name) || shellExitMarker(exec.name, result, text) === "\n[exit code: 0]";
  }
  if (!dispatches.length) return false;
  const pending = new Set();
  for (const { type, data } of dispatches) {
    if (!searches.has(data.name) || !data.subCallId) return false;
    if (type === "tool/ptc-dispatch-start") pending.add(data.subCallId);
    else if (data.isError !== false || data.error || !pending.delete(data.subCallId)) return false;
  }
  return pending.size === 0;
}

export function offload(engine, exec, result, controller, settings) {
  if (paused(controller.state)) return;
  const { name, callId, agent } = exec;
  const dispatches = name === "run_code" ? ptcDispatches(agent?.session, callId) : [];
  const read = reads.has(name) || (dispatches.length > 0 && dispatches.every((event) => ptcReads.has(event.data.name)));
  if (
    controller.sealed(exec) ||
    !settings.ingressOffload ||
    !validArchiveId("ingress", callId) ||
    excluded.has(name) ||
    (name === "str_replace_editor" && exec.arguments?.command !== "view") ||
    touchesVault(name, exec.arguments) ||
    dispatches.some((event) => touchesVault(event.data.name, event.data.arguments)) ||
    exec.signal?.aborted
  )
    return;
  const blocks = result.content?.filter((b) => b.type === "text");
  if (!blocks?.length) return;
  const text = blocks.map((b) => b.text).join("\n");
  const policy = controller.policy;
  const cw = controller.cacheWriteMultiplier ?? 1;
  const readCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
  const base = read
    ? readCap
    : computeBashIngressThreshold(
        controller.rates, cw, controller.latest, policy.getCarrySteps(),
        POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS, policy.getOffloadPrior(), readCap,
      );
  const dynamicThreshold = result.isError ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, base) : base;
  const threshold = settings.ingressMinTokens > 0 ? Math.max(dynamicThreshold, settings.ingressMinTokens) : dynamicThreshold;
  const large = text.length > 200000;
  const request = controller.state?.guardedRequest;
  const candidate = request && !large && !read && policy.settings.preset === "latest" &&
    pressureCandidate(exec, result, text, dispatches);
  const floor = candidate
    ? Math.min(threshold, Math.max(settings.ingressMinTokens || 0, 2 * POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS))
    : threshold;
  if (!large && Buffer.byteLength(text) * 2 < floor) return;
  const total = controller.estimate(text);
  if (!large && total <= floor) return;
  const lines = text.split("\n");
  const receipt = !result.isError && (!result.value?.kind || result.value.kind === "promoted")
    ? backgroundJobReceipt(text, name) : undefined;
  const marker = receipt ? "\n" + receipt.marker : shellExitMarker(name, result, text);
  let body = (!result.isError && structured(text, lines)) || excerpt(lines);
  // Keep the terminal status last, even when the tail was clipped or summarized.
  if (marker) {
    const trimmed = body.trimEnd();
    if (trimmed.endsWith(marker)) body = trimmed.slice(0, -marker.length).replace(/\r$/, "");
  }
  const target = "ingress:" + callId;
  const frame = (saved) =>
    `${body}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines / ~${total} tokens (${saved} saved). Verbatim output archived as ${target} — call live_compact_context {"action":"read","target":"${target}","offset":1,"limit":120} or {"action":"read","target":"${target}","query":"..."} for omitted lines.]${marker}`;
  const preview = frame(total - controller.estimate(frame(total)));
  const cost = controller.estimate(preview);
  const bodyTokens = controller.estimate(body + marker);
  if (cost >= total) return;
  const priced = large || read || (total > threshold && shouldOffloadMeasuredIngress(
    controller.rates, cw, controller.latest, policy.getCarrySteps(), total, cost, policy.getOffloadPrior(), readCap, bodyTokens,
  ));
  if (!priced && (!candidate || total < 2 * measuredPreviewFloorBase(cost, bodyTokens) ||
      !engine.avoidsGuardedPressure(agent, request, total, cost))) return;
  try {
    archive(engine, agent, target, text, {
      lengths: blocks.map((b) => b.text.length),
      resultFrom: agent.session.seq,
      previewSha256: createHash("sha256").update(preview).digest("hex"),
    });
  } catch (error) {
    // One immutable archive per ID. Preserve a repeated result inline.
    if (error.code === "EEXIST") return;
    throw error;
  }
  controller.pending.set(target, policy.settings.preset === "experimental" ? policy.registerOffload() : controller.steps);
  // Eviction drops only the reference; its recorded trial remains unchanged.
  if (policy.settings.preset === "experimental")
    while (controller.pending.size > MAX_TRACKED_OFFLOADS)
      controller.pending.delete(controller.pending.keys().next().value);
  controller.log("ingress-offload", {
    target, ingressSavedTokens: total - cost, ...(!priced ? { reason: "append-only-pressure" } : {}),
  });
  return {
    kind: "accept",
    content: [{ type: "text", text: preview }, ...result.content.filter((b) => b.type !== "text")],
  };
}
