import { jsonFields } from "./penro-json-fields.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { exitCodeOf } from "./plan.js";
import { terminalStatus } from "./penro-tables.js";
import { validArchiveId, validId } from "./penro-ids.js";
import { loadWorkerIngress } from "./penro-vault.js";

const maxChars = 200000;
// At most three UTF-8 bytes per UTF-16 code unit (a surrogate pair uses four).
const maxArchiveBytes = maxChars * 3;
const token = id => validId(id) && id.length <= 80;
const revision = n => Number.isSafeInteger(n) && n >= 0;

// Preserve all bytes between outer separators. JSON.parse validates only;
// numeric spellings, duplicate fields and whitespace come from the source.
function rows(text) {
  if (typeof text !== "string" || text.length > maxChars || !text.isWellFormed()) return;
  let length;
  try { length = JSON.parse(text).length; } catch { return; }
  text = text.trim();
  if (text[0] !== "[" || !text.endsWith("]")) return;
  if (!length) return [];
  if (length > 8192) return;
  const values = [];
  let depth = 0, quoted = false, start = 1;
  for (let i = 1; i < text.length - 1; i++) {
    const c = text[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") depth--;
      else if (!depth && c === ",") {
        values.push(text.slice(start, i));
        start = i + 1;
      }
    }
  }
  values.push(text.slice(start, -1));
  if (values.length === length) return values;
}

// All start offsets refer to the original array. Walk it once so inserts
// cannot shift the coordinates of later replacements.
function splice(values, changes) {
  const output = [];
  let cursor = 0;
  for (const { start, remove, insert } of changes) {
    output.push(...values.slice(cursor, start), ...insert);
    cursor = start + remove;
  }
  return output.concat(values.slice(cursor));
}

function arrayFrame(text) {
  const open = text.indexOf("["), close = text.lastIndexOf("]");
  const empty = !text.slice(open + 1, close).trim();
  return [text.slice(0, empty ? close : open + 1), text.slice(close)];
}

function reconstruct(values, changes, frame) {
  const [open, close] = changes[0]?.frame ?? frame;
  return open + splice(values, changes).join(",") + close;
}

export function applyDelta(text, changes) {
  return reconstruct(rows(text), changes, arrayFrame(text));
}

// A unique literal row is a resynchronization point, not an object ID.
// Repeated rows can still match in place. The final reconstruction check
// is mandatory even when a single alignment looks obvious.
function differences(a, b) {
  const positions = new Map();
  let endA = a.length, endB = b.length;
  while (endA && endB && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  for (let j = 0; j < endB; j++) positions.set(b[j], positions.has(b[j]) ? -1 : j);
  const changes = [];
  let i = 0, j = 0;
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) { i++; j++; continue; }
    const start = i, current = j;
    while (i < endA) {
      const match = positions.get(a[i]);
      if (match >= current) { j = match; break; }
      const parallel = current + i - start;
      if (parallel < endB && a[i] === b[parallel]) { j = parallel; break; }
      // Repeated lines have no unique anchor. Prefer the suffix alignment,
      // then try a short local shift with two more matching literals.
      if (match === -1 && i + 2 < endA) {
        const fits = at => at >= current && at + 2 < endB && a[i] === b[at] &&
          a[i + 1] === b[at + 1] && a[i + 2] === b[at + 2];
        const right = i + endB - endA;
        if (fits(right)) { j = right; break; }
        let aligned;
        for (let shift = 1; shift <= 8 && aligned == null; shift++) {
          if (fits(parallel + shift)) aligned = parallel + shift;
          else if (fits(parallel - shift)) aligned = parallel - shift;
        }
        if (aligned != null) { j = aligned; break; }
      }
      i++;
    }
    if (i === endA) j = endB;
    changes.push({ start, current, remove: i - start, insert: b.slice(current, j) });
  }
  return changes;
}

export function tableDelta(before, after) {
  return verifiedEdits(rows(before), before, after);
}

function verifiedEdits(a, before, after) {
  const b = rows(after);
  if (!a || !b) return;
  const changes = differences(a, b);
  const original = arrayFrame(before), current = arrayFrame(after);
  if (!isDeepStrictEqual(original, current)) {
    if (!changes.length) changes.push({ start: 0, remove: 0, insert: [] });
    changes[0].frame = current;
  }
  if (reconstruct(a, changes, original) === after) return changes;
}

