import { isDeepStrictEqual } from "node:util";

// Project only the first DSH admission after a native checkpoint. The log,
// replacement range, metering, tool history and Shadow keep their native order.
const filled = value => typeof value === "string" && value.length > 0;
const textOnly = message => Array.isArray(message.content) && message.content.length === 1 &&
  message.content[0]?.type === "text" && filled(message.content[0].text);
const MAX_PTC_MODE_INJECTIONS = 4;

function systemReminder(text) {
  const open = "<system-reminder>", close = "</system-reminder>";
  if (typeof text !== "string" || !text.startsWith(open) || !text.endsWith(close)) return false;
  const body = text.slice(open.length, -close.length);
  return body.trim().length > 0 && !body.includes(open) && !body.includes(close);
}

function ptcMode(message, source) {
  if (!textOnly(message)) return false;
  const block = message.content[0];
  return Object.keys(source).length === 1 && Object.hasOwn(source, "kind") &&
    Object.keys(block).length === 2 && Object.hasOwn(block, "type") && Object.hasOwn(block, "text") &&
    systemReminder(block.text);
}

function baseline(source) {
  return source.form === "instructions" && source.baseline === true && filled(source.baselineIdentity) &&
    Object.keys(source).every(key => ["kind", "form", "baseline", "baselineIdentity", "changes"].includes(key)) &&
    Array.isArray(source.changes) && source.changes.length > 0 &&
    source.changes.every(change => change?.action === "set" && filled(change.path) && filled(change.digest));
}

function completeCatalog(source) {
  // DSH labels a complete re-publication as update:true even if its entries
  // did not change. Keep the host's actual text, including that new wording.
  return source.form === "catalog" && !source.incomplete &&
    Object.keys(source).every(key => ["kind", "form", "entries", "update"].includes(key)) &&
    (source.update === undefined || source.update === true) &&
    Array.isArray(source.entries) && source.entries.length > 0 &&
    source.entries.every(item => filled(item?.name) && typeof item.description === "string" &&
      Object.keys(item).length === 2);
}

// DSH 0.3/0.4 changes the reminder on the first full republication.
// Verify the whole native rendering in both directions. Comparing only the
// tags would let a pre-step extension move a task-specific instruction too.
function nativeCatalog(message) {
  const { entries, update } = message.source;
  const block = message.content[0];
  if (Object.keys(block).length !== 2 ||
      !entries.every(item => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name))) return false;
  const escape = s => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return block.text === [
    "<system-reminder>",
    update
      ? "The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:"
      : "A skill is a reusable set of task-specific instructions. The following skills are available in this session:",
    "",
    "<available_skills>",
    ...entries.map(item => "- `" + item.name + "`: " + escape(item.description)),
    "</available_skills>",
    "",
    update
      ? "Use only names in this replacement catalog. If the user names a listed skill, or the task clearly matches its description, call the `skill` tool with the exact name before acting."
      : "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.",
    "A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.",
    "</system-reminder>",
  ].join("\n");
}

function sameCatalog(old, current) {
  if (old?.role !== "user" || !textOnly(old) || !completeCatalog(old.source) ||
      !isDeepStrictEqual(old.source.entries, current.source.entries)) return false;
  if (isDeepStrictEqual(old.content, current.content)) return true;
  return !old.source.update && current.source.update === true && nativeCatalog(old) && nativeCatalog(current);
}

