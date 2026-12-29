import { jsonFields } from "./penro-json-fields.js";

// Numeric data is selected by the original tool result, never the next user
// message. A range describes every source row, not a sample.
const coverage = "Complete JSON rows (zero-based inclusive ranges):";
export const incomplete = "[incomplete numeric data: read this original; earlier results cannot supply missing rows]";
const classified = new WeakMap();

export function tableBudget(window) {
  return Math.min(24000, Math.floor((Number.isSafeInteger(window) && window > 0 ? window : 96000) / 8));
}

// JSON.parse is a validity check only. Locate numbers outside strings and
// top-level separators in the original text. Never round-trip through Number.
function scan(raw, collect) {
  if (raw.length > 200000 || !/^\s*[[{]/.test(raw)) return;
  let array, lines;
  try {
    array = Array.isArray(JSON.parse(raw));
  } catch {
    lines = raw.split("\n").filter(s => s.trim());
    if (lines.length < 2 || lines.length > 8192) return;
    try {
      if (!lines.every(line => line.trimStart().startsWith("{") && JSON.parse(line))) return;
    } catch { return; }
  }
  let numeric = false, quoted = -1, depth = 0, start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quoted >= 0) {
      // A large string inside a structured log is not a numeric table.
      if (i - quoted > 384) return;
      if (ch === "\\") i++;
      else if (ch === '"') quoted = -1;
    } else if (ch === '"') quoted = i;
    else if (ch >= "0" && ch <= "9") numeric = true;
    else if (ch === "[" || ch === "{") {
      if (array && depth === 0) start = i + 1;
      depth++;
    } else {
      if (array && collect && depth === 1 && (ch === "," || ch === "]")) {
        collect(raw.slice(start, i).trim());
        start = i + 1;
      }
      if (ch === "]" || ch === "}") depth--;
    }
  }
  if (!numeric) return;
  if (lines && collect) for (const line of lines) collect(line.trim());
  return true;
}

// Infer only literal, zero-based row indexes. Check the complete source text
// when extending a range, including escaping, punctuation and number spelling.
const variable = "{{i}}";
function template(a, b, index) {
  const left = a.split(/([0-9]+)/), right = b.split(/([0-9]+)/);
  if (left.length !== right.length) return;
  for (let i = 0; i < left.length; i++) {
    if (left[i] === right[i]) continue;
    if (left[i] !== String(index - 1) || right[i] !== String(index)) return;
    left[i] = variable;
  }
  return left.join("");
}

// Bound work and transient allocations independently of the token budget.
// Ranges can be cheap even if there are many of them.
const maxCandidateChars = 32768;

const header = coverage + " Expand {{i}} as the decimal row index in each range.";

// Replace only arrays whose complete row representation was verified. Keep
// every other field (including units, IDs and uncompressed siblings) verbatim.
function envelope(raw) {
  if (raw.includes("{{rows:") || raw.includes(variable)) return;
  const fields = jsonFields(raw);
  if (!fields) return;
  const sections = [];
  let frame = "", cursor = 0, size = 0, first, last;
  for (const [path, { start, end }] of fields) {
    if (raw[start] !== "[") continue;
    const part = ranges(raw.slice(start, end));
    if (!part?.complete) continue;
    const ref = `{{rows:${sections.length}}}`;
    frame += raw.slice(cursor, start) + ref;
    const section = `${ref} at ${path}:\n${part.text}`;
    size += section.length;
    if (size + frame.length > maxCandidateChars) return;
    sections.push(section);
    first ??= part.first;
    last = part.last;
    cursor = end;
  }
  if (!sections.length) return;
  frame += raw.slice(cursor);
  const text = [header + " Substitute each expanded array into its envelope slot.", "Envelope: " + frame, ...sections].join("\n");
  if (text.length <= maxCandidateChars) return { complete: true, text, first, last };
}

