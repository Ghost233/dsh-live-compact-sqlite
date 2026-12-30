// Owner-only inspection. No agent activation, disk paths, Shadow lookups or model calls.
import { bindStats, firstStepFromHistory, restoreStats } from "./penro-history.js";
import { dockStatistics } from "./penro-controls.js";

const FIRST_LIMIT = 256;
const HISTORY_LIMIT = 4096;
const unavailable = { state: "unavailable" };

function sameChild(header, parentId, child) {
  return header?.origin === "subagent" && header.id === child.id &&
    header.parentSession === parentId && header.id !== parentId && header.createdAt === child.createdAt;
}

function firstRecord(session, events, classify) {
  if (session.header.isSeeded || session.inheritedEventCount) return { state: "inherited" };
  const end = Math.min(events.length, FIRST_LIMIT);
  const result = firstStepFromHistory({ ...session, seq: end }, events.slice(0, end), classify);
  return result.state === "pending" && events.length > end ? unavailable : result;
}

// Only compact receipts are cached. A revision token is meaningful solely for
// this exact storage instance and session; a new revision forces a fresh read.
export function prefixInspector(classify) {
  const live = new WeakMap(), stores = new WeakMap(), residents = new WeakMap();

  async function readStored(storage, snapshot, child, project) {
    const { header, revision } = snapshot;
    let store = stores.get(storage);
    if (!store) stores.set(storage, store = { views: new Map(), first: new WeakMap() });
    // Child descriptors live in one parent catalog. Releasing that catalog
    // releases its receipts without a global FIFO that thrashes on long lists.
    const cache = child ? store.first : store.views;
    const key = child ?? header.id;
    const previous = cache.get(key);
    if (revision != null && previous?.revision === revision && previous.createdAt === header.createdAt &&
        previous.parent === header.parentSession && previous.seeded === header.isSeeded && previous.origin === header.origin)
      return previous.result;
    const result = (async () => {
      const reader = await storage.open(header.id, "read");
      try {
        const current = reader.header;
        if (current?.id !== header.id || current.createdAt !== header.createdAt ||
            current.origin !== header.origin || current.parentSession !== header.parentSession ||
            current.isSeeded !== header.isSeeded) return null;
        const limit = child ? FIRST_LIMIT : HISTORY_LIMIT;
        const { events } = await reader.read(0, limit + 1);
        const session = { id: current.id, header: current, inheritedEventCount: reader.inheritedEventCount,
          seq: events.length, readEvents: async (from, to) => events.slice(from, to) };
        return await project(session, events, events.length > limit);
      } finally { await reader.close(); }
    })();
    if (revision != null) {
      cache.set(key, { revision, createdAt: header.createdAt, parent: header.parentSession,
        seeded: header.isSeeded, origin: header.origin, result });
      if (!child && cache.size > 16) cache.delete(cache.keys().next().value);
    }
    try {
      const value = await result;
      if (!value && cache.get(key)?.result === result) cache.delete(key);
      return value;
    }
    catch (error) {
      if (cache.get(key)?.result === result) cache.delete(key);
      throw error;
    }
  }

  async function childRecord(engine, parentId, child) {
    const session = engine.hostService("sessions")?.get?.(child.id) ??
      engine.hostService("agents")?.get?.(child.id)?.session;
    if (session) {
      if (!sameChild(session.header, parentId, child) || !Number.isSafeInteger(session.seq) || session.seq < 0)
        return unavailable;
      const prior = live.get(session);
      if (prior && session.seq >= prior.end && (prior.end === session.seq || prior.record.state !== "pending"))
        return prior.record;
      const end = Math.min(session.seq, FIRST_LIMIT + 1);
      const events = session.readEvents ? await session.readEvents(0, end) : session.snapshotEvents().slice(0, end);
      if (session.seq < end || events.length !== end || !sameChild(session.header, parentId, child)) return unavailable;
      const record = firstRecord({ header: session.header, inheritedEventCount: session.inheritedEventCount, seq: end }, events, classify);
      live.set(session, { end, record });
      return record;
    }
    const storage = engine.hostService("sessionPersistence");
    const snapshot = await storage?.stat?.(child.id);
    if (!sameChild(snapshot?.header, parentId, child) || snapshot.formatStatus === "migration-required") return unavailable;
    return await readStored(storage, snapshot, child, (session, events) => firstRecord(session, events, classify)) ?? unavailable;
  }

  async function children(engine, parentId, catalog) {
    const entries = [...catalog.values()];
    const rows = new Array(entries.length);
    let next = 0;
    async function worker() {
      while (next < entries.length) {
        const index = next++, child = entries[index];
        let record = unavailable;
        try { record = await childRecord(engine, parentId, child); }
        catch { /* A missing or retired child must not hide its siblings. */ }
        rows[index] = { name: child.name, ...record };
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, entries.length) }, worker));
    return rows;
  }

  async function summarize(engine, session) {
    const state = { key: session.id };
    bindStats(state, session, classify);
    if (!await restoreStats(state, session, engine.ctx.tokenMeter)) return null;
    const savedByLayer = { offloads: state.ingressSavedTokens ?? 0, cuts: state.cutSavedTokens ?? 0,
      folds: state.foldSavedTokens ?? 0 };
    return { catalog: state.statsPrefix.children, view: {
      ...(state.statsPrefix.afterCompact && { afterCompact: state.statsPrefix.afterCompact }),
      ...dockStatistics(state, session, true, true), sessionTotals: true,
      offloads: state.ingressOffloadCount ?? 0, cuts: state.localCutCount ?? 0,
      folds: state.stageFoldCount ?? 0, nativeCompactions: state.nativeCompactions ?? 0,
      peakTokens: state.peakTokens, savedByLayer,
      savedTokens: savedByLayer.offloads + savedByLayer.cuts + savedByLayer.folds,
      cacheHitRate: state.promptTokens ? state.cacheReads / state.promptTokens : null,
      cacheReadTokens: state.promptTokens ? state.cacheReads : null, measuredPromptTokens: state.promptTokens || null,
    } };
  }

  async function present(engine, id, result, enabled, includeChildren = false) {
    if (!result) return null;
    const view = result.view ? { ...result.view } : { firstStepPrefix: result.first, partial: true };
    if (!enabled) {
      delete view.afterCompact;
      delete view.prefixOptimization;
    } else if (view.prefixOptimization) {
      // A stored snapshot proves usage, not who will own the next dispatch.
      view.prefixOptimization = { state: "history", firstUsage: view.prefixOptimization.firstUsage };
    }
    view.firstStepPrefixEnabled = enabled;
    if (!enabled && view.firstStepPrefix?.state !== "observed") {
      delete view.firstStepPrefix;
      delete view.childCount;
    }
    if (includeChildren && view.childCount) view.children = await children(engine, id, result.catalog);
    return view;
  }

  async function history(engine, storage, snapshot, enabled, includeChildren) {
    const result = await readStored(storage, snapshot, null, (session, events, truncated) =>
      truncated ? { first: firstRecord(session, events, classify) } : summarize(engine, session));
    return present(engine, snapshot.header.id, result, enabled, includeChildren);
  }

  // A child can outlive its preset, or retain a Session without a live Agent.
  // Use the resident event boundary, never open a competing storage reader.
  async function resident(engine, session, enabled) {
    const { seq, header, inheritedEventCount } = session;
    if (!Number.isSafeInteger(seq) || seq < 0 || typeof session.readEvents !== "function") return null;
    const previous = residents.get(session);
    const { createdAt, parentSession, isSeeded } = header;
    if (previous?.seq === seq && previous.inheritedEventCount === inheritedEventCount &&
        previous.createdAt === createdAt && previous.parentSession === parentSession && previous.isSeeded === isSeeded)
      return present(engine, session.id, await previous.result, enabled);
    const result = (async () => {
      if (seq <= HISTORY_LIMIT) return summarize(engine, session);
      const events = await session.readEvents(0, FIRST_LIMIT + 1);
      return events.length === FIRST_LIMIT + 1 ? { first: firstRecord(session, events, classify) } : null;
    })().catch(() => null);
    residents.set(session, { seq, createdAt, parentSession, isSeeded, inheritedEventCount, result });
    const value = await result;
    if (!value && residents.get(session)?.result === result) residents.delete(session);
    return present(engine, session.id, value, enabled);
  }

  return { children, history, resident };
}