// DSH checkpoints cover a specific list of events, not a contiguous log slice.
// Index that list once per immutable checkpoint. Keep only sequence numbers,
// never another copy of the instructions, catalog or request.
const priorBySession = new WeakMap();
function priorInjections(session, event, summary) {
  const refs = event.sourceEventSeqs;
  const seqs = summary.data.shadowedSeqs;
  if (!Array.isArray(refs) || !Array.isArray(seqs) || !seqs.length || refs.length !== seqs.length + 2 ||
      event.surfaceOp.startSeq !== seqs[0] || event.surfaceOp.endSeq !== seqs.at(-1)) return;
  const inherited = session.inheritedEventCount ?? 0;
  const cached = priorBySession.get(session);
  if (cached?.refs === refs && cached.seqs === seqs && cached.inherited === inherited) return cached;
  const prior = { refs, seqs, inherited };
  for (let i = 0; i < seqs.length; i++) {
    const seq = seqs[i];
    if (!Number.isSafeInteger(seq) || seq < inherited || seq >= refs[1] || refs[i + 2] !== seq) return;
    const item = session.eventAt(seq);
    if (!item) return;
    if (item.type !== "user/message") continue;
    const kind = item.data.source?.kind;
    // Multiple versions or deltas in the summary give no single safe baseline.
    if (kind === "agent-instructions" || kind === "skill-catalog")
      prior[kind] = prior[kind] === undefined ? seq : null;
  }
  if (Object.isFrozen(refs) && Object.isFrozen(seqs)) priorBySession.set(session, prior);
  return prior;
}

// A local fold replaces work with a user-role message. Its position belongs
// to the original range, not to the later event that recorded the fold.
function localRange(session, seq, message) {
  const kind = message.source?.kind;
  if (kind !== "spine-fold" && kind !== "spine-checkpoint") return;
  if (!Number.isSafeInteger(seq) || !filled(message.source.compactionId)) return;
  const event = session.eventAt(seq);
  const op = event?.surfaceOp, refs = event?.sourceEventSeqs;
  if (event?.type !== "user/message" || op?.op !== "replace" || !isDeepStrictEqual(event.data, message) ||
      !Array.isArray(refs) || refs.length < 2 || !Number.isSafeInteger(refs[0]) || refs[0] >= seq) return;
  const prune = session.eventAt(refs[0]);
  const range = prune?.data?.shadowedRange, seqs = prune?.data?.shadowedSeqs;
  if (prune?.type !== "compaction/prune" || !Array.isArray(seqs) || refs.length !== seqs.length + 1 ||
      !Number.isSafeInteger(range?.start) || !Number.isSafeInteger(range.end) ||
      range.start !== op.startSeq || range.end !== op.endSeq ||
      range.start !== seqs[0] || range.end !== seqs.at(-1) || !seqs.every((n, i) => refs[i + 1] === n)) return;
  return range;
}

function emptyReply(event) {
  const message = event?.data?.message;
  return event?.type === "assistant/message" && event.surfaceOp === "append" &&
    message?.role === "assistant" && Array.isArray(message.content) && message.content.length === 0;
}

// A usage-only max-tokens reply occupies a node but has no derived message.
// Realign only when necessary and only for omissions confirmed by the host.
function visibleNodes(session, nodes, messages) {
  if (nodes.length === messages.length) return nodes;
  const visible = [];
  let admitted = false;
  for (const seq of nodes) {
    if (!Number.isSafeInteger(seq)) return;
    const event = session.eventAt(seq);
    const message = session.deriveEventMessage(event);
    if (message === null) {
      // A reply before any new input closes the opportunity to promote it.
      if (!emptyReply(event) || (seq > nodes[1] && !admitted)) return;
    } else {
      if (!message || !isDeepStrictEqual(message, messages[visible.length])) return;
      if (seq > nodes[1] && event.type === "user/message" && event.surfaceOp === "append") admitted = true;
      visible.push(seq);
    }
  }
  if (visible.length === messages.length) return visible;
}

// An attempt, not a gap between seqs, separates the first admission from
// later input. Inbox changes and pricing metadata do not admit messages.
// Same-step retries can refresh the runtime before another request header.
const stepId = data => Number.isSafeInteger(data?.turn) && data.turn > 0 &&
  Number.isSafeInteger(data.step) && data.step > 0;
