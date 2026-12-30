// Rebuild display counters from the session log, never the process-wide Shadow totals.
// Replay never holds on to raw messages or feeds historical data to the policy.
import { validArchiveId } from "./penro-ids.js";
import { terminalStatus } from "./penro-tables.js";
import { backgroundJobReceipt } from "./plan.js";

const positive = n => Number.isSafeInteger(n) && n > 0;
const totals = ["ingressOffloadCount", "ingressSavedTokens", "localCutCount", "cutSavedTokens",
  "stageFoldCount", "foldCallCount", "foldSavedTokens", "nativeCompactions", "cacheReads", "promptTokens"];

// Several compaction engines can maintain one live Session. Only the writer
// sees the commit, while the status route may belong to another engine.
// Snapshots contain only live deltas, never replayed totals or messages.
const liveCuts = new WeakMap();
const liveNative = new WeakMap();
const countedNative = new WeakMap();
// Session.append may synchronously bind a sibling engine before recordLocalCut.
// Exclude that replacement from its prefix so it belongs only to the live delta.
const pendingCuts = new WeakMap();
const pendingNative = new WeakMap();
const noCuts = { count: 0, saved: 0 };

function livePrefix(session) {
  return { end: session.seq, cuts: liveCuts.get(session) ?? noCuts, native: liveNative.get(session) ?? 0 };
}

function withPendingStats(pending, session, fn) {
  const boundaries = pending.get(session) ?? new Set();
  const boundary = livePrefix(session);
  boundaries.add(boundary);
  pending.set(session, boundaries);
  const finish = () => {
    boundaries.delete(boundary);
    if (!boundaries.size) pending.delete(session);
  };
  try {
    const result = fn();
    if (typeof result?.then === "function") return Promise.resolve(result).finally(finish);
    finish();
    return result;
  } catch (error) {
    finish();
    throw error;
  }
}

export function appendCutCheckpoint(session, message, options) {
  return withPendingStats(pendingCuts, session, () => session.append("user/message", message, options));
}

export function withPendingNativeCompaction(session, fn) {
  return withPendingStats(pendingNative, session, fn);
}

function syncCuts(state, session) {
  const prefix = state?.statsPrefix;
  if (prefix?.session.deref() !== session) return;
  const current = liveCuts.get(session) ?? noCuts;
  if (current === prefix.cuts) return;
  state.localCutCount = (state.localCutCount ?? 0) + (current.count - prefix.cuts.count);
  state.cutSavedTokens = (state.cutSavedTokens ?? 0) + (current.saved - prefix.cuts.saved);
  prefix.cuts = current;
}

export function recordLocalCut(state, session, saved) {
  const prior = liveCuts.get(session) ?? noCuts;
  liveCuts.set(session, { count: prior.count + 1, saved: prior.saved + saved });
  syncCuts(state, session);
}

function syncNative(state, session) {
  const prefix = state?.statsPrefix;
  if (prefix?.session.deref() !== session) return;
  const current = liveNative.get(session) ?? 0;
  state.nativeCompactions = (state.nativeCompactions ?? 0) + current - prefix.native;
  prefix.native = current;
}

export function recordNativeCompaction(state, session, seq, compactionId) {
  if (!Number.isSafeInteger(seq) || seq < 1 || !compactionId) return false;
  const event = session.eventAt(seq);
  if (event?.seq !== seq || event.type !== "user/message" || event.data?.source?.compactionId !== compactionId ||
      replacementKind(event, session.eventAt(seq - 1)) !== "native") return false;
  let seen = countedNative.get(session);
  if (!seen) countedNative.set(session, seen = new Set());
  if (seen.has(seq)) return false;
  seen.add(seq);
  liveNative.set(session, (liveNative.get(session) ?? 0) + 1);
  syncNative(state, session);
  return true;
}

function syncLive(state, session) {
  syncCuts(state, session);
  syncNative(state, session);
}

