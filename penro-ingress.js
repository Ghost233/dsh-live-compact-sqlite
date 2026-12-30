// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { paused } from "./penro-controls.js";
import { archiveIngress } from "./penro-vault.js";
import { numericTable, tableBudget, incomplete, terminalStatus } from "./penro-tables.js";
import { validArchiveId } from "./penro-ids.js";
import { jsonArrayEdges, jsonSample, tablePreview } from "./penro-structure-view.js";
import { shadowDirectory } from "./shadow.js";
import { backgroundJobReceipt, exitCodeOf } from "./plan.js";
import {
  POLICY_PRIORS, computeBashIngressThreshold, measuredPreviewFloorBase, shouldOffloadMeasuredIngress,
} from "./penro-policy.js";
import { collectReadTargets, readTargets, ptcDispatches } from "./penro-read-targets.js";
import { readIngress } from "./penro-ingress-kind.js";

const excluded = new Set([
  "live_compact_context", "edit", "write", "todo_write", "subagent_run", "job_kill", "job_list",
]);
const MAX_TRACKED_OFFLOADS = 256;
const stockDiagnostic = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i;
const ansi = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const stripAnsi = (text) => (text.includes("\x1b") ? text.replace(ansi, "") : text);
const diagnosticHint = /error|exception|fail|fatal|panic:|traceback|TS\d+|ERR!|HTTP(?:\/[\d.]+)?\s+[45]\d\d|crit|emerg|✖|not ok|^\s*E\s{2,}/i;
const strongDiagnostics = [
  /\b(?:[A-Z][A-Za-z0-9_]*)?(?:Error|Exception):/g,
  /\berror\s+TS\d+\b/gi,
  /\bTS\d+:/g,
  /\bnpm\s+(?:ERR!|error\b)/g,
  /\b(?:ERROR|FATAL|CRITICAL|EMERG)\b/g,
  /\[(?:error|fatal|emerg|crit)\]/gi,
  /(?<![A-Za-z0-9_$.])(?:error|fatal|panic):/gi,
  /\bTraceback\s*\(/gi,
  /\bHTTP(?:\/[\d.]+)?\s+[45]\d\d\b/gi,
  /\b[1-9]\d*\s+failed\b/gi,
  /^\s*(?:FAILED\s+\S|✖\s|not ok\s+\d+|E\s{2,}\S)/g,
];
const weakDiagnostics = [
  /(?<![A-Za-z0-9_$.])errors?\b/gi,
  /\b(?:[A-Z][A-Za-z0-9_]*)?(?:Error|Exception)\b/g,
  /\bexception\b/gi,
  /\bfail(?:ed|ure|ures)?\b/gi,
  /\bfatal\b/gi,
  /\bTS\d+\b/g,
];
const zeroBefore = /(?:^|[^\w])(?:0(?:\.0+)?|no)\s+(?:tests?\s+|items?\s+)?$/i;
const zeroAfter = /^["']?\s*(?:[:=]\s*)?(?:0(?:\.0+)?(?=\s*(?:$|[,;}\])|]))|(?:false|null|undefined|none|nil)(?=\s*(?:$|[,;}\])]))|(?:""|'')(?=\s*(?:$|[,;}\])])))/i;
const genericKeyword = /^(?:errors?|fail(?:ed|ure|ures)?):?$/;
const codePrefix = /^(?:\d+\s*[:|]?\s+|[+-]\s+)/;
const sourceLine = /^(?:(?:if|for|while|switch|catch)\s*\(|except\*?(?:\s*:|\s*\(|\s+[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?\s*:)|else(?:\s+if\s*\(|\s*\{)|(?:try|finally|do)\s*\{|(?:const|let|var)\s+[A-Za-z_$]|(?:async\s+)?function\b|class\s+[A-Za-z_$]|throw\s+new\b|return\s+(?:[A-Za-z_$([{!'"`]|$)|(?:import|export)\s+(?:default\b|type\b|\{|\*|[A-Za-z_$][\w$]*\s+(?:from|=))|raise\s+[A-Za-z_]|def\s+[A-Za-z_]\w*\s*\(|[{}]|\/\/|\/\*|\*\s|(?:console|assert)\.[A-Za-z_$][\w$]*\s*\()/;
const exceptionHandlerBefore = /(?:(?:^(?:[+-]|\d+\s*[:|]?)|\\n[+-]?|[;:|])\s*except\*?(?:\s+(?:(?:[A-Za-z_][\w.]*\s+as\s+)|(?:[A-Za-z_][\w.]*\.)?)|\s*\([^)\n]{0,60}(?:\)\s*as\s+)?)|\bcatch\s*\([^)\n]{0,60})$/;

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

function skipJsonWs(text, i) {
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) break;
    i++;
  }
  return i;
}

function scanJsonStringEnd(text, start) {
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 34) return i + 1;
    i += ch === 92 ? 2 : 1;
  }
  return -1;
}

function scanJsonValueEnd(text, start) {
  let i = skipJsonWs(text, start);
  const ch = text.charCodeAt(i);
  if (ch === 34) return scanJsonStringEnd(text, i);
  if (ch !== 123 && ch !== 91) {
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 44 || c === 125 || c === 93 || c === 32 || c === 9 || c === 10 || c === 13) break;
      i++;
    }
    return i;
  }
  let depth = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      i = scanJsonStringEnd(text, i);
      if (i < 0) return -1;
      continue;
    }
    if (c === 123 || c === 91) depth++;
    else if (c === 125 || c === 93) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

function isPositiveJsonNumber(raw) {
  return typeof raw === "string" && !raw.startsWith("-") && /[1-9]/.test(raw.split(/[eE]/, 1)[0]);
}

// JSON.parse already validated the input. Walk source spans only for records
// that can produce a diagnostic. A repeated key makes the observation ambiguous.
function jsonDiagnostic(text, start, value) {
  if (!value || text[start] !== "{") return;
  const error = value.error ?? value.failure ?? (Array.isArray(value.errors) ? value.errors[0] : undefined);
  const severe = typeof value.level === "string" && /^(?:error|fatal|critical)$/i.test(value.level);
  if (!error && !severe && typeof value.failed !== "number") return;
  const key = value.error != null ? "error" : value.failure != null ? "failure" : "errors";
  let failed, errorStart, count = 0;
  for (const member of jsonMembers(text, start)) {
    count++;
    if (member.key === "failed" && typeof value.failed === "number") failed = text.slice(member.start, member.end);
    if (member.key === key) errorStart = member.start;
  }
  if (count !== Object.keys(value).length) return;
  if (typeof error === "string" && error.trim() && !/^(?:0|false|none|null)$/i.test(error.trim())) return error;
  if (error && typeof error === "object" && !Array.isArray(error)) {
    if (key === "errors") errorStart = skipJsonWs(text, errorStart + 1);
    let fields = 0;
    for (const member of jsonMembers(text, errorStart)) fields++;
    if (fields !== Object.keys(error).length) return;
    if (typeof error.message === "string" && error.message.trim()) return error.message;
  }
  if (severe || isPositiveJsonNumber(failed)) {
    if (typeof value.message === "string" && value.message) return value.message;
    if (severe) return `level=${value.level}`;
    // Do not shorten a number into another valid number at the snippet limit.
    if (failed.length <= 193) return `failed=${failed}`;
  }
}

function* jsonMembers(text, start) {
  const object = text[start] === "{";
  let i = skipJsonWs(text, start + 1);
  while (i < text.length && text[i] !== "}" && text[i] !== "]") {
    let key;
    if (object) {
      const end = scanJsonStringEnd(text, i);
      key = JSON.parse(text.slice(i, end));
      i = skipJsonWs(text, skipJsonWs(text, end) + 1);
    }
    const end = scanJsonValueEnd(text, i);
    if (end <= i) return;
    yield { key, start: i, end };
    i = skipJsonWs(text, end);
    if (text[i] !== ",") return;
    i = skipJsonWs(text, i + 1);
  }
}

function structured(text, lines, settings, estimate, highlight) {
  if (!/^\s*[[{]/.test(text)) return;
  const enhanced = settings.adaptivePreview || settings.precisePreview || settings.multiDiagnostics;
  const maxExamples = settings.multiDiagnostics ? 3 : 1;
  const diagnostics = new Map();
  const collect = (failure, position) => {
    if (!failure || diagnostics.size >= maxExamples) return;
    const snippet = sliceSafe(failure, 0, 200);
    if (!diagnostics.has(snippet)) diagnostics.set(snippet, position);
  };
  const suffix = () => Array.from(diagnostics, ([message, pos]) => `\n[diagnostic @ ${pos}] ${message}`).join("");
  const sample = (v) => sliceSafe(JSON.stringify(v) ?? "", 0, 500);
  const keys = (v) => sliceSafe(Object.keys(v).slice(0, 32).join(", "), 0, 500);
  try {
    const obj = JSON.parse(text);
    const table = highlight && tablePreview(text, obj);
    if (table && table.length <= 1000 && estimate(table) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS / 2) return table;
    if (Array.isArray(obj)) {
      if (enhanced) {
        let index = 0;
        for (const { start } of jsonMembers(text, skipJsonWs(text, 0))) {
          collect(jsonDiagnostic(text, start, obj[index]), `index ${index}`);
          if (diagnostics.size >= maxExamples) break;
          index++;
        }
      }
      if (estimate || enhanced) return jsonArrayEdges(text, obj.length).replace("\n", () => suffix() + "\n");
      return `JSON array (${obj.length})${suffix()}\nFirst: ${sample(obj[0])}\nLast: ${sample(obj.at(-1))}`;
    }
    if (enhanced) collect(jsonDiagnostic(text, skipJsonWs(text, 0), obj), "root");
    return `JSON object keys: ${keys(obj)}${suffix()}\nSample: ${estimate ? jsonSample(text.trimStart(), 1000) : sliceSafe(text.trimStart(), 0, 1000)}`;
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
    // Check record shape without parsing every row. Never renumber blank lines.
    if (enhanced) {
      let remaining = 1024 * 1024, attempts = 32;
      for (const [index, raw] of lines.entries()) {
        const line = raw.trim();
        if (!line) continue;
        if (!line.startsWith("{") || !line.endsWith("}")) return;
        if (diagnostics.size === maxExamples || attempts <= 0 || line.length > remaining ||
            !line.includes("\\u") && !/"(?:error|errors|failure|failed)"\s*:\s*(?!\s|false|null|0(?:\.0+)?(?:[eE][+-]?\d+)?(?=\s*[,}])|\[\s*\]|"")|"level"\s*:\s*"(?:error|fatal|critical)"/i.test(line)) continue;
        attempts--;
        remaining -= line.length;
        collect(jsonDiagnostic(line, 0, JSON.parse(line)), `line ${index + 1}`);
      }
    }
    const sampled = enhanced && records.length > 32 ? " [sampled]" : "";
    return `NDJSON (${records.length} records) keys: ${keys(first)}${sampled}${suffix()}\nFirst: ${estimate ? jsonSample(records[0], 700) : sliceSafe(records[0], 0, 700)}\nLast: ${estimate ? jsonSample(records.at(-1), 700) : sliceSafe(records.at(-1), 0, 700)}`;
  } catch {}
}

function stockExcerpt(lines, headLimit) {
  const head = sliceSafe(lines.slice(0, 30).join("\n"), 0, headLimit);
  const last = lines.slice(-35).join("\n");
  const tail = sliceSafe(last, Math.max(0, last.length - 1750), last.length);
  const error = lines.findIndex((line) => stockDiagnostic.test(line));
  const parts = [head];
  if (error >= 0) {
    const at = lines[error].search(stockDiagnostic);
    parts.push(`[first error @ line ${error + 1}] ${sliceSafe(lines[error], Math.max(0, at - 150), at + 450)}`);
  }
  parts.push(
    lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]",
    tail,
  );
  return parts.join("\n");
}

// Locate the diagnostic once. A narrower excerpt keeps the match itself
// while giving up both context around it and bytes at the log edges.
function logExcerpt(lines) {
  const head = lines.slice(0, 30).join("\n").slice(0, 1500);
  const tail = lines.slice(-35).join("\n").slice(-1750);
  const error = lines.findIndex(line => stockDiagnostic.test(line));
  const at = error >= 0 ? lines[error].search(stockDiagnostic) : -1;
  const omitted = lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]";
  return (width = 1500) => {
    const parts = [head.slice(0, width)];
    if (error >= 0) {
      const before = Math.min(150, Math.floor(width / 3));
      const after = Math.min(450, Math.max(48, width));
      parts.push(`[first error @ line ${error + 1}] ${lines[error].slice(Math.max(0, at - before), at + after)}`);
    }
    return [...parts, omitted, tail.slice(-Math.ceil(width * 7 / 6))].join("\n");
  };
}

function shellInterrupted(result) {
  const { value } = result;
  return result.isError || result.error || value?.error || value?.timedOut || value?.stopped != null ||
    value?.aborted || value?.signal || value?.sandbox?.denied;
}

// Only parse complete, bounded records. Keep coordinates in the original output.
function mixedOutline(lines) {
  const patches = [], records = [];
  let attempts = 0, remaining = 1024 * 1024;
  for (const [i, raw] of lines.entries()) {
    if (patches.length === 4 && records.length === 3) break;
    const line = stripAnsi(raw).trim();
    if (patches.length < 4 && /^(?:diff --git |@@ -\d+|\*\*\* (?:Update|Add|Delete) File: )/.test(line))
      patches.push(`L${i + 1} ${sliceSafe(line, 0, 125)}`);
    if (records.length >= 3 || attempts >= 32 || line.length > remaining || !/[}\]]$/.test(line)) continue;
    const start = line.search(/[[{]/);
    if (start < 0 || start > 120) continue;
    remaining -= line.length;
    attempts++;
    try {
      const value = JSON.parse(line.slice(start));
      const array = Array.isArray(value);
      const item = array ? value[0] : value;
      const keys = item && typeof item === "object" ? Object.keys(item).slice(0, 12) : [];
      const error = item?.error ?? item?.message ?? item?.failure;
      const detail = typeof error === "string" ? ` ${sliceSafe(error, 0, 100)}` : "";
      records.push(`L${i + 1} JSON${array ? `[${value.length}]` : ""} keys: ${sliceSafe(keys.join(", "), 0, 100)}${detail}`);
    } catch { /* Not a complete JSON record. */ }
  }
  return [...patches, ...records].join("\n");
}

// Excerpt widths are measured after ANSI removal. Archive columns refer to raw UTF-16.
function rawColumn(line, visible) {
  if (!line.includes("\x1b")) return visible;
  let column = visible;
  for (const match of line.matchAll(ansi)) {
    if (match.index > column) break;
    column += match[0].length;
  }
  return column;
}

function preciseExcerpt(lines, multiple, headLimit, tailLimit, hint) {
  const head = sliceSafe(lines.slice(0, 30).map(stripAnsi).join("\n"), 0, headLimit);
  const tailJoined = lines.slice(-35).map(stripAnsi).join("\n");
  const tail = tailJoined.length > tailLimit ? sliceSafe(tailJoined, tailJoined.length - tailLimit, tailJoined.length) : tailJoined;
  const prefix = head.split("\n"), suffix = tail.split("\n");
  const left = prefix.length - 1, right = lines.length - suffix.length;
  const from = rawColumn(lines[left], prefix.at(-1).length);
  const to = rawColumn(lines[right], stripAnsi(lines[right]).length - suffix[0].length);
  if (left > right || (left === right && from >= to)) return lines.map(stripAnsi).join("\n");
  const gap = `[omitted [L${left + 1}:C${from}, L${right + 1}:C${to}) UTF-16, zero-based columns]`;
  let firstWeak = null;
  const examples = new Map();
  let strongLines = 0;
  let firstStrong = null;
  for (let i = 0; i < lines.length; i++) {
    const line = stripAnsi(lines[i]);
    if (!diagnosticHint.test(line)) continue;
    const strong = matchDiagnostics(line, strongDiagnostics);
    if (strong) {
      firstStrong ??= { line: i, ...strong };
      if (!multiple) break;
      strongLines++;
      const snippet = sliceSafe(line, Math.max(0, strong.index - 32), strong.index + 130).trim();
      if (examples.size < 3 && !examples.has(snippet)) examples.set(snippet, i + 1);
      continue;
    }
    if (!firstWeak) {
      const weak = matchDiagnostics(line, weakDiagnostics);
      if (weak) firstWeak = { line: i, ...weak };
    }
  }
  const hit = firstStrong
    ? { ...firstStrong, first: !firstWeak }
    : firstWeak
      ? { ...firstWeak, first: true }
      : null;
  const parts = [head];
  if (hint && hit) hint.line = hit.line + 1;
  if (multiple && strongLines > 1) {
    parts.push(`[strong diagnostic lines: ${strongLines}]`);
    for (const [snippet, number] of examples) parts.push(`[diagnostic @ line ${number}] ${snippet}`);
  } else if (hit) {
    const line = stripAnsi(lines[hit.line]);
    const start = Math.max(0, hit.index - 150);
    const end = Math.min(line.length, hit.index + hit.length + 450);
    const label = hit.first ? "first error" : "diagnostic";
    const snippet = `${start > 0 ? "… " : ""}${sliceSafe(line, start, end)}${end < line.length ? " …" : ""}`;
    parts.push(`[${label} @ line ${hit.line + 1}] ${snippet}`);
  }
  parts.push(gap, tail);
  return parts.join("\n");
}

function sliceSafe(text, start, end) {
  if (start > 0 && start < text.length) {
    const unit = text.charCodeAt(start);
    if (unit >= 0xdc00 && unit <= 0xdfff && text.charCodeAt(start - 1) >= 0xd800 && text.charCodeAt(start - 1) <= 0xdbff) start--;
  }
  if (end > start && end < text.length) {
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdbff && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
  }
  return text.slice(start, end);
}

function tokenAround(line, start, end) {
  const stop = /[\s"'`()[\]{}<>,;]/;
  let left = start, right = end;
  while (left > 0 && !stop.test(line[left - 1])) left--;
  while (right < line.length && !stop.test(line[right])) right++;
  return line.slice(left, right);
}

function pathLike(token) {
  const bare = token.replace(/[,:;.?!]+$/, "");
  return /[\\/]/.test(token) || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(bare);
}

function isSourceLine(line) {
  const trimmed = line.trimStart();
  if (sourceLine.test(trimmed)) return true;
  const stripped = trimmed.replace(codePrefix, "");
  return stripped !== trimmed && sourceLine.test(stripped);
}

function matchDiagnostics(line, patterns) {
  if (isSourceLine(line)) return null;
  let best = null;
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    for (const match of line.matchAll(pattern)) {
      const index = match.index;
      const text = match[0];
      const length = text.length;
      const beforeStart = Math.max(0, index - 80);
      const beforeWindow = (beforeStart > 0 ? "a" : "") + line.slice(beforeStart, index);
      if (exceptionHandlerBefore.test(beforeWindow)) continue;
      if (zeroBefore.test(line.slice(0, index))) continue;
      if (genericKeyword.test(text) && zeroAfter.test(line.slice(index + length))) continue;
      if (!/[\s[\]]/.test(text) && !/(?:Error|Exception|error|fatal|panic):$/.test(text) && pathLike(tokenAround(line, index, index + length)))
        continue;
      if (!best || index < best.index || (index === best.index && length > best.length))
        best = { index, length };
    }
  }
  return best;
}

// The host retains isError when content is replaced, but successful tool dispatch
// can still carry a non-zero shell exit code. Its value is not in the session log.
function shellExitMarker(name, result, text) {
  if (result.isError || !["bash", "pwsh", "shell"].includes(name)) return "";
  const value = result.value;
  if (value?.kind && value.kind !== "foreground") return "";
  const code = value?.kind === "foreground" ? value.exitCode : exitCodeOf(text);
  if (!Number.isSafeInteger(code)) return "";
  if (code === 0 && shellInterrupted(result)) return "";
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
  const pending = new Map(), seen = new Set();
  for (const { type, data } of dispatches) {
    const { name, subCallId } = data;
    if (!searches.has(name) || typeof subCallId !== "string" || !subCallId.trim()) return false;
    if (type === "tool/ptc-dispatch-start") {
      if (seen.has(subCallId)) return false;
      seen.add(subCallId);
      pending.set(subCallId, name);
    } else {
      if (type !== "tool/ptc-dispatch" || data.isError !== false || data.error || pending.get(subCallId) !== name) return false;
      pending.delete(subCallId);
    }
  }
  return pending.size === 0;
}

export function previewBody(text, lines, isError, settings, scale = 1, hint) {
  const structuredBody = !isError && structured(text, lines, settings);
  if (structuredBody) return structuredBody;
  const outline = settings.mixedPreview && mixedOutline(lines);
  // Spend the head budget on the outline, retaining diagnostics and terminal output.
  const head = Math.round(1500 * scale);
  const headLimit = outline ? Math.max(0, head - 1 - outline.length) : head;
  const body = settings.adaptivePreview || settings.precisePreview || settings.multiDiagnostics
    ? preciseExcerpt(lines, settings.multiDiagnostics, headLimit, Math.round(1750 * scale), hint) : stockExcerpt(lines, headLimit);
  return outline ? outline + "\n" + body : body;
}

// The managed FIFO is shared by all sessions using the same shadow root.
// Its latest write also fences all earlier writes on that worker.
const metricsByRoot = new Map();
export function pendingIngressMetrics() {
  return metricsByRoot.get(shadowDirectory());
}

// Direct callers retain the synchronous contract. The tools hook dispatches the same plan to its worker.
export function offload(engine, exec, result, controller, settings) {
  if (pendingIngressMetrics()) return; // A synchronous caller cannot wait for root rotation.
  const plan = prepareOffload(engine, exec, result, controller, settings);
  if (!plan) return;
  const { agent } = exec;
  if (archiveIngress(agent.session, plan.archive, () => engine.shadowProtection(controller.state, agent.session)))
    return plan.publish();
}

export function prepareOffload(engine, exec, result, controller, settings, revisionNotice, previousRead) {
  if (paused(controller.state)) return;
  const { name, callId, agent } = exec;
  const dispatches = name === "run_code" ? ptcDispatches(agent?.session, callId) : [];
  const read = previousRead ?? readIngress(exec, result, dispatches, settings.extendedReads);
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
  const large = text.length > 200000;
  const request = controller.state?.guardedRequest;
  // The prepared route can lead the logged tool call. When its usage
  // anchor was reset, price the guarded result against the actual session
  // without feeding the logged route's cost back into fold pressure.
  const latest = controller.latest || (request && !read && !large
    ? engine.ctx.tokenMeter.measure(agent.session).totalTokens : 0);
  const base = read
    ? readCap
    : computeBashIngressThreshold(
        controller.rates, cw, latest, policy.getCarrySteps(),
        POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS, policy.getOffloadPrior(), readCap,
      );
  const dynamicThreshold = result.isError ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, base) : base;
  const threshold = settings.ingressMinTokens > 0 ? Math.max(dynamicThreshold, settings.ingressMinTokens) : dynamicThreshold;
  const candidate = request && !large && !read && policy.settings.preset === "latest" &&
    pressureCandidate(exec, result, text, dispatches);
  const floor = candidate
    ? Math.min(threshold, Math.max(settings.ingressMinTokens || 0, 2 * POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS))
    : threshold;
  if (!large && Buffer.byteLength(text) * 2 < floor) return;
  const modern = policy.settings.preset !== "paper-v1";
  const priceBlocks = content => {
    if (content.length === 1 && content[0].type === "text") return controller.estimate(content[0].text);
    const cost = engine.ctx.tokenMeter.estimateMessage({ role: "user", content });
    if (!Number.isSafeInteger(cost) || cost < 1) throw Error("Invalid content price");
    return cost;
  };
  const total = modern ? priceBlocks(result.content) : controller.estimate(text);
  if (!large && total <= floor) return;
  const lines = text.split("\n");
  const receipt = !result.isError && (!result.value?.kind || result.value.kind === "promoted")
    ? backgroundJobReceipt(text, name) : undefined;
  // Reuse Penro’s deduplicated feedback. More rereads buy more context; a
  // higher cache write price reduces only the optional half of the excerpt.
  const prior = settings.adaptivePreview ? policy.getOffloadPrior() : 0;
  const scale = settings.adaptivePreview
    ? 0.5 + 0.5 * Math.sqrt(prior / POLICY_PRIORS.OFFLOAD_Q_MAX / Math.max(1, cw)) : 1;
  const hint = {};
  const shell = ["bash", "pwsh", "shell"].includes(name);
  const interrupted = shell && shellInterrupted(result);
  const terminal = modern && shell && !receipt && (!result.value?.kind || result.value.kind === "foreground") &&
    terminalStatus(text);
  // Strip even an untrusted printed success from the sample. A timeout or
  // error must never turn into a successful footer or numeric evidence.
  const marker = receipt ? "\n" + receipt.marker : shellExitMarker(name, result, text) ||
    (terminal && (!interrupted || terminal.code !== 0) ? "\n" + terminal.marker : "");
  // Lexical sampling is safe for an unsuccessful command. Only a successful
  // observation may supply numeric evidence or a revision comparison.
  const successful = !marker || marker === "\n[exit code: 0]" ||
    (terminal?.code === 0 && marker === "\n" + terminal.marker);
  const eligible = modern && !result.isError && !interrupted && successful && (!terminal || terminal.code === 0);
  const raw = terminal ? terminal.body : text;
  const rawLines = raw === text ? lines : raw.split("\n");
  const sample = modern
    ? structured(raw, rawLines, settings, controller.estimate, eligible)
    : !result.isError && structured(text, lines, settings);
  const withoutStatus = text => marker && text.trimEnd().endsWith(marker)
    ? text.trimEnd().slice(0, -marker.length).replace(/\r$/, "") : text;
  const enhanced = settings.mixedPreview || settings.precisePreview || settings.adaptivePreview || settings.multiDiagnostics;
  const excerpt = !sample && (enhanced
    ? (width = modern && settings.adaptivePreview ? 480 : 1500) => previewBody(raw, rawLines, true, settings, scale * width / 1500, hint)
    : logExcerpt(rawLines));
  let body = withoutStatus(sample || excerpt());
  const notice = eligible && revisionNotice?.text;
  // A verified comparison stands alone. An unverified predecessor warning
  // belongs with the current snapshot, never a value from a previous call.
  if (notice) body = revisionNotice.compared ? notice : notice + "\n" + body;
  // Price what will actually enter history, including the pointer, status,
  // and savings digits. Optional samples yield to complete coverage.
  const target = "ingress:" + callId;
  const range = settings.adaptivePreview && hint.line ? {offset: Math.max(1, hint.line - 1), limit: 3} : {offset: 1, limit: 120};
  const example = JSON.stringify({action: "read", target, ...range});
  const lookup = JSON.stringify({action: "read", target, query: "..."});
  const guidance = settings.adaptivePreview
    ? `If evidence is missing, use live_compact_context ${hint.line ? example + " near the diagnostic or " : ""}${lookup} for a literal search. Only read searches this archive.`
    : `call live_compact_context ${example} or ${lookup} for omitted lines.`;
  const other = result.content.filter(b => b.type !== "text");
  const price = (summary, rows = "") => {
    if (marker && rows) {
      summary += "\n" + rows;
      rows = "";
    }
    const frame = saved =>
      `${summary}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines / ~${total} tokens (${saved} saved). Verbatim output archived as ${target} — ${guidance}]${marker}`;
    const blocksFor = text => [{ type: "text", text }, ...(rows ? [{ type: "text", text: rows }] : []), ...other];
    const measure = text => modern ? priceBlocks(blocksFor(text)) : controller.estimate(text);
    // The displayed savings can change the price of the frame itself.
    // Preserve paper's original two measurements. Modern frames must agree
    // with their emitted block cost, including across a digit boundary.
    let saved = total - measure(frame(total));
    for (let pass = 0; pass < 2; pass++) {
      const preview = frame(saved);
      const content = blocksFor(preview);
      const cost = modern ? priceBlocks(content) : controller.estimate(preview);
      if (!modern || saved === total - cost) {
        const rendered = rows ? preview + "\n" + rows : preview;
        return { content, cost, rendered, bodyTokens: () => measure(summary + marker) };
      }
      saved = total - cost;
    }
    return { cost: Infinity }; // Unstable price: try the next smaller preview.
  };
  const budget = POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS;
  let selected, gap;
  if (eligible && !large) {
    const table = numericTable(raw);
    if (table?.complete) {
      // Try the full combination first, then shed redundant samples before
      // sacrificing the comparison. Never truncate a range or a literal.
      const summaries = [];
      if (sample && sample.includes(table.first) && sample.includes(table.last))
        summaries.push(notice ? notice + "\n" + sample : sample);
      // Provenance is mandatory even when the optional sample is dropped.
      summaries.push(notice || "Structured tool result");
      for (const summary of summaries) {
        const full = price(summary, table.text);
        if (full.cost <= budget) { selected = full; break; }
      }
    }
    if (table && !selected) {
      // A bare original would also discard the warning on a large window.
      if (!notice && !candidate && total <= tableBudget(controller.contextWindow) &&
          engine.tableFits?.(agent, controller, total)) return;
      gap = incomplete;
      if (!table.complete && revisionNotice?.compared && notice && sample) {
        const combined = price([notice, sample, gap].join("\n"));
        if (combined.cost <= budget) selected = combined;
      }
    }
  } else if (eligible && large && sample) {
    gap = "[incomplete large result: read the original before using omitted rows]";
  }
  selected ??= price(gap ? body + "\n" + gap : body);
  if (modern && selected.cost > budget) {
    // Keep the first diagnostic and terminal status when clipping log edges.
    // Never cut a structured literal or drop a mandatory provenance warning.
    if (excerpt && !notice && !gap) {
      // The ID occurs four times and the block overhead is meter-specific.
      // Try the usual compact size first, then fit the full emitted frame.
      const clipped = width => price(withoutStatus(excerpt(width)).toWellFormed());
      selected = clipped(480);
      if (selected.cost > budget) {
        let lo = 1, hi = 479;
        while (lo <= hi) {
          const width = Math.floor((lo + hi) / 2);
          const trial = clipped(width);
          if (trial.cost <= budget) {
            selected = trial;
            lo = width + 1;
          } else hi = width - 1;
        }
      }
    } else {
      selected = price([notice, gap || "[partial result: read the original]"].filter(Boolean).join("\n"));
    }
    if (selected.cost > budget) return;
  }
  const { content, cost, rendered } = selected;
  const bodyTokens = selected.bodyTokens();
  if (cost >= total) return;
  const priced = large || read || (total > threshold && shouldOffloadMeasuredIngress(
    controller.rates, cw, latest, policy.getCarrySteps(), total, cost, policy.getOffloadPrior(), readCap, bodyTokens,
  ));
  if (!priced && (!candidate || total < 2 * measuredPreviewFloorBase(cost, bodyTokens) ||
      !engine.avoidsGuardedPressure(agent, request, total, cost))) return;
  // Check before a possible UTF-8 transfer replaces unpaired surrogates.
  if (!text.isWellFormed()) return;
  const extra = {
    lengths: blocks.map((b) => b.text.length),
    resultFrom: agent.session.seq,
    previewSha256: createHash("sha256").update(rendered).digest("hex"),
  };
  const details = {
    ...(settings.adaptivePreview ? { previewTokens: cost, rereadPrior: prior, cacheWriteMultiplier: cw, previewScale: scale } : {}),
    target, ingressSavedTokens: total - cost, ...(!priced ? { reason: "append-only-pressure" } : {}),
  };
  const current = () => !exec.signal?.aborted && !paused(controller.state) &&
    controller.policy === policy && !controller.sealed(exec);
  return {
    archive: { target, body: text, extra },
    details, current, read,
    publish(record) {
      if (!current()) return;
      controller.pending.set(target, policy.settings.preset === "experimental" ? policy.registerOffload() : controller.steps);
      // Eviction drops only the reference; its recorded trial remains unchanged.
      if (policy.settings.preset === "experimental")
        while (controller.pending.size > MAX_TRACKED_OFFLOADS)
          controller.pending.delete(controller.pending.keys().next().value);
      const metrics = controller.log("ingress-offload", details, record);
      if (metrics) {
        const root = shadowDirectory();
        metricsByRoot.set(root, metrics);
        const clear = () => {
          if (metricsByRoot.get(root) === metrics) metricsByRoot.delete(root);
        };
        metrics.then(clear, clear);
      }
      return {
        kind: "accept",
        content,
      };
    },
  };
}
