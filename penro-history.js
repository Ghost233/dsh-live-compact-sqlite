// Rebuild display counters from the session log, never the process-wide Shadow totals.
// Replay never holds on to raw messages or feeds historical data to the policy.
import { validArchiveId } from "./penro-ids.js";

const positive = n => Number.isSafeInteger(n) && n > 0;
const totals = ["ingressOffloadCount", "ingressSavedTokens", "localCutCount", "cutSavedTokens",
  "stageFoldCount", "foldSavedTokens", "nativeCompactions", "cacheReads", "promptTokens"];

// Several compaction engines can maintain one live Session. Only the writer
// sees the commit, while the status route may belong to another engine.
// Snapshots contain only live deltas, never replayed totals or messages.
const liveCuts = new WeakMap();
const liveNative = new WeakMap();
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

export function recordNativeCompaction(state, session) {
  liveNative.set(session, (liveNative.get(session) ?? 0) + 1);
  syncNative(state, session);
}

function syncLive(state, session) {
  syncCuts(state, session);
  syncNative(state, session);
}

// Capture the exclusive boundary before any live callbacks. Only a status
// request needs to read the prefix, including when the engine is hot-loaded.
export function bindStats(state, session) {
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
  state.statsPrefix = { session: new WeakRef(session), ...(boundary ?? livePrefix(session)) };
}

export function observePrompt(state, event) {
  if (!state || event.type !== "assistant/message" || event.data?.interrupted) return;
  if (event.seq < state.statsPrefix?.end) return;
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
  const tail = text.slice(-2048);
  const prefix = "\n[shadow:ingress:" + id + "]\n[Live Compact ingress preview: ";
  const index = tail.lastIndexOf(prefix);
  if (index < 0) return;
  const footer = tail.slice(index + prefix.length);
  const match = /^\d+ lines \/ ~(\d+) tokens \((\d+) saved\)\. Verbatim output archived as /.exec(footer);
  const link = `ingress:${id} — call live_compact_context {"action":"read","target":"ingress:${id}"`;
  if (!match || !footer.slice(match[0].length).startsWith(link)) return;
  const [receipt, marker, hintLine, extra] = footer.split("\n", 4);
  if (!receipt.endsWith(" for omitted lines.]") || extra !== undefined) return;
  if (marker && !/^\[(?:exit code: -?\d+|still running after \d+ms; moved to background job [\w.:-]+)\]$/.test(marker)) return;
  if (hintLine && hintLine !== "[hint: description omitted; include a short summary next time]") return;
  const original = Number(match[1]), hint = Number(match[2]);
  if (!positive(original) || !positive(hint) || hint > original) return;
  // Ingress prices the finished preview, including its own savings line.
  const cost = estimate({ role: "user", content: [{ type: "text", text }] });
  return positive(cost) && cost < original ? original - cost : hint;
}

function checkpoint(stats, event, previous, lastTool, estimate) {
  const src = event.data?.source, op = event.surfaceOp, refs = event.sourceEventSeqs;
  if (typeof src?.compactionId !== "string" || !src.compactionId || !Array.isArray(refs)) return;
  const fold = src.kind === "spine-fold" && src.foldId === src.compactionId;
  // A correction follows its tool result on the surface, but a step/end
  // event can be interleaved in the log. Corrections do not save tokens.
  if (fold && op === "append" && refs.length >= 3 && lastTool != null && refs[1] === lastTool) {
    stats.stageFoldCount++;
    return;
  }
  if (op?.op !== "replace" || !["compaction/prune", "compaction/summary"].includes(previous?.type)) return;
  const price = previous.data, seqs = price?.shadowedSeqs;
  if (!Array.isArray(seqs) || !seqs.length || !price.shadowedRange || refs.at(-seqs.length - 1) !== previous.seq ||
      price.shadowedRange.start !== op.startSeq || price.shadowedRange.end !== op.endSeq ||
      !seqs.every((n, i) => Number.isSafeInteger(n) && n >= 0 && n < previous.seq && n === refs.at(i - seqs.length))) return;
  const summary = previous.type === "compaction/summary";
  if (summary && price.compactionId !== src.compactionId) return;
  const cut = src.kind === "spine-checkpoint" &&
    (!summary || (price.provider === "local" && price.model === "spine-extract"));
  if (cut || (fold && !summary)) {
    stats[cut ? "localCutCount" : "stageFoldCount"]++;
    const card = estimate(event.data);
    if (positive(price.shadowedTokenCount) && positive(card)) {
      stats[cut ? "cutSavedTokens" : "foldSavedTokens"] += Math.max(0, price.shadowedTokenCount - card);
    }
  } else if (summary && (src.kind === "compact-checkpoint" || src.kind === "spine-checkpoint")) {
    stats.nativeCompactions++;
  }
}

const HISTORY_PAGE = 1024;
const yieldToHost = () => new Promise(resolve => setImmediate(resolve));

async function summarize(session, end, meter) {
  const start = session.inheritedEventCount ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start > end) throw Error("Invalid session boundary");
  const stats = Object.fromEntries(totals.map(key => [key, 0]));
  const estimate = message => meter.estimateMessage(message);
  let previous, lastTool;
  const seen = new Set();
  const consume = (event, seq) => {
    if (event?.seq !== seq) throw Error("Incomplete session history");
    if (event.type === "assistant/message") observePrompt(stats, event);
    else if (event.type === "tool/result") {
      const saving = ingressReceipt(event, estimate);
      if (saving && !seen.has(event.data.message.toolCallId)) {
        seen.add(event.data.message.toolCallId);
        stats.ingressOffloadCount++;
        stats.ingressSavedTokens += saving;
      }
    } else if (event.type === "user/message") checkpoint(stats, event, previous, lastTool, estimate);
    if (event.surfaceOp) lastTool = event.type === "tool/result" ? seq : undefined;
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
  return stats;
}

export async function restoreStats(state, session, meter, logger, { dock = false } = {}) {
  const prefix = state.statsPrefix;
  if (!prefix || !Number.isSafeInteger(prefix.end) || prefix.end < 0) return false;
  if (prefix.session.deref() !== session || state.key !== session.id) return false;
  syncLive(state, session);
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
  prefix.pending ??= summarize(session, prefix.end, meter).then(stats => {
    if (state.statsPrefix !== prefix || session.seq < prefix.end) return false;
    if (totals.some(key => !Number.isSafeInteger((state[key] ?? 0) + stats[key]))) throw Error("Invalid session totals");
    for (const key of totals) state[key] = (state[key] ?? 0) + stats[key];
    state.peakTokens = Math.max(state.peakTokens ?? 0, stats.peakTokens ?? 0);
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