// Capture the exclusive boundary before any live callbacks. Only a status
// request needs to read the prefix, including when the engine is hot-loaded.
export function bindStats(state, session, classify) {
  if (!session || typeof session !== "object") return;
  const previous = state.statsPrefix;
  if (previous?.session.deref() === session && (previous.end == null || session.seq >= previous.end)) return;
  if (previous) {
    for (const key of totals) delete state[key];
    delete state.peakTokens;
  }
  // Use the earliest in-flight boundary and its live snapshots together. A
  // later commit may already have finished inside another pending operation.
  let boundary;
  for (const pending of [pendingCuts.get(session), pendingNative.get(session)]) {
    for (const candidate of pending ?? []) {
      if (!boundary || candidate.end < boundary.end || (candidate.end === boundary.end &&
          candidate.cuts.count + candidate.native < boundary.cuts.count + boundary.native)) boundary = candidate;
    }
  }
  const start = boundary ?? livePrefix(session);
  state.statsPrefix = { session: new WeakRef(session), ...start, nativeNext: start.end,
    first: classify && session.header?.isSeeded === false && session.inheritedEventCount === 0
      ? { classify, kinds: [], next: start.end } : undefined };
}

// A session can have at most two stable blocks before its initial task. Keep
// only their kinds and the first step's final receipt, never a message or ID.
function observeFirstStep(first, event) {
  if (!first || first.result) return;
  const { type, data } = event;
  // Stand-down may skip callbacks. Retries can replace the prompt after
  // an overflow. Neither sequence proves the order of the final request.
  if (event.seq !== first.next || event.surfaceOp?.op === "replace" ||
      type === "step/end" || type === "turn/end" ||
      (type === "turn/start" && data?.turn !== 1) ||
      (type === "step/start" && (data?.turn !== 1 || data?.step !== 1))) {
    first.result = { state: "unavailable" };
    return;
  }
  first.next++;
  if (type === "user/message" && first.kinds.length < 3 && !first.kinds.includes("task")) {
    first.kinds.push(event.surfaceOp === "append" ? first.classify(data) : undefined);
  }
  // Only the committed assistant message settles step one, never an attempt.
  if (type !== "assistant/message") return;
  if (data?.turn !== 1 || data?.step !== 1 || data.interrupted || event.surfaceOp !== "append") {
    first.result = { state: "unavailable" };
    return;
  }
  first.result = stepUsage(data.usage);
}

function stepUsage(usage) {
  const { inputTokens, cacheReadTokens, cacheWriteTokens = 0 } = usage ?? {};
  const valid = [inputTokens, cacheReadTokens, cacheWriteTokens].every(n => Number.isSafeInteger(n) && n >= 0);
  const total = valid && inputTokens + cacheReadTokens + cacheWriteTokens;
  return positive(total) ? { cacheReadTokens, measuredPromptTokens: total }
    : { cacheReadTokens: null, measuredPromptTokens: null };
}

// Only the parent's own catalog can add a child. A relayed message, a task
// label or an inherited catalog is not proof of a direct relationship.
function observeCatalog(target, event) {
  const { type, data } = event;
  if (type === "subagent/catalog" && ["continuable", "one-shot", "unknown"].includes(data?.mode)) {
    const { childId: id, childCreatedAt: createdAt, name } = data;
    if (typeof id !== "string" || !id || id.length > 200 || /[\\/\x00-\x1f\x7f:]/.test(id) ||
        id === "." || id === ".." || !Number.isSafeInteger(createdAt) || createdAt < 0) return;
    target.children ??= new Map();
    if (!target.children.has(id)) target.children.set(id, { id, createdAt,
      name: typeof name === "string" && name.length <= 96 && !/[\x00-\x1f\x7f]/.test(name) ? name : undefined });
  }
}

// A bounded read of a child is sufficient. Never create or resume its Agent.
export function firstStepFromHistory(session, events, classify) {
  if (session.header?.isSeeded !== false || session.inheritedEventCount !== 0 || !classify)
    return { state: "unavailable" };
  const first = { classify, kinds: [], next: 0 };
  for (const event of events) {
    observeFirstStep(first, event);
    if (first.result) break;
  }
  return firstResult(first, session.seq);
}

export function firstStepStatus(state) {
  const prefix = state.statsPrefix;
  return firstResult(prefix?.first, prefix?.session?.deref()?.seq);
}

function firstResult(first, seq) {
  if (!first || first.result?.state === "unavailable") return { state: "unavailable" };
  if (!first.result) return { state: first.next === seq ? "pending" : "unavailable" };
  const { kinds } = first;
  if (kinds[0] === "task") return { state: "absent" };
  let i = 0;
  const instructions = kinds[i] === "agent-instructions";
  if (instructions) i++;
  const skills = kinds[i] === "skill-catalog";
  if (skills) i++;
  if (kinds[i] !== "task") return { state: "unavailable" };
  return { state: "observed", instructions, skills, ...first.result };
}

