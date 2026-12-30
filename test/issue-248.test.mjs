import assert from "node:assert/strict";
import test from "node:test";
import { outerCall, setup } from "./helpers/hybrid.mjs";

test("#248 fold notice reserves the real directory and a normal summary budget", async t => {
  const x = await setup(t, { localCut: false });
  x.begin("first");
  x.round("a", "evidence ".repeat(1400));
  x.end();
  x.begin("second");
  x.round("b", "small output ".repeat(110), "run_code", { code: "1" });
  x.end();
  x.begin("continue");
  const notice = x.notice({ contextWindow: 4000 }).messages.at(-1)?.content[0].text;
  const c = x.controller();
  const ids = [...c.grant.spans.keys()];
  assert.equal(ids.length, 1, "only the range that can pay for its real directory and a normal summary is advertised");
  const [big] = ids;
  assert.match(notice, new RegExp(big));
  assert.equal(notice.match(/r\d{6}/g).length, 1);
  const outer = outerCall(x);
  const result = await x.context({ action: "fold", changes: [
    { start_id: big, text: "Verified first task outcome with key evidence retained." },
  ] }, outer.exec);
  outer.finish();
  assert.equal(result.folded.length, 1);
  assert.equal(c.turnFoldRejections, 0);
});