function predecessor(event, session, callId) {
  const start = event.sourceEventSeqs?.[0];
  if (event.type !== "tool/result" || event.surfaceOp !== "append" || event.data.message.isError ||
      event.sourceEventSeqs?.length !== 1 || !Number.isSafeInteger(start) || start < 0 || start >= event.seq ||
      !session.surface.nodes.includes(event.seq)) return;
  const call = session.eventAt(start);
  if (call?.type === "tool/call" && call.seq === start && call.data.callId === callId &&
      call.data.turn === event.data.turn && call.data.step === event.data.step) return call;
}

// A PTC program is comparable only when both executions have one and the
// same successfully settled child. Its output is still only an observation.
function childOf(session, call, end) {
  if (end - call.seq > 512) return;
  const id = call.data.callId;
  let start, child;
  for (let i = call.seq + 1; i < end; i++) {
    const event = session.eventAt(i);
    if (event?.seq !== i) return;
    if (event.type !== "tool/ptc-dispatch-start" && event.type !== "tool/ptc-dispatch") continue;
    const data = event.data;
    if (data.rootCallId !== id || data.parentCallId !== id || !data.name || !data.subCallId) return;
    if (event.type === "tool/ptc-dispatch-start") {
      if (start) return;
      start = data;
    } else {
      if (!start || child || data.isError !== false || data.error || start.subCallId !== data.subCallId ||
          data.name !== start.name || !isDeepStrictEqual(start.arguments, data.arguments)) return;
      child = data;
    }
  }
  return child;
}

function sameWindow(current, previous) {
  // Validate both line lists as strictly as direct reads. Only their
  // coordinates must agree, since the observed contents may have changed.
  return Boolean(readPair(previous, current));
}

function sameChild(session, current, previous, previousEnd) {
  const a = childOf(session, current, session.seq), b = childOf(session, previous, previousEnd);
  return a && b && a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments) &&
    (a.name !== "read" || sameWindow(a.meta, b.meta));
}