export function observePrompt(state, event, session) {
  if (!state || event.seq < state.statsPrefix?.end) return;
  if (session && state.statsPrefix?.session.deref() !== session) return;
  observeFirstStep(state.statsPrefix?.first, event);
  if (state.statsPrefix) observeCatalog(state.statsPrefix, event);
  if (event.type !== "assistant/message" || event.data?.interrupted) return;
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

// Match only the generated footer on the result of the corresponding call.
// The preview is retained even if the original archive has since rotated out.
function ingressReceipt(event, estimate) {
  const message = event.data?.message, id = message?.toolCallId;
  const text = message?.content?.[0]?.text;
  if (event.surfaceOp !== "append" || typeof text !== "string" || !validArchiveId("ingress", id)) return;
  // Cover the entire 650-token preview (four characters per token on the
  // host meter), including repeated call IDs and the final shell receipt.
  const tail = text.slice(-8192);
  const prefix = "\n[shadow:ingress:" + id + "]\n[Live Compact ingress preview: ";
  const index = tail.lastIndexOf(prefix);
  if (index < 0) return;
  const footer = tail.slice(index + prefix.length);
  const match = /^\d+ lines \/ ~(\d+) tokens \((\d+) saved\)\. Verbatim output archived as /.exec(footer);
  const link = `ingress:${id} — call live_compact_context {"action":"read","target":"ingress:${id}"`;
  if (!match || !footer.slice(match[0].length).startsWith(link)) return;
  const [receipt, ...suffix] = footer.split("\n");
  if (!receipt.endsWith(" for omitted lines.]")) return;
  // Reuse ingress's parsers, but require the entire suffix to match. A
  // valid status after unrelated text is not a generated receipt.
  const marker = suffix.join("\n");
  if (marker && terminalStatus("\n" + marker)?.marker !== marker &&
      backgroundJobReceipt(marker)?.marker !== marker) return;
  const original = Number(match[1]), hint = Number(match[2]);
  if (!positive(original) || !positive(hint) || hint > original) return;
  // Modern receipts agree with the full block price. Paper (and legacy)
  // priced only the preview text, including its final savings digits. The
  // session's current preset need not be the one that wrote this receipt.
  const { content } = message;
  let cost = estimate({ role: "user", content });
  if (original - cost !== hint && content.length > 1 && content.slice(1).every(b => b.type !== "text"))
    cost = estimate({ role: "user", content: [content[0]] });
  return positive(cost) && cost < original ? original - cost : hint;
}

// The host and Live Compact use different sources for native summaries.
// A deterministic local extract can use the same source as a native rewrite.
export function replacementKind(event, previous) {
  const src = event.data?.source, op = event.surfaceOp, refs = event.sourceEventSeqs;
  if (typeof src?.compactionId !== "string" || !src.compactionId || !Array.isArray(refs)) return;
  if (op?.op !== "replace" || !["compaction/prune", "compaction/summary"].includes(previous?.type)) return;
  const price = previous.data, seqs = price?.shadowedSeqs;
  if (!Array.isArray(seqs) || !seqs.length || !price.shadowedRange || refs.at(-seqs.length - 1) !== previous.seq ||
      price.shadowedRange.start !== op.startSeq || price.shadowedRange.end !== op.endSeq ||
      !seqs.every((n, i) => Number.isSafeInteger(n) && n >= 0 && n < previous.seq && n === refs.at(i - seqs.length))) return;
  const summary = previous.type === "compaction/summary";
  if (summary && price.compactionId !== src.compactionId) return;
  const cut = src.kind === "spine-checkpoint" &&
    (!summary || (price.provider === "local" && price.model === "spine-extract"));
  if (cut) return "cut";
  if (!summary && src.kind === "spine-fold" && src.foldId === src.compactionId) return "fold";
  if (summary && (src.kind === "compact-checkpoint" || src.kind === "spine-checkpoint")) return "native";
}

function settleNext(target, event) {
  if (event.type !== "assistant/message" || event.surfaceOp !== "append" || event.data?.interrupted) return;
  const pending = target.afterCompact?.state === "pending";
  // The history scan might end just after a checkpoint. Keep one receipt
  // while it runs, even if this live reply has no cache telemetry.
  const joining = target.end > 0 && !target.restored && !target.firstLiveReply;
  if (!pending && !joining) return;
  const receipt = { state: "observed", ...stepUsage(event.data?.usage) };
  if (joining) target.firstLiveReply = receipt;
  if (pending) target.afterCompact = receipt;
}

function observeNativeEvent(prefix, session, event) {
  if (event.type !== "user/message") return settleNext(prefix, event);
  if (event.surfaceOp?.op !== "replace" || event.seq <= (session.inheritedEventCount ?? 0)) return;
  const previous = session.eventAt?.(event.seq - 1);
  if (replacementKind(event, previous) === "native") prefix.afterCompact = { state: "pending" };
}

function recoverNativeSteps(prefix, session, end) {
  while (prefix.nativeNext < end) {
    const missed = session.eventAt?.(prefix.nativeNext);
    if (missed?.seq !== prefix.nativeNext) return false;
    observeNativeEvent(prefix, session, missed);
    prefix.nativeNext++;
  }
  return true;
}

export function observeNativeStep(state, session, event) {
  const prefix = state?.statsPrefix;
  if (!prefix || prefix.session.deref() !== session || !Number.isSafeInteger(event.seq) ||
      event.seq < prefix.nativeNext) return;
  // Stand-down can hide a completed reply, including while the prefix is
  // loading. Recover this observer only. Never re-charge the missed usage.
  try {
    if (event.seq - prefix.nativeNext <= HISTORY_PAGE && recoverNativeSteps(prefix, session, event.seq)) {
      observeNativeEvent(prefix, session, event);
      prefix.nativeNext++;
      return;
    }
  } catch {} // Never let a missing event interrupt the host callback.
  // Defer large gaps to status. Never settle a later reply across a hole.
  prefix.nativeEnd = event.seq + 1;
}

function checkpoint(stats, event, previous, lastTool, estimate) {
  const src = event.data?.source, op = event.surfaceOp, refs = event.sourceEventSeqs;
  if (typeof src?.compactionId !== "string" || !src.compactionId || !Array.isArray(refs)) return;
  const fold = src.kind === "spine-fold" && src.foldId === src.compactionId;
  // A correction follows its tool result on the surface, but a step/end
  // event can be interleaved in the log. Corrections do not save tokens.
  if (fold && op === "append" && refs.length >= 3 && lastTool != null && refs[1] === lastTool) {
    stats.stageFoldCount++;
    stats.foldCallCount++;
    return;
  }
  const kind = replacementKind(event, previous);
  const cut = kind === "cut";
  const price = previous?.data;
  if (cut || kind === "fold") {
    stats[cut ? "localCutCount" : "stageFoldCount"]++;
    // Only a validated prune/replace pair can carry a signed route receipt.
    // Older checkpoints have only the structural prune and card prices.
    if (kind === "fold" && Number.isSafeInteger(src.foldTokenDelta)) return src.foldTokenDelta;
    const card = estimate(event.data);
    if (positive(price.shadowedTokenCount) && positive(card)) {
      const change = price.shadowedTokenCount - card;
      if (fold) return change;
      stats.cutSavedTokens += Math.max(0, change);
    } else if (fold) return 0;
  } else if (kind === "native") {
    stats.nativeCompactions++;
    stats.afterCompact = { state: "pending" };
  }
}

const HISTORY_PAGE = 1024;
const yieldToHost = () => new Promise(resolve => setImmediate(resolve));

async function summarize(session, end, meter, classify) {
  const start = session.inheritedEventCount ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start > end) throw Error("Invalid session boundary");
  const stats = Object.fromEntries(totals.map(key => [key, 0]));
  const first = classify && { classify, kinds: [], next: start };
  const catalog = {};
  stats.first = first;
  stats.catalog = catalog;
  const estimate = message => meter.estimateMessage(message);
  let previous, lastTool;
  // penro-fold writes one replacement call as consecutive prune/replace
  // pairs. A survivor may grow when it absorbs evidence from a deleted span.
  // Keep signed changes across page breaks and floor only the batch total.
  let lastFoldSeq, foldNet = 0;
  const seen = new Set();
  const consume = (event, seq) => {
    if (event?.seq !== seq) throw Error("Incomplete session history");
    observeFirstStep(first, event);
    observeCatalog(catalog, event);
    if (event.type === "assistant/message") observePrompt(stats, event);
    else if (event.type === "tool/result") {
      const saving = ingressReceipt(event, estimate);
      if (saving && !seen.has(event.data.message.toolCallId)) {
        seen.add(event.data.message.toolCallId);
        stats.ingressOffloadCount++;
        stats.ingressSavedTokens += saving;
      }
    } else if (event.type === "user/message") {
      const change = checkpoint(stats, event, previous, lastTool, estimate);
      if (change !== undefined) {
        if (lastFoldSeq !== seq - 2) {
          stats.foldCallCount++;
          stats.foldSavedTokens += Math.max(0, foldNet);
          foldNet = 0;
        }
        foldNet += change;
        lastFoldSeq = seq;
      }
    }
    if (event.surfaceOp) lastTool = event.type === "tool/result" ? seq : undefined;
    settleNext(stats, event);
    previous = event;
  };
  // V4 readEvents can resolve from memory. Awaiting it alone does not
  // let the host process a prompt or a timer between pages.
  const paged = typeof session.readEvents === "function";
  let snapshot;
  for (let from = start; from < end; from += HISTORY_PAGE) {
    if (end - start > HISTORY_PAGE) await yieldToHost();
    const to = Math.min(from + HISTORY_PAGE, end);
    if (!paged) snapshot ??= session.snapshotEvents();
    const events = paged ? await session.readEvents(from, to) : snapshot.slice(from, to);
    if (events.length !== to - from) throw Error("Incomplete session page");
    for (let i = 0; i < events.length; i++) consume(events[i], from + i);
  }
  stats.foldSavedTokens += Math.max(0, foldNet);
  return stats;
}

