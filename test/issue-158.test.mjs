import assert from "node:assert/strict";
import test from "node:test";
import { archive } from "../penro-vault.js";
import { outerCall, setup } from "./helpers/hybrid.mjs";

const route = { provider: "antigravity", model: "gemini-helium", contextWindow: 3000 };
async function fixture(t) {
  const x = await setup(t);
  Object.assign(x.agent.options, route);
  x.begin();
  for (let i = 0; i < 4; i++) x.round("log" + i, "reference evidence\n".repeat(1000));
  x.end();
  x.begin("continue");
  assert.match(x.notice(route).messages.at(-1).content[0].text, /live_compact_notice/);
  x.args = { action: "fold", changes: [{ start_id: [...x.controller().grant.spans.keys()][0], text: "done" }] };
  return x;
}

for (const callId of ["agy-mcp-external", "unmirrored"]) {
  test("#158 missing outer call suppresses only bridge notices, preserves recall and native routes: " + callId, async t => {
    const x = await fixture(t);
    const before = [...x.session.surface.nodes];
    await assert.rejects(x.context(x.args, { callId }),
      new Error("Fold is unavailable on out-of-band MCP bridge turns (no matching trailing tool call)"));
    assert.deepEqual([...x.session.surface.nodes], before);
    assert.equal(x.controller().grant, null);
    assert.equal(x.controller().turnFoldRejections, 0);
    x.end();
    x.begin("continue again");
    x.controller().observe({ type: "turn/start" }, x.session);
    assert.deepEqual(x.notice(route).messages, []);
    archive(x.engine, x.agent, "ingress:proof", "archived evidence");
    const page = await x.context({ action: "read", target: "ingress:proof" }, { callId });
    assert.equal(page.lines[0].text, "archived evidence");
    assert.ok((await x.context({ action: "find", queries: ["reference evidence"] }, { callId })).matches.length);
    x.engine.dropSessionState(x.session.id);
    x.engine.stateFor(x.agent);
    assert.deepEqual(x.notice(route).messages, []);
    assert.ok(x.notice({ ...route, provider: "native" }).messages.length);
    assert.deepEqual(x.notice(route).messages, []);
  });
}

test("#158 a bundled call still consumes the grant without disabling native notices", async t => {
  const x = await fixture(t);
  const outer = outerCall(x, { siblings: [{ id: "other", name: "shell", arguments: "{}" }] });
  await assert.rejects(x.context(x.args, outer.exec), new Error("Fold must be called alone"));
  assert.equal(x.controller().grant, null);
  outer.finish();
  assert.ok(x.notice(route).messages.length);
});
