import assert from "node:assert/strict";
import test from "node:test";
import { outerCall, setup } from "./helpers/hybrid.mjs";

async function fixture(t) {
  const x = await setup(t);
  x.begin();
  for (let i = 0; i < 3; i++) x.round("evidence" + i, "report evidence\n".repeat(800));
  x.end();
  x.begin("continue");
  const notice = x.notice({ contextWindow: 3000 }).messages.at(-1).content[0].text;
  const ids = [...x.controller().grant.spans.keys()];
  assert.equal(ids.length, 3);
  const range = ids[0] + ".." + ids[2];
  assert.ok(notice.includes(range));
  assert.match(notice, /A\.\.B pass {"start_id":"A","end_id":"B"}/);
  const outer = outerCall(x);
  const fold = change => x.context({ action: "fold", changes: [{ text: "Verified report", ...change }] }, outer.exec);
  return { x, ids, range, fold };
}

test("#150 schema explains both IDs without a host-side pattern", async t => {
  const x = await setup(t);
  for (const id of ["start_id", "end_id"]) {
    const field = x.tool().parameters.properties.changes.items.properties[id];
    assert.match(field.description, /A\.\.B.*"start_id":"A","end_id":"B".*omit end_id/i);
    assert.equal("pattern" in field, false);
  }
});

for (const extra of [{}, { end_id: "" }]) test("#150 safely normalize range with " + JSON.stringify(extra), async t => {
  const { x, range, fold } = await fixture(t);
  assert.equal((await fold({ start_id: range, ...extra })).folded.length, 1);
  assert.equal(x.controller().turnFoldRejections, 0);
  assert.equal(x.session.snapshotEvents().find(e => e.type === "compaction/prune").data.shadowedSeqs.length, 6);
});

test("#150 shorthand cannot cross a hole in the grant", async t => {
  const { x, range, ids, fold } = await fixture(t);
  x.controller().grant.spans.delete(ids[1]);
  const before = [...x.session.surface.nodes];
  await assert.rejects(fold({ start_id: range }), /Protected or stale range/);
  assert.deepEqual([...x.session.surface.nodes], before);
});

test("#150 malformed ranges and summaries give precise retry guidance", async t => {
  for (const [change, error] of [
    [() => ({ start_id: "r12..r34" }), /Split notice A\.\.B/],
    [([a,b]) => ({ start_id: a + ".." + b, end_id: b }), /Split notice/],
    [([a,b]) => ({ start_id: b + ".." + a }), /precedes/],
    [() => ({ start_id: "x999999" }), /Unknown fold start_id/],
    [([a]) => ({ start_id: a, text: " " }), /non-empty/],
    [([a]) => ({ start_id: a, text: "x".repeat(32001) }), /32000/],
    [([a]) => ({ start_id: a, text: "<penro_directory>" }), /Omit penro_directory/],
  ]) {
    const { ids, fold } = await fixture(t);
    await assert.rejects(fold(change(ids)), error);
  }
});