function ranges(raw) {
  const runs = [];
  let index = 0, length = 0, overflow = false, first, last;
  function collect(text) {
    if (overflow) return;
    if (!index) first = text;
    last = text;
    if (text.length > maxCandidateChars || text.includes(variable) || text.includes("\n")) { overflow = true; return; }
    const prev = runs.at(-1);
    if (prev && prev.text.replaceAll(variable, String(index)) === text) prev.last = index;
    else {
      const pattern = prev && prev.first === index - 1 ? template(prev.text, text, index) : undefined;
      if (pattern) {
        if (pattern.replaceAll(variable, String(index - 1)) !== prev.text ||
            pattern.replaceAll(variable, String(index)) !== text) { overflow = true; return; }
        length += pattern.length - prev.text.length;
        prev.text = pattern;
        prev.last = index;
      } else {
        length += text.length;
        runs.push({ first: index, last: index, text });
      }
      if (length + 4 * runs.length > maxCandidateChars) overflow = true;
    }
    index++;
  }
  if (!scan(raw, collect)) return;
  if (!index && !overflow && raw.trimStart().startsWith("{") && raw.includes("[")) return { envelope: true };
  if (overflow || !runs.length || runs.length === index) return { complete: false };
  // Verify the final representation against source slices, including both
  // members of a newly inferred pair. Do not depend on JSON numeric equality.
  let i = 0, r = 0, exact = true;
  scan(raw, source => {
    const run = runs[r];
    if (!run || i < run.first || i > run.last || run.text.replaceAll(variable, String(i)) !== source) exact = false;
    if (i++ === run?.last) r++;
  });
  if (!exact || i !== index || r !== runs.length) return { complete: false };
  const rows = runs.map(({ first, last, text }) =>
    `[${first === last ? first : first + ".." + last}] ${text}`);
  return { complete: true, text: rows.join("\n"), first, last };
}

export function numericTable(raw) {
  const part = ranges(raw);
  if (part?.envelope) return envelope(raw) ?? { complete: false };
  if (part?.complete) part.text = header + "\n" + part.text;
  return part;
}

// Only recognize a standalone terminal line, never a quoted status inside JSON.
export function terminalStatus(text) {
  const match = /\r?\n(\[exit code:\s*(-?\d+)\s*\]|\[Command finished with exit code\s+(-?\d+)\]|exit_code=\s*(-?\d+))\s*$/.exec(text);
  if (!match) return;
  const code = Number(match[2] ?? match[3] ?? match[4]);
  if (Number.isSafeInteger(code)) return { code, marker: match[1], body: text.slice(0, match.index).trimEnd() };
}

function isTable(event) {
  if (event?.type !== "tool/result" || event.data?.message?.isError) return false;
  if (classified.has(event)) return classified.get(event);
  const { content, toolCallId } = event.data.message;
  const terminal = terminalStatus(content?.at(-1)?.text ?? "");
  if (terminal && terminal.code !== 0) return false;
  const tail = content?.[0]?.text?.slice(-4096);
  const footer = toolCallId && tail?.lastIndexOf(`\n[shadow:ingress:${toolCallId}]\n[Live Compact ingress preview: `);
  // The pointer and gap are the only visible evidence of an unrepresentable
  // newer result. Keep them in the same newest-first budget as intact rows.
  const partial = footer > 0 && (tail.slice(0, footer).endsWith(incomplete) ||
    tail.slice(0, footer).endsWith("[incomplete large result: read the original before using omitted rows]"));
  const yes = partial || (Array.isArray(content) && content.some(b => b.type === "text" && typeof b.text === "string" &&
    (b.text.startsWith(coverage) || (b.text.includes("\n[Live Compact ingress preview: ") &&
      b.text.includes("\n" + coverage)) || scan(terminal && b === content.at(-1) ? terminal.body : b.text))));
  classified.set(event, yes);
  return yes;
}

// A cut or fold excludes the entire assistant batch, even if only one
// result is numeric. Price each settled batch once in surface order, newest
// first. A missing price or an incomplete pairing cannot buy protection.
export function retainedTables(session, measurement, window) {
  const keep = new Set();
  let room = tableBudget(window ?? session.requestContext?.()?.contextWindow);
  const prices = new Map(measurement.nodes.map(n => [n.seq, n.tokens]));
  const nodes = session.surface.nodes;
  for (let i = nodes.length - 1; i > 0 && room > 0; i--) {
    if (session.eventAt(nodes[i])?.type !== "tool/result") continue;
    const end = i;
    const numeric = [];
    while (i >= 0 && session.eventAt(nodes[i])?.type === "tool/result") {
      if (isTable(session.eventAt(nodes[i]))) numeric.push(nodes[i]);
      i--;
    }
    if (!numeric.length || i < 0) continue;
    const assistant = session.eventAt(nodes[i]);
    if (assistant?.type !== "assistant/message") continue;
    const calls = assistant.data.message.content.filter(b => b.type === "tool-call");
    if (calls.length !== end - i) continue;
    const ids = new Set(calls.map(call => call.id));
    let cost = 0;
    for (let j = i; j <= end; j++) {
      const tokens = prices.get(nodes[j]);
      if (!Number.isSafeInteger(tokens) || tokens < 1 ||
          (j > i && !ids.delete(session.eventAt(nodes[j]).data.message.toolCallId))) {
        cost = Infinity;
        break;
      }
      cost += tokens;
    }
    if (cost > room) break;
    room -= cost;
    for (const seq of numeric) keep.add(seq);
  }
  return keep;
}
