// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { archive, validId } from "./penro-vault.js";
import { shadowDirectory } from "./shadow.js";
import { POLICY_PRIORS, computeBashIngressThreshold, shouldOffloadMeasuredIngress } from "./penro-policy.js";

const excluded = new Set([
  "live_compact_context", "edit", "write", "todo_write", "subagent_run", "job_kill", "job_list",
]);
const reads = new Set(["read", "read_file", "view", "fs_read", "str_replace_editor"]);
const diagnostic = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i;

function touchesVault(args) {
  const root = resolve(shadowDirectory());
  const input = JSON.stringify(args ?? {})
    .replaceAll("\\\\", "/")
    .toLowerCase();
  if (
    input.includes(root.replaceAll("\\", "/").toLowerCase()) ||
    /compaction-spine[\\/]shadow|spine-shadow/.test(input)
  )
    return true;
  for (const path of [args?.path, args?.file_path, args?.file, args?.directory]) {
    if (typeof path !== "string") continue;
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

export function offload(engine, exec, result, controller, settings) {
  const { name, callId, agent } = exec;
  const read = reads.has(name);
  if (
    controller.sealed(exec) ||
    !settings.ingressOffload ||
    !validId(callId) ||
    excluded.has(name) ||
    (name === "str_replace_editor" && exec.arguments?.command !== "view") ||
    touchesVault(exec.arguments) ||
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
  if (!large && Buffer.byteLength(text) * 2 < threshold) return;
  const total = controller.estimate(text);
  if (!large && total <= threshold) return;
  const lines = text.split("\n");
  const body = (!result.isError && structured(text, lines)) || excerpt(lines);
  const target = "ingress:" + callId;
  const frame = (saved) =>
    `${body}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines / ~${total} tokens (${saved} saved). Verbatim output archived as ${target} — call live_compact_context {"action":"read","target":"${target}","offset":1,"limit":120} or {"action":"read","target":"${target}","query":"..."} for omitted lines.]`;
  const preview = frame(total - controller.estimate(frame(total)));
  const cost = controller.estimate(preview);
  const bodyTokens = controller.estimate(body);
  if (cost >= total) return;
  if (
    !large && !read &&
    !shouldOffloadMeasuredIngress(
      controller.rates,
      cw,
      controller.latest,
      policy.getCarrySteps(),
      total,
      cost,
      policy.getOffloadPrior(),
      readCap,
      bodyTokens,
    )
  )
    return;
  archive(engine, agent, target, text, { lengths: blocks.map((b) => b.text.length) });
  controller.pending.set(target, policy.settings.preset === "experimental" ? policy.registerOffload() : controller.steps);
  controller.log("ingress-offload", { target, ingressSavedTokens: total - cost });
  return {
    kind: "accept",
    content: [{ type: "text", text: preview }, ...result.content.filter((b) => b.type !== "text")],
  };
}