const sameStep = (a, b) => a.turn === b?.turn && a.step === b.step;
function resumedAfterAttempt(session, previous, seq, message) {
  if (seq <= previous + 1 || !Number.isSafeInteger(session.seq) || seq > session.seq ||
      seq - previous > 4096) return false;
  let attempt, closed = false, ended = false, started = false;
  for (let i = previous + 1; i < seq; i++) {
    const event = session.eventAt(i);
    if (!event || (event.seq != null && event.seq !== i)) return false;
    const { type, data } = event;
    if (type === "agent/inbox/spliced" || type === "request/header" || type === "request/context" ||
        type === "image/offload") {
      if (event.surfaceOp != null) return false;
      continue;
    }
    if (event.surfaceOp != null && !emptyReply(event)) return false;
    if (!closed) {
      if (type === "assistant/attempt" || (emptyReply(event) && session.deriveEventMessage(event) === null)) {
        if (!stepId(data) || (attempt && !sameStep(attempt, data))) return false;
        attempt = data;
        continue;
      }
      if (type !== "step/end" || !attempt || !sameStep(attempt, data)) return false;
      closed = true;
    } else if (type === "turn/end" && !ended && data?.turn === attempt.turn) {
      ended = true;
    } else if (type === "session/end-seed" && ended && !started && event.surfaceOp == null &&
        data && Object.keys(data).length === 0) {
      // Restore writes an empty marker. A fork's inherited seed is not a
      // continuation of this admission.
      continue;
    } else if (type === "turn/start" && ended && !started && data?.turn === attempt.turn + 1) {
      started = true;
    } else if (type === "step/start" && i === seq - 1 && stepId(data)) {
      return started ? data.turn === attempt.turn + 1 && data.step === 1 :
        !ended && data.turn === attempt.turn && data.step === attempt.step + 1;
    } else return false;
  }
  const source = message.source;
  return !!attempt && !closed && source?.kind === "runtime-context" && snapshot(source);
}

function snapshot(source) {
  return source.form === "snapshot" && Array.isArray(source.sections) &&
    source.sections.every(item => filled(item?.name) && typeof item.text === "string");
}

// Image offload is a host projection. Verify the exact view, then keep
// the selected objects. Never copy the original images back onto the wire.
function sameAdmission(session, event, message) {
  const raw = event.data;
  if (isDeepStrictEqual(raw, message)) return true;
  if (message.source?.kind !== "user" && message.source?.kind !== "agent-message") return false;
  if (!Array.isArray(raw?.content) || !Array.isArray(message.content) ||
      raw.content.length !== message.content.length ||
      !isDeepStrictEqual(session.deriveEventMessage(event), message)) return false;
  const content = raw.content.map((block, i) => block.type === "image" && message.content[i]?.offloaded === true
    ? { ...block, offloaded: true } : block);
  return isDeepStrictEqual({ ...raw, content }, message);
}