export async function restoreStats(state, session, meter, logger, { dock = false } = {}) {
  const prefix = state.statsPrefix;
  if (!prefix || !Number.isSafeInteger(prefix.end) || prefix.end < 0) return false;
  if (prefix.session.deref() !== session || state.key !== session.id) return false;
  syncLive(state, session);
  // Ownership may return before the next callback. Catch up through this
  // request's boundary when the session supports live event lookup.
  const nativeEnd = typeof session.eventAt === "function" ? session.seq : prefix.nativeEnd;
  while (prefix.nativeNext < nativeEnd) {
    await yieldToHost();
    if (state.statsPrefix !== prefix || session.seq < nativeEnd) return false;
    try {
      if (!recoverNativeSteps(prefix, session, Math.min(nativeEnd, prefix.nativeNext + HISTORY_PAGE))) return false;
    } catch { return false; }
  }
  if (prefix.restored || prefix.end === 0) {
    return true;
  }
  // After a failed read serve live counts, without replaying the same broken
  // prefix on every poll. An explicit status command can still retry.
  if (dock && prefix.warned && !prefix.pending) {
    return false;
  }
  // Polls, actions and the slash command share one flight. Merge only after
  // every page succeeds; callbacks may have added live totals while we waited.
  prefix.pending ??= summarize(session, prefix.end, meter, prefix.first?.classify).then(stats => {
    const { first, catalog } = stats;
    if (state.statsPrefix !== prefix || session.seq < prefix.end) return false;
    if (totals.some(key => !Number.isSafeInteger((state[key] ?? 0) + stats[key]))) throw Error("Invalid session totals");
    prefix.afterCompact ??= stats.afterCompact?.state === "pending" && prefix.firstLiveReply
      ? prefix.firstLiveReply : stats.afterCompact;
    delete prefix.firstLiveReply;
    for (const key of totals) state[key] = (state[key] ?? 0) + stats[key];
    state.peakTokens = Math.max(state.peakTokens ?? 0, stats.peakTokens ?? 0);
    // Hot attachment may split the initial batch or its reply across the
    // history/live boundary. Join in log order only after every page succeeded.
    if (first && !first.result) {
      first.kinds = [...first.kinds, ...prefix.first.kinds].slice(0, 3);
      first.result = prefix.first.result;
      first.next = prefix.first.next;
    }
    prefix.first = first;
    if (catalog.children) {
      for (const [id, child] of prefix.children ?? []) if (!catalog.children.has(id)) catalog.children.set(id, child);
      prefix.children = catalog.children;
    }
    prefix.restored = true;
    return true;
  }).catch(() => {
    if (!prefix.warned) logger?.warn?.("Live Compact could not load prior session statistics; showing live totals");
    prefix.warned = true;
    return false;
  }).finally(() => {
    prefix.pending = null;
    syncLive(state, session);
  });
  if (dock && prefix.end - (session.inheritedEventCount ?? 0) > HISTORY_PAGE) return null;
  const restored = await prefix.pending;
  // A sibling may have committed while the history pages were loading.
  syncLive(state, session);
  return restored;
}
