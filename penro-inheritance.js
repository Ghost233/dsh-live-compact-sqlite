import { isDeepStrictEqual } from "node:util";
import { archiveTarget, validArchiveId, validId } from "./penro-ids.js";

function unavailable(missing = false) {
  const error = Error("Inherited archive unavailable: could not verify an original result or checkpoint in the fork prefix");
  if (missing) error.code = "ENOENT";
  throw error;
}

function matches(event, kind, id) {
  if (kind === "cut" || kind === "fold") {
    if (event.type !== "user/message") return false;
    const source = event.data.source;
    return kind === "fold" ? source?.kind === "spine-fold" && source.foldId === id
      : source?.kind === "spine-checkpoint" && source.compactionId === id;
  }
  return event.type === "tool/result" && event.data.message.toolCallId === id;
}

async function sameEvent(source, event) {
  if (!source?.readEvents || source.header?.origin === "subagent" || source.seq <= event.seq) return false;
  const [original] = await source.readEvents(event.seq, event.seq + 1);
  return isDeepStrictEqual(original, event);
}

// A source name alone is not authority. Rewind and side sessions name their
// parent. Ordinary forks omit it: only accept a unique, live, original owner
// of the identical durable event. Never search historical session directories.
async function originalOwner(engine, child, event, signal) {
  const sessions = engine.hostService("sessions");
  const visited = new Set([child.id]);
  let current = child;
  while (event.seq < current.inheritedEventCount) {
    signal?.throwIfAborted();
    if (!current.header?.isSeeded || current.header.origin === "subagent") unavailable();
    const parent = current.header.parentSession;
    if (parent === undefined) {
      let owner;
      for (const candidate of sessions?.list?.() ?? []) {
        signal?.throwIfAborted();
        if (visited.has(candidate.id) || candidate.header?.cwd !== child.header.cwd ||
            !Number.isSafeInteger(candidate.inheritedEventCount) || candidate.inheritedEventCount > event.seq) continue;
        if (await sameEvent(candidate, event)) {
          if (owner) unavailable();
          owner = candidate;
        }
      }
      if (!owner) unavailable(true);
      current = owner;
      break;
    }
    if (!validId(parent) || parent === "." || visited.has(parent)) unavailable();
    visited.add(parent);
    current = sessions?.get?.(parent) ?? await engine.hostService("sessionData")?.open?.(parent, { mode: "read", signal });
    if (!current) unavailable(true);
    if (current.header?.id !== parent || !Number.isSafeInteger(current.inheritedEventCount) ||
        !(await sameEvent(current, event))) unavailable();
  }
  const id = current.header.id;
  if (!validId(id) || id === child.id || id === ".") unavailable();
  return id;
}

export async function inheritedSource(engine, session, target, signal) {
  const limit = session.inheritedEventCount;
  const { key, resultSeq } = archiveTarget(target) ?? {};
  if (!limit || !key) return;
  const match = /^(?:(ingress|cut|fold):)?([^:#]+)(:catalog)?$/.exec(key);
  if (!match) return;
  const [, kind, id, catalog] = match;
  if (!validArchiveId(kind ?? "ingress", id) || (catalog && kind !== "fold")) return;
  if (kind === "fold" && id === "index") return;
  if (!session.header?.isSeeded || !Number.isSafeInteger(limit) || limit < 1 || limit >= session.seq) unavailable();
  const revision = session.seq;
  const events = await session.readEvents(0, revision);
  const candidates = events.filter((e) => matches(e, kind, id));
  const inherited = candidates.filter((e) => e.seq < limit);
  if (!inherited.length) return;
  // A child-local #S must stay in the child. A parent ID with multiple
  // inherited occurrences cannot be proven by one event and one archive.
  if (resultSeq !== undefined && candidates.some((e) => e.seq === resultSeq && e.seq >= limit)) return;
  const [event] = inherited;
  if (inherited.length !== 1 || (resultSeq === undefined ? candidates.length !== 1 : event.seq !== resultSeq))
    unavailable();
  if (events[limit]?.type !== "session/end-seed" || !events[limit].data.inherited) unavailable();
  const message = event.type === "tool/result" ? event.data.message : event.data;
  if (!message.id || events[event.seq] !== event) unavailable();
  if (event.type === "user/message") {
    const price = events[event.seq - 1];
    const refs = event.sourceEventSeqs;
    const seqs = price?.data?.shadowedSeqs;
    if (event.surfaceOp?.op !== "replace" || !Array.isArray(refs) || !Array.isArray(seqs) || !seqs.length ||
        !["compaction/prune", "compaction/summary"].includes(price.type) ||
        refs.at(-seqs.length - 1) !== price.seq ||
        !seqs.every((seq, i) => Number.isSafeInteger(seq) && seq >= 0 && seq < price.seq && seq === refs.at(i - seqs.length)))
      unavailable();
  }
  try {
    const id = await originalOwner(engine, session, event, signal);
    signal?.throwIfAborted();
    if (session.seq !== revision || engine.disposed || engine.standDown()) unavailable();
    return { id, event, target };
  } catch (error) {
    signal?.throwIfAborted();
    unavailable(error.code === "ENOENT");
  }
}