// Consult the nearest completed observation by the same tool only. A changed
// request, an interrupted read or an explicit table declaration is a boundary,
// not a reason to keep searching for a more convenient match.
function observed(exec, result, text) {
  const session = exec.agent.session;
  const file = exec.name === "read";
  if (!file && !/^\s*[[{]/.test(text)) return;
  const shell = ["bash", "pwsh", "shell"].includes(exec.name);
  if (shell && (result.value?.exitCode || result.value?.timedOut || result.value?.aborted || result.value?.stopped != null ||
      result.value?.signal || result.value?.sandbox?.denied || exitCodeOf(text))) return;
  const floor = Math.max(0, session.seq - 512);
  let active;
  for (let i = session.seq - 1; i >= floor; i--) {
    const event = session.eventAt(i);
    if (event?.seq !== i) return;
    if (!active) {
      if (event.type === "tool/result" || event.type === "step/start") return;
      if (event.type === "tool/call" && event.data.callId === exec.callId && event.data.name === exec.name)
        active = event;
      continue;
    }
    if (event.type !== "tool/result") continue;
    const { meta, message } = event.data;
    const id = message.toolCallId;
    if (!validArchiveId("ingress", id) || id === exec.callId) return;
    const call = predecessor(event, session, id);
    if (!call) return;
    if (call.data.name !== exec.name) continue;
    if (call.data.turn === active.data.turn && call.data.step === active.data.step) return;
    if (shell && message.content.some(b => b.type === "text" && exitCodeOf(b.text))) return;
    if (meta?.liveCompact?.table !== undefined || !sameArguments(active, call)) return;
    const pair = file && readPair(meta, result.meta);
    if (file && !pair) return;
    if (exec.name === "run_code" && !sameChild(session, active, call, event.seq)) return;
    const request = sourceRequest(event, call.seq, { callId: id });
    if (request) return { request: { ...request, observation: true, file: pair || undefined } };
    return;
  }
}

function sameArguments(current, previous) {
  const a = current.data.arguments, b = previous.data.arguments;
  if (typeof a !== "string" || typeof b !== "string" || a.length > 8192 || b.length > 8192) return false;
  if (a === b) return true;
  try {
    const first = JSON.parse(a), second = JSON.parse(b);
    // If parsing rounds an ID or merges duplicate keys, do not use the
    // parsed arguments to authorize even a weak comparison.
    return JSON.stringify(first) === a && JSON.stringify(second) === b && isDeepStrictEqual(first, second);
  } catch { return false; }
}

function fileWindow(meta) {
  const { path, offset, totalLines: total, lines } = meta ?? {};
  if (typeof path !== "string" || !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(path) || path.length > 4096 ||
      !Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(total) || !Array.isArray(lines) ||
      !lines.length || lines.length > 8192 || offset - 1 > total - lines.length) return;
  const hash = createHash("sha256");
  let size = 0;
  for (const [i, line] of lines.entries()) {
    if (line?.number !== offset + i || typeof line.text !== "string" ||
        (size += line.text.length + 1) > maxChars || line.text.includes("\n") || !line.text.isWellFormed()) return;
    hash.update(line.text).update("\n");
  }
  return { path, offset, total, count: lines.length, digest: hash.digest("hex") };
}

function readPair(previous, current) {
  const a = fileWindow(previous), b = fileWindow(current);
  if (!a || !b || a.path !== b.path || a.offset !== b.offset) return;
  // A crop cannot distinguish an insertion from the window moving.
  if ((a.total === b.total && a.count === b.count) ||
      (a.offset === 1 && a.count === a.total && b.count === b.total)) return { a, b };
}

function sourceRequest(event, start, base) {
  const content = event.data.message.content;
  if (!content.length || !content.every(b => b.type === "text")) return;
  const visible = content.map(b => b.text).join("\n");
  if (visible.length > maxChars) return;
  const archived = visible.includes(`[shadow:ingress:${base.callId}]\n[Live Compact ingress preview:`);
  return { base, start, seq: event.seq,
    ...(archived ? { preview: createHash("sha256").update(visible).digest("hex") } : { inline: visible }) };
}

// Resolve the latest declaration by the same direct tool in this Session.
// Never grant access based on a path, a printed pointer or a guessed key.
function resolve(session, name, ref) {
  if (!ref || !token(ref.id) || !revision(ref.revision) || !validArchiveId("ingress", ref.callId)) return;
  const floor = Math.max(0, session.seq - 512);
  for (let i = session.seq - 1; i >= floor; i--) {
    const event = session.eventAt(i);
    if (event?.seq !== i) return;
    if (event.type !== "tool/result") continue;
    const { message, meta } = event.data;
    const declared = meta?.liveCompact?.table;
    if (declared?.id !== ref.id && message.toolCallId !== ref.callId) continue;
    const call = predecessor(event, session, message.toolCallId);
    if (!call || call.data.name !== name || message.toolCallId !== ref.callId ||
        declared?.version !== 1 || declared.id !== ref.id || declared.revision !== ref.revision) return;
    return { event, declared, start: call.seq };
  }
}

// Dependency declarations are event links, not instructions to read files.
// Each edge must point backward to the current revision of that object.
function currentInputs(session, name, table, prior) {
  // Edges are unordered, but each must still name the very same result.
  const edges = ({ dependsOn = [] }) => {
    if (!Array.isArray(dependsOn) || dependsOn.length > 8) return;
    return dependsOn.map(ref => [ref?.id, ref?.revision, ref?.callId])
      .sort(([a], [b]) => typeof a === "string" && typeof b === "string" ? (a < b ? -1 : a > b ? 1 : 0) : 0);
  };
  const previous = edges(prior.declared);
  if (!previous || !isDeepStrictEqual(previous, edges(table))) return false;
  const pending = [[table, session.seq], [prior.declared, prior.start]];
  const resolved = new Map();
  let left = 16;
  while (pending.length) {
    const [node, before] = pending.pop();
    const refs = node.dependsOn;
    if (refs === undefined) continue;
    if (!Array.isArray(refs) || refs.length > 8) return false;
    const seen = new Set();
    for (const ref of refs) {
      if (--left < 0 || !ref || ref.id === table.id || seen.has(ref.id)) return false;
      seen.add(ref.id);
      const input = resolve(session, name, ref);
      if (!input || input.event.seq >= before) return false;
      if (resolved.get(ref.id) === input.event.seq) continue;
      resolved.set(ref.id, input.event.seq);
      pending.push([input.declared, input.start]);
    }
  }
  return true;
}

export function revisionPlan(exec, result) {
  const { session } = exec.agent;
  const table = result.meta?.liveCompact?.table;
  if (result.isError || result.content?.length !== 1 || result.content[0].type !== "text" ||
      exec.host || exec.parent || (exec.rootCallId && exec.rootCallId !== exec.callId) || session.inheritedEventCount || session.header?.isSeeded ||
      session.header?.origin === "subagent" || exec.signal?.aborted) return;
  const text = result.content[0].text;
  if (text.length > maxChars || !text.isWellFormed()) return;
  if (table === undefined) return observed(exec, result, text);
  // Outer JSON whitespace must not bypass dependency checks. Preserve the
  // original bytes for archiving and exact reconstruction of verified edits.
  const array = text.trim();
  if (exec.name === "run_code" || table?.version !== 1 || !token(table.id) || !revision(table.revision) || !table.base ||
      array[0] !== "[" || !array.endsWith("]")) return;
  const label = `${table.id}@${table.revision}`;
  const fallback = `Table ${label}: predecessor unverified; use this snapshot only.`;
  const base = { id: table.id, revision: table.base.revision, callId: table.base.callId };
  const prior = resolve(session, exec.name, base);
  if (!prior || base.revision >= table.revision || exec.callId === base.callId) return { fallback };
  if (!currentInputs(session, exec.name, table, prior))
    return { fallback: `Table ${label}: dependency changed or unverified; do not reuse earlier derived values.` };
  const request = sourceRequest(prior.event, prior.start, base);
  return request ? { fallback, request: { ...request, label } } : { fallback };
}

// Compare each authenticated body with its own metadata. Never reopen the
// requested path, infer a missing line or compare a truncated window.
function fileRows(raw, file) {
  const lines = raw.split("\n"), end = file.offset + file.count - 1;
  if (lines.length !== file.count + 6 || lines[0] !== `<path>${file.path}</path>` ||
      lines[1] !== "<type>file</type>" || lines[2] !== "<content>" || lines.at(-3) !== "" ||
      lines.at(-1) !== "</content>" || lines.at(-2) !== (end < file.total
        ? `(Showing lines ${file.offset}-${end} of ${file.total}. Use offset=${end + 1} to continue.)`
        : `(End of file - total ${file.total} lines)`)) return;
  const values = [];
  for (let i = 0; i < file.count; i++) {
    const prefix = `${file.offset + i}: `, line = lines[i + 3];
    if (!line.startsWith(prefix) || line.includes("(line truncated to ")) return;
    values.push(line.slice(prefix.length));
  }
  if (createHash("sha256").update(values.join("\n") + "\n").digest("hex") === file.digest) return values;
}

// Only complete, already validated flat numeric arrays qualify. Their exact
// punctuation and numeric spelling are more useful than a changed fraction.
function recordFields(text, fields) {
  const data = new Map(), scalars = new Map();
  for (const [path, { start, end }] of fields) {
    const literal = text.slice(start, end);
    if (text[start] === "[") {
      const values = rows(literal);
      data.set(path, values);
      if (literal.length > fieldThreshold || !values?.length || values.length > 16 ||
          !values.every(value => /^\s*[-0-9]/.test(value))) continue;
    }
    scalars.set(path, literal);
  }
  return { data, scalars, fields, text };
}

function absentPaths(before, after, raw) {
  const absent = new Set();
  for (const path of before.keys()) if (!after.has(path)) absent.add(path);
  // The leaf index omits object containers. A change to {} or to another
  // object is not an absence. Use parsed keys only, never parsed values.
  function visit(object, parent) {
    if (!object || typeof object !== "object" || Array.isArray(object)) return;
    for (const key of Object.keys(object)) {
      if (!absent.size) break;
      const path = parent + "[" + JSON.stringify(key) + "]";
      absent.delete(path);
      visit(object[key], path);
    }
  }
  if (absent.size) visit(JSON.parse(raw), "$");
  return [...absent].sort();
}

function tables(raw) {
  const status = terminalStatus(raw);
  if (status && status.code !== 0) return;
  const text = (status?.body ?? raw).trim();
  if (text.startsWith("[")) return { kind: "array", data: new Map([["", rows(text)]]) };
  if (!text.startsWith("{")) return;
  const fields = jsonFields(text);
  if (fields) {
    const record = recordFields(text, fields);
    if (record.data.size) return { kind: "object", ...record };
    return;
  }
  const lines = text.split("\n");
  if (lines.length > 8192 || lines.length < 2) return;
  try {
    if (lines.every(line => line.trimStart().startsWith("{") && JSON.parse(line)))
      return { kind: "ndjson", data: new Map([["", lines]]) };
  } catch { /* Mixed logs are not a table. */ }
}

const fieldThreshold = 192;
const maxItems = 24;

// For unequal edit spans, position alone cannot identify a predecessor.
// Compare the literal layout (including units and strings), masking only
// validated number tokens. A layout must occur once on *each* side.
function uniqueLayouts(rows) {
  const positions = new Map();
  for (const [i, raw] of rows.entries()) {
    const fields = jsonFields(raw, true);
    if (!fields) continue;
    let cursor = 0, layout = "";
    for (const { start, end } of fields.values()) {
      if (!/[-0-9]/.test(raw[start])) continue;
      layout += raw.slice(cursor, start) + "#";
      cursor = end;
    }
    if (!cursor) continue;
    layout += raw.slice(cursor);
    positions.set(layout, positions.has(layout) ? -1 : i);
  }
  return positions;
}

function alignRows(previous, current) {
  const old = uniqueLayouts(previous), aligned = new Map();
  for (const [layout, i] of uniqueLayouts(current)) {
    const j = old.get(layout);
    if (i >= 0 && j >= 0) aligned.set(i, previous[j]);
  }
  return aligned;
}

// A path identifies a literal in the current row, not a business object.
function* changedFields(item, before, after, shifted) {
  // Short rows already fit verbatim. Spell out which keys are no longer
  // present without exposing a stale value or inferring a business deletion.
  if (after.length <= fieldThreshold) {
    const old = jsonFields(before), current = jsonFields(after);
    if (old && current) for (const path of absentPaths(old, current, after))
      yield { item, field: path.slice(1), absent: true };
    return;
  }
  const a = jsonFields(before, true), b = jsonFields(after, true);
  if (!a || !b) return;
  if (shifted) {
    // Identical shapes without a single surviving literal are insufficient.
    let anchored = false;
    for (const [path, { start, end }] of b) {
      const old = a.get(path);
      if (old && before.slice(old.start, old.end) === after.slice(start, end)) { anchored = true; break; }
    }
    if (!anchored) return;
  }
  // Give named fields (including units or state) a chance before a large
  // series of changed numeric elements. Never expose the previous value.
  let named;
  const context = [];
  if (before.trimStart().startsWith("{") && after.trimStart().startsWith("{")) {
    const aFields = jsonFields(before), bFields = jsonFields(after);
    if (!aFields || !bFields) return;
    const prior = recordFields(before, aFields), latest = recordFields(after, bFields);
    named = latest.scalars;
    const parents = new Set();
    const parent = path => path.slice(0, path.lastIndexOf('["'));
    for (const [path, value] of named) {
      if (prior.scalars.get(path) === value) continue;
      parents.add(parent(path));
      yield { item, field: path.slice(1) + " " + value };
    }
    for (const path of absentPaths(aFields, bFields, after))
      yield { item, field: path.slice(1), absent: true };
    for (const [path, value] of named) {
      if (prior.scalars.get(path) === value && parents.has(parent(path)))
        context.push(path.slice(1) + " " + value);
    }
  }
  for (const field of context) yield { item, field };
  for (const [path, { start, end }] of b) {
    if (named?.has(path) || named?.has(path.slice(0, path.lastIndexOf("[")))) continue;
    const old = a.get(path);
    if (!old || !/[-0-9]/.test(after[start]) || !/[-0-9]/.test(before[old.start])) continue;
    const value = after.slice(start, end);
    if (value !== before.slice(old.start, old.end)) yield { item, field: path.slice(1) + " " + value };
  }
}

// Only send current literals. A scalar is context, not metadata inferred from
// its name. Prioritize new/changed fields, then short, unchanged context.
function envelope(before, after) {
  const previous = before.scalars, current = after.scalars;
  const required = [], optional = [];
  const absent = absentPaths(before.fields, after.fields, after.text);
  let missing = absent.length > 0;
  for (const [path, value] of current) {
    const changed = previous.get(path) !== value;
    (changed ? required : optional).push({ path, value });
  }
  const order = (a, b) => a.value.length - b.value.length || byPath(a, b);
  const items = [];
  let size = 0;
  const candidates = [...required.sort(order), ...absent.map(path => ({ path })), ...optional.sort(order)];
  for (const { path, value } of candidates) {
    const changed = previous.get(path) !== value || value === undefined;
    const line = value === undefined ? `Not in current result: ${path}`
      : `${changed ? "Field" : "Context"} ${path} ${value}`;
    if (line.length > 1024 || size + line.length > 4096 || items.length >= maxItems) {
      if (changed) missing = true;
      continue;
    }
    size += line.length;
    items.push({ place: path, line, primary: changed });
  }
  return { items, changed: required.length > 0 || absent.length > 0, missing };
}

function byPath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function* changedRows({ base, edits, offset, path }) {
  let primary = true;
  for (const { start, current, remove, insert } of edits) {
    const shifted = remove !== insert.length;
    const aligned = shifted && remove > 0 && insert.some(row => row.length > fieldThreshold)
      ? alignRows(base.slice(start, start + remove), insert) : undefined;
    for (const [i, literal] of insert.entries()) {
      const place = offset ? `line ${offset + current + i}` : `${path}[${current + i}]`;
      const previous = shifted ? aligned?.get(i) : base[start + i];
      yield { place, literal, previous, shifted, primary };
      primary = false;
    }
  }
}

// Apply the worker limits after interleaving both rows and their fallback
// fields. A single busy table (or a single wide row) must not take all slots.
function* roundRobin(sources) {
  const active = new Set(sources);
  while (active.size) {
    for (const source of active) {
      const result = source.next();
      if (result.done) active.delete(source);
      else yield result.value;
    }
  }
}

function currentRows(groups) {
  let count = 0, size = 0, alternatives = 0, omitted;
  const items = [], streams = [], fields = [];
  for (const group of groups.sort(byPath)) {
    const n = group.edits.reduce((sum, edit) => sum + edit.insert.length, 0);
    count += n;
    if (n && streams.length <= maxItems) streams.push(changedRows(group));
  }
  for (const { place, literal, previous, shifted, primary } of roundRobin(streams)) {
    if (items.length === maxItems) { omitted = place; break; }
    const item = { place, primary, fields: [] };
    items.push(item);
    if (literal.length <= 1024 && size + literal.length <= 4096) {
      item.line = place + " " + literal;
      size += literal.length;
    }
    if (previous != null && (literal.length > fieldThreshold ||
        (previous.trimStart().startsWith("{") && literal.trimStart().startsWith("{"))))
      fields.push(changedFields(item, previous, literal, shifted));
  }
  for (const { item, field, absent } of roundRobin(fields)) {
    if (field.length > 1024 || size + field.length > 8192) continue;
    const line = (absent ? "Not in current result: " : "") + item.place + field;
    item.fields.push(line);
    if (absent && item.line) item.line += "\n" + line;
    size += field.length;
    if (++alternatives === maxItems) break;
  }
  return { items, count, omitted };
}

function observedText(before, after, file) {
  const a = file ? { kind: "file", data: new Map([["", fileRows(before, file.a)]]) } : tables(before);
  const b = file ? { kind: "file", data: new Map([["", fileRows(after, file.b)]]) } : tables(after);
  if (!a || !b || a.kind !== b.kind) return;
  const groups = [];
  // Compare each exact path independently. A missing table or a changed
  // short vector cannot invalidate verified observations of its siblings.
  let skipped = a.data.size !== b.data.size, fewer = 0, matched = false;
  for (const [path, values] of b.data) {
    const base = a.data.get(path);
    if (!base || !values) { skipped = true; continue; }
    matched = true;
    if (a.scalars?.has(path) && b.scalars.has(path)) continue;
    const edits = differences(base, values);
    if (!edits.length) continue;
    const rebuilt = splice(base, edits);
    if (rebuilt.length !== values.length || !rebuilt.every((s, i) => s === values[i])) return;
    const changed = edits.reduce((sum, edit) => sum + Math.max(edit.insert.length, edit.remove), 0);
    if (changed > Math.min(base.length, values.length) / 4) { skipped = true; continue; }
    fewer += base.length - values.length;
    groups.push({ base, edits, path, offset: file?.b.offset });
  }
  if (!matched) return;
  const fields = b.scalars && envelope(a, b);
  if (!groups.length && !fields?.changed) return;
  const header = "Current rows vs previous observation (not a version claim)." +
    (fewer > 0 ? ` ${fewer} fewer rows.` : "");
  return { header, skipped: skipped || fields?.missing, context: fields?.items, ...currentRows(groups) };
}

function declaredText(request, changes, original) {
  const { base, label, seq } = request;
  const header = `Table ${label} compared with ${base.id}@${base.revision}.`;
  const summary = { declared: true, header, ...currentRows([{ base: original, edits: changes, path: "" }]) };
  if (changes.length > 24 || summary.items.length !== summary.count || summary.items.some(item => !item.line)) return summary;
  const edits = changes.map(({ start, remove, insert }) =>
    `start ${start}, delete ${remove}, insert [${insert.join(",")}]`);
  if (changes[0]?.frame) edits.push("outer delimiters " + JSON.stringify(changes[0].frame));
  const title = `Table delta ${label} from ${base.id}@${base.revision} (tool ${base.callId}, event ${seq}).`;
  return { ...summary, full: `${title} Original zero-based positions, apply last first: ${edits.join("; ") || "unchanged"}.` };
}

export function priceNotice(candidate, estimate, fallback) {
  if (!candidate) return fallback;
  const { header, items, count, full, context = [] } = candidate;
  if (full && estimate(full) <= 256) return full;
  const shown = [];
  const warning = "Partial; read the current archive for omitted changes.";
  const price = lines => estimate([header, warning, ...lines].join("\n"));
  const show = line => {
    if (!line || price([...shown, line]) > 256) return false;
    shown.push(line);
    return true;
  };
  let partial = candidate.declared || candidate.skipped || items.length !== count;
  const leaders = [...context, ...items].filter(item => item.primary);
  // Give each table and changed scalar a turn before filling in detail. If
  // full rows compete, offer a shorter exact field rather than crowding out
  // another path. Only the host has the meter used to make that decision.
  const first = item => item.line ?? item.fields[0];
  const compact = price(leaders.map(first)) > 256;
  const choices = leaders.map(item => {
    const field = item.fields?.[0];
    const line = compact && field && (!item.line || estimate(field) < estimate(item.line)) ? field : first(item);
    return { item, line, cost: compact && line ? estimate(line) : 0 };
  });
  if (compact) choices.sort((a, b) => a.cost - b.cost);
  const deferred = [];
  const location = item => (item.fields ? "First omitted row: " : "Omitted field: ") + item.place;
  let gap;
  for (const { item, line } of choices) {
    if (!show(line)) { gap ??= location(item); partial = true; continue; }
    if (line !== item.line) { partial = true; deferred.push(...item.fields.slice(1)); }
  }
  for (const line of deferred) show(line);
  for (const item of context) if (!item.primary) show(item.line);
  const tail = [];
  for (const item of items) {
    if (item.primary) continue;
    const start = shown.length;
    if (!show(item.line)) {
      partial = true;
      for (const field of item.fields) show(field);
    }
    if (shown.length === start) gap ??= location(item);
    else tail.push({ start, gap: gap ?? location(item) });
  }
  if (candidate.omitted) gap ??= "First omitted row: " + candidate.omitted;
  // Making room for a pointer can move the gap earlier. Reprice at whole
  // row boundaries and keep the evidence if the pointer itself cannot fit.
  if (gap) {
    tail.push({ start: shown.length, gap });
    for (const { start, gap } of tail.reverse()) {
      if (price([...shown.slice(0, start), gap]) > 256) continue;
      shown.splice(start, shown.length - start, gap);
      break;
    }
  }
  const text = [header, ...(partial ? [warning] : []), ...shown].join("\n");
  if (estimate(text) <= 256) return text;
  return fallback;
}

// Executed by the managed worker. The complete new body is always stored as
// an ordinary, independently readable archive, never as a chain of patches.
export function revisionText(sessionKey, request, text) {
  const { base, seq, start, preview } = request;
  let before = request.inline;
  if (preview) {
    const { record, text: raw } = loadWorkerIngress(sessionKey, "ingress:" + base.callId, maxArchiveBytes);
    if (!Number.isSafeInteger(record.resultFrom) || record.resultFrom <= start || record.resultFrom > seq ||
        record.previewSha256 !== preview) return;
    before = raw;
  }
  if (typeof before !== "string" || before.length > maxChars || !before.isWellFormed() ||
      text.length > maxChars || !text.isWellFormed()) return;
  if (request.observation) return observedText(before, text, request.file);
  const original = rows(before), edits = verifiedEdits(original, before, text);
  if (edits) return declaredText(request, edits, original);
}