function project(session, input, allowOrder) {
  const [head, checkpoint] = input;
  if (head?.role !== "system" || head.source?.kind !== "system-prompt" ||
      checkpoint?.role !== "user" || checkpoint.source?.kind !== "compact-checkpoint" ||
      !filled(checkpoint.source.compactionId)) return input;
  const surface = session.surface.nodes;
  const cut = surface[1];
  if (!Number.isSafeInteger(cut) || cut < (session.inheritedEventCount ?? 0) || input.length > surface.length ||
      !filled(head.id) || head.id === checkpoint.id) return input;
  const system = session.eventAt(surface[0]);
  if (system?.type !== "system/message" || !isDeepStrictEqual(system.data?.message, head)) return input;
  const event = session.eventAt(cut);
  if (!filled(checkpoint.id) || !Array.isArray(checkpoint.content) || !checkpoint.content.length ||
      !checkpoint.content.every(block => block?.type === "text" && typeof block.text === "string") ||
      !isDeepStrictEqual(event?.data, checkpoint) ||
      event?.type !== "user/message" || event.surfaceOp?.op !== "replace" ||
      !Number.isSafeInteger(event.sourceEventSeqs?.[1]) || event.sourceEventSeqs[1] >= cut) return input;
  const summary = session.eventAt(event.sourceEventSeqs[1]);
  if (summary?.type !== "compaction/summary" ||
      summary.data?.compactionId !== checkpoint.source.compactionId) return input;

  // A summary can end midway through the first admission. Make the same
  // decision as the full request, but only ever emit the selected objects.
  const messages = session.deriveMessages();
  if (input.length > messages.length || !input.every((m, i) => m === messages[i] || isDeepStrictEqual(m, messages[i]))) return input;
  const nodes = visibleNodes(session, surface, messages);
  if (!nodes) return input;

  // The retained tail follows the checkpoint on the surface but has *older*
  // seqs. Never promote an old instruction from that tail or a later refresh.
  let start = 2;
  while (start < messages.length) {
    const seq = nodes[start];
    if (!Number.isSafeInteger(seq)) return input;
    if (seq >= cut) {
      const range = localRange(session, seq, messages[start]);
      if (!range || range.start >= cut || range.end >= cut) break;
    }
    start++;
  }
  if (start >= input.length) return input;
  let rules, skills;
  const seen = new Set();
  const ids = new Set([head.id, checkpoint.id]);
  let ptcModes = 0;
  let end = start;
  for (; end < messages.length && messages[end].role === "user"; end++) {
    const message = messages[end];
    const source = message.source;
    const kind = source?.kind;
    const seq = nodes[end];
    if (end > start) {
      const range = localRange(session, seq, message);
      if (range && range.start > nodes[end - 1] && range.end > nodes[end - 1]) break;
    }
    if (!Number.isSafeInteger(seq) || seq <= cut || !filled(message.id) || ids.has(message.id)) return input;
    const current = session.eventAt(seq);
    if (current?.type !== "user/message" || current.surfaceOp !== "append" ||
        !sameAdmission(session, current, message)) return input;
    if (end > start && seq !== nodes[end - 1] + 1) {
      if (resumedAfterAttempt(session, nodes[end - 1], seq, message)) break;
      return input;
    }
    if (kind === "ptc-mode") {
      if (!ptcMode(message, source) || ++ptcModes > MAX_PTC_MODE_INJECTIONS) return input;
      ids.add(message.id);
      continue;
    }
    if (seen.has(kind) || seen.size >= 5) return input;
    seen.add(kind);
    ids.add(message.id);
    if (kind === "user" || (kind === "agent-message" && source.form === "relay" && filled(source.senderSessionId))) {
      if (end !== start) return input;
    } else if (kind === "agent-instructions") {
      if (!textOnly(message) || !baseline(source)) return input;
      rules = end;
    } else if (kind === "skill-catalog") {
      if (textOnly(message) && completeCatalog(source)) skills = end;
    } else if ((kind !== "runtime-context" && kind !== "time-context") ||
        !snapshot(source)) return input;
  }
  if (!rules && !skills) return input;

  // Never cross older retained instructions. Later updates stay appended
  // without changing the order already sent for this checkpoint.
  for (let i = 2; i < messages.length; i++) {
    if (i >= start && i < end) continue;
    const message = messages[i];
    const kind = message.source?.kind;
    if (ids.has(message.id) || message.role === "system" || message.role === "developer" ||
        kind === "compact-checkpoint") return input;
    if (i < start && kind === "agent-instructions") return input;
    if (i < start && kind === "skill-catalog") skills = undefined;
  }

  const prior = priorInjections(session, event, summary);
  if (!prior) return input;
  if (rules) {
    const seq = prior["agent-instructions"];
    const old = seq == null ? null : session.eventAt(seq).data;
    if (old?.role !== "user" || !isDeepStrictEqual(old.source, messages[rules].source) ||
        !isDeepStrictEqual(old.content, messages[rules].content)) return input;
  }
  if (skills) {
    const seq = prior["skill-catalog"];
    const old = seq == null ? null : session.eventAt(seq).data;
    const current = messages[skills];
    if (!sameCatalog(old, current)) skills = undefined;
  }
  // The selected summary can end between these two items. Authenticate
  // the complete order while projecting only the selected objects.
  if (allowOrder && !allowOrder([rules, skills].filter(i => i !== undefined).map(i => messages[i]))) return input;
  const result = [head];
  if (rules !== undefined && rules < input.length) result.push(input[rules]);
  if (skills !== undefined && skills < input.length) result.push(input[skills]);
  if (result.length === 1) return input;
  for (let i = 1; i < input.length; i++) {
    if (i !== rules && i !== skills) result.push(input[i]);
  }
  return Object.freeze(result);
}

export function compactPrefixMessages(session, messages, allowOrder) {
  try {
    return project(session, messages, allowOrder);
  } catch {
    // Unknown host shape or unavailable event: preserve the original request.
    return messages;
  }
}
