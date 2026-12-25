// Rebuild display counters from the session log, never the process-wide Shadow totals.
// Replay never holds on to raw messages or feeds historical data to the policy.
import { validArchiveId } from "./penro-ids.js";

const positive = n => Number.isSafeInteger(n) && n > 0;
const totals = ["ingressOffloadCount", "ingressSavedTokens", "localCutCount", "cutSavedTokens",
  "stageFoldCount", "foldSavedTokens", "nativeCompactions", "cacheReads", "promptTokens"];

// Several compaction engines can maintain one live Session. Only the writer
// sees the commit, while the status route may belong to another engine.
// Snapshots contain only live L2 deltas, never replayed totals or messages.
const liveCuts = new WeakMap();
// Session.append may synchronously bind a sibling engine before recordLocalCut.
// Exclude that replacement from its prefix so it belongs only to the live delta.
const pendingCuts = new WeakMap();
export function appendCutCheckpoint(session, message, options) {
  pendingCuts.set(session, session.seq);
  try { return session.append("user/message", message, options); }
  finally { pendingCuts.delete(session); }
}
const noCuts = { count: 0, saved: 0 };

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
  // Earlier commits already belong to the history prefix for this binding.
  state.statsPrefix = { session: new WeakRef(session), end: pendingCuts.get(session) ?? session.seq, cuts: liveCuts.get(session) ?? noCuts };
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
  if (typeof session.readEvents === "function") {
    for (let from = start; from < end; from += 1024) {
      const to = Math.min(from + 1024, end);
      const events = await session.readEvents(from, to);
      if (events.length !== to - from) throw Error("Incomplete session page");
      for (let i = 0; i < events.length; i++) consume(events[i], from + i);
    }
  } else if (start < end) {
    // Older DSH versions expose only the synchronous snapshot.
    const events = session.snapshotEvents();
    for (let i = start; i < end; i++) consume(events[i], i);
  }
  return stats;
}

export async function restoreStats(state, session, meter, logger) {
  const prefix = state.statsPrefix;
  if (!prefix || !Number.isSafeInteger(prefix.end) || prefix.end < 0) return false;
  if (prefix.session.deref() !== session || state.key !== session.id) return false;
  if (prefix.restored || prefix.end === 0) {
    syncCuts(state, session);
    return true;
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
  }).finally(() => { prefix.pending = null; });
  const restored = await prefix.pending;
  // A sibling may have committed while the history pages were loading.
  syncCuts(state, session);
  return restored;
}
