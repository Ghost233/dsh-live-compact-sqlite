import assert from "node:assert/strict";
import test from "node:test";
import { bindStats, restoreStats } from "../penro-history.js";
import { setup, persist } from "./helpers/hybrid.mjs";

test("#157 attach during append, reopen and replay agree even with a route-adjusted cut price", async t => {
  const x = await setup(t);
  x.begin();
  const from = x.session.surface.nodes.length;
  const { seq: end } = x.round("discounted", "report line\n".repeat(1500));
  const seqs = x.session.surface.nodes.slice(from);
  const estimate = seqs.reduce((sum, seq) =>
    sum + x.meter.estimateMessage(x.session.deriveEventMessage(x.session.eventAt(seq))), 0);
  x.round("tail", "recent");
  x.end();
  x.capture();
  const sibling = { key: x.session.id }, append = x.session.append.bind(x.session);
  t.mock.method(x.session, "append", (...args) => {
    const event = append(...args);
    if (event.data?.source?.kind === "spine-checkpoint") bindStats(sibling, x.session);
    return event;
  });
  await x.engine.commitSelectedSpan(x.agent, { start: seqs[0], end, tokens: estimate + 300,
    card: { ok: true, text: "Read report" } }, x.signal);
  const events = x.session.snapshotEvents();
  const card = events.find(e => e.data?.source?.kind === "spine-checkpoint");
  const price = events[card.seq - 1].data.shadowedTokenCount;
  const saved = price - x.meter.estimateMessage(card.data);
  const check = async (state, session) => {
    assert.equal(await restoreStats(state, session, x.meter), true);
    assert.deepEqual([state.localCutCount, state.cutSavedTokens], [1, saved]);
  };
  await check(x.engine.stateFor(x.agent), x.session);
  await check(sibling, x.session);
  await check(sibling, x.session);
  x.engine.dropSessionState(x.session.id);
  await check(x.engine.stateFor(x.agent), x.session);
  if (x.engine.answeredRoute != null) {
    assert.equal(price, estimate);
    const storage = await persist(x);
    const reader = await storage.backend().open(x.session.id, "read");
    let log;
    try { log = { header: reader.header, inheritedEventCount: 0, ...await reader.read() }; }
    finally { await reader.close(); }
    const y = await setup(t, {}, log);
    await check(y.engine.stateFor(y.agent), y.session);
  }
});
