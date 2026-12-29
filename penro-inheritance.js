import { isDeepStrictEqual } from "node:util";
import { archiveTarget, validArchiveId, validId } from "./penro-ids.js";

function unavailable(missing = false) {
  const error = Error("Inherited archive unavailable: could not verify an original result or checkpoint in the fork prefix");
  if (missing) error.code = "ENOENT";
  throw error;
}

function matches(event, kind, id, summary) {
  if (kind === "official") {
    if (event.type !== "user/message" || event.data.source?.kind !== "compact-checkpoint") return false;
    // A newer summary can quote older pointers. Only the appended backup block
    // on this replacement can bind a parent archive.
    if (summary?.type !== "compaction/summary" || !Array.isArray(summary.data?.summary)) return false;
    const footer = summary.data.summary.at(-1)?.text;
    return typeof footer === "string" && footer.startsWith(`[shadow:official:${id}]\n[Live Compact official backup:`) &&
      Array.isArray(event.data.content) && event.data.content.some(block => block?.text === footer);
  }
  if (kind === "cut" || kind === "fold") {
    if (event.type !== "user/message") return false;
    const source = event.data.source;
    return kind === "fold" ? source?.kind === "spine-fold" && source.foldId === id
      : source?.kind === "spine-checkpoint" && source.compactionId === id;
  }
  return event.type === "tool/result" && event.data.message.toolCallId === id;
}

async function sameEvent(source, event, summary) {
  if (!source?.readEvents || source.header?.origin === "subagent" || source.seq <= event.seq) return false;
  // The inherited boundary must not split the summary/checkpoint pair.
  if (summary && source.inheritedEventCount === event.seq) return false;
  const originals = await source.readEvents(summary?.seq ?? event.seq, event.seq + 1);
  return isDeepStrictEqual(originals, summary ? [summary, event] : [event]);
}

// A source name alone is not authority. Rewind and side sessions name their
// parent. Ordinary forks omit it: only accept a unique, live, original owner
// of the identical durable event. Never search historical session directories.
async function originalOwner(engine, child, event, signal, summary) {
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
        if (await sameEvent(candidate, event, summary)) {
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
        !(await sameEvent(current, event, summary))) unavailable();
  }
  const id = current.header.id;
  if (!validId(id) || id === child.id || id === ".") unavailable();
  return id;
}

// V4 event positions are append-only. Keep just the last lookup per Session,
// never message data, parent handles or a decision to allow a read.
const cursors = new WeakMap();
const pageSize = 256;

async function range(session, start, end, signal) {
  signal?.throwIfAborted();
  const events = await session.readEvents(start, end);
  signal?.throwIfAborted();
  if (events.length !== end - start || !events.every((event, i) => event?.seq === start + i)) unavailable();
  return events;
}

async function positions(session, kind, id, limit, revision, signal) {
  const last = cursors.get(session);
  const cursor = last && last.sessionId === session.id && last.limit === limit && last.next <= revision &&
    last.kind === kind && last.id === id ? { ...last } :
    { sessionId: session.id, limit, kind, id, next: 0, inherited: 0, local: false };
  let previous;
  // Only the official footer needs the preceding event across scan boundaries.
  if (kind === "official" && cursor.next && cursor.next < revision)
    [previous] = await range(session, cursor.next - 1, cursor.next, signal);
  while (cursor.next < revision) {
    const end = Math.min(cursor.next + pageSize, revision);
    for (const event of await range(session, cursor.next, end, signal)) {
      if (matches(event, kind, id, previous)) {
        if (event.seq < limit) {
          cursor.first ??= event.seq;
          cursor.inherited++;
        } else cursor.local = true;
      }
      previous = event;
    }
    cursor.next = end;
  }
  signal?.throwIfAborted();
  if (session.seq !== revision || session.inheritedEventCount !== limit) unavailable();
  cursors.set(session, cursor);
  return cursor;
}

export async function inheritedSource(engine, session, target, signal) {
  const limit = session.inheritedEventCount;
  const { key, resultSeq } = archiveTarget(target) ?? {};
  if (!limit || !key) return;
  const match = /^(?:(ingress|cut|fold|official):)?([^:#]+)(:catalog)?$/.exec(key);
  if (!match) return;
  const [, kind = "ingress", id, catalog] = match;
  if (!validArchiveId(kind, id) || (catalog && kind !== "fold")) return;
  if (kind === "official" && !/^[0-9]+-[a-f0-9]{8}$/.test(id)) return;
  if (kind === "fold" && id === "index") return;
  if (!session.header?.isSeeded || !Number.isSafeInteger(limit) || limit < 1 || limit >= session.seq) unavailable();
  const revision = session.seq;
  const { first, inherited, local } = await positions(session, kind, id, limit, revision, signal);
  if (!inherited) return;
  // A child-local #S must stay in the child. A parent ID with multiple
  // inherited occurrences cannot be proven by one event and one archive.
  if (resultSeq !== undefined && resultSeq >= limit && resultSeq < revision) {
    const [selected] = await range(session, resultSeq, resultSeq + 1, signal);
    if (matches(selected, kind, id)) return;
  }
  if (inherited !== 1 || (resultSeq === undefined ? local : first !== resultSeq)) unavailable();
  const [boundary] = await range(session, limit, limit + 1, signal);
  if (boundary.type !== "session/end-seed" || !boundary.data.inherited) unavailable();
  const start = kind === "ingress" ? first : Math.max(0, first - 1);
  const evidence = await range(session, start, first + 1, signal);
  const event = evidence.at(-1), price = evidence.at(-2);
  if (!matches(event, kind, id, price)) unavailable();
  const message = event.type === "tool/result" ? event.data.message : event.data;
  if (!message.id) unavailable();
  let summary;
  if (event.type === "user/message") {
    const refs = event.sourceEventSeqs;
    const seqs = price?.data?.shadowedSeqs;
    if (event.surfaceOp?.op !== "replace" || !Array.isArray(refs) || !Array.isArray(seqs) || !seqs.length ||
        !["compaction/prune", "compaction/summary"].includes(price.type) ||
        refs.at(-seqs.length - 1) !== price.seq ||
        !seqs.every((seq, i) => Number.isSafeInteger(seq) && seq >= 0 && seq < price.seq && seq === refs.at(i - seqs.length)))
      unavailable();
    if (kind === "official") {
      const { compactionId, shadowedRange } = price.data;
      if (price.seq !== event.seq - 1 || typeof compactionId !== "string" || !compactionId ||
          compactionId !== message.source.compactionId || !shadowedRange ||
          shadowedRange?.start !== event.surfaceOp.startSeq || shadowedRange?.end !== event.surfaceOp.endSeq) unavailable();
      summary = price;
    }
  }
  try {
    const id = await originalOwner(engine, session, event, signal, summary);
    signal?.throwIfAborted();
    if (session.seq !== revision || session.inheritedEventCount !== limit || engine.disposed || engine.standDown()) unavailable();
    // The official pager checks the summary; cut/fold pagers check the message.
    return { id, event: summary ?? event, target };
  } catch (error) {
    signal?.throwIfAborted();
    unavailable(error.code === "ENOENT");
  }
}
