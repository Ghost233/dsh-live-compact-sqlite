import assert from "node:assert/strict";
import test from "node:test";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { archive } from "../penro-vault.js";
import { outerCall, setup } from "./helpers/hybrid.mjs";

const urgent = { contextWindow: 3000 };
const paused = new Error("Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)");
const change = (start_id) => ({ start_id, text: "Completed " + start_id });

async function fixture(t, ranges = 1) {
  const x = await setup(t, { localCut: false });
  for (let i = 0; i < ranges; i++) {
    x.begin("task " + i);
    for (let j = 0; j < (ranges === 1 ? 3 : 1); j++)
      x.round("work-" + i + "-" + j, "evidence record\n".repeat(600));
    x.end();
  }
  x.begin("continue");
  return x;
}

function prompt(x) {
  const text = x.notice(urgent).messages.at(-1)?.content[0].text;
  assert.match(text, /Low headroom .*Fold now\./);
  return text;
}

function nextTurn(x) {
  x.end();
  x.begin("continue");
  // Detached fixture sessions do not emit session/event.
  x.controller().observe({ type: "turn/start" }, x.session);
}

function assertReset(c) {
  assert.equal(c.turnFoldRejections, 0);
  assert.equal(c.consecutiveFoldRejections, 0);
  assert.equal(c.foldPausedForTurn, false);
  assert.equal(c.foldCooldownUntilStep, 0);
}

for (const bundled of [false, true]) {
  test(`urgent ${bundled ? "bundled" : "non-contiguous"} folds stop after two failures through step 40`, async (t) => {
    const x = await fixture(t);
    archive(x.engine, x.agent, "ingress:proof", "archived evidence");
    prompt(x);
    const c = x.controller(), ids = [...c.grant.spans.keys()];
    assert.equal(ids.length, 3);
    const records = [];
    t.mock.method(x.engine, "recordDecision", (_, record) => records.push(record));
    const expected = new Error(bundled ? "Fold must be called alone" :
      `Invalid non-contiguous fold boundary: work skips ${ids[1]} after ${ids[0]}`);
    const args = { action: "fold", changes: [ids[0], ids[2]].map(change) };
    for (let step = 1; step <= 2; step++) {
      const outer = outerCall(x, bundled ? {
        siblings: [{ id: "sibling-" + step, name: "todo_write", arguments: "{}" }],
      } : {});
      c.observe(outer.event, x.session);
      await assert.rejects(x.context(args, outer.exec), expected);
      outer.finish();
      assert.deepEqual(records.at(-1), {
        phase: "stage-fold", result: "rejected", reason: expected.message,
        turnFoldRejections: step, consecutiveFoldRejections: step, paused: step === 2,
      });
      if (step === 1) {
        if (bundled) assert.equal(c.grant, null);
        prompt(x);
        assert.equal(c.grant.retry, !bundled);
      }
    }
    assert.equal(c.grant, null);
    assert.equal(c.foldCooldownUntilStep, 0);
    const decide = t.mock.method(c.policy, "decide");
    for (let step = 3; step <= 40; step++) {
      assert.equal(x.notice(urgent).messages.length, 0, "step " + step);
      const outer = outerCall(x, { name: step === 3 ? "live_compact_context" : "shell" });
      c.observe(outer.event, x.session);
      if (step === 3) {
        await assert.rejects(x.context({ ...args, action: bundled ? "replace" : "fold" }, outer.exec), paused);
        assert.deepEqual(records.at(-1), {
          phase: "stage-fold", result: "rejected", reason: "fold-paused",
          turnFoldRejections: 3, consecutiveFoldRejections: 3, paused: true,
        });
      }
      outer.finish();
    }
    assert.equal(decide.mock.callCount(), 0);
    assert.equal(c.state.stageFoldCount ?? 0, 0);
    const page = await x.context({ action: "read", target: "ingress:proof" });
    assert.equal(page.lines[0].text, "archived evidence");
    assert.equal((await x.context({ action: "find", queries: ["evidence record"] })).matches.length, 3);
    nextTurn(x);
    assert.equal(c.turnFoldRejections, 0);
    assert.equal(c.consecutiveFoldRejections, 3);
    prompt(x);
    const retry = outerCall(x);
    await x.context({ action: "replace", changes: [change(ids[0])] }, retry.exec);
    retry.finish();
    assertReset(c);
    assert.equal(c.state.stageFoldCount, 1);
  });
}

for (const full of [true, false]) test(`archive ${full ? "full" : "unavailable"} pauses on the first rejection`, async (t) => {
  const x = await fixture(t);
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
  });
  process.env.SPINE_SHADOW_MAX_BYTES = full ? "64000" : "4096";
  if (full) archive(x.engine, x.agent, "ingress:live", "x".repeat(55000));
  prompt(x);
  const c = x.controller(), outer = outerCall(x);
  c.observe(outer.event, x.session);
  const [id] = c.grant.spans.keys();
  await assert.rejects(x.context({ action: "fold", changes: [change(id)] }, outer.exec),
    full ? /shadow backup is full/ : /unavailable session archive/);
  outer.finish();
  assert.equal(c.turnFoldRejections, 1);
  assert.equal(c.foldPausedForTurn, true);
  assert.equal(c.foldCooldownUntilStep, c.steps + 12);
  assert.equal(c.grant, null);
  for (let i = 0; i < 3; i++) {
    assert.equal(x.notice(urgent).messages.length, 0);
    c.observe({ type: "assistant/message", data: {} }, x.session);
  }
  nextTurn(x);
  assert.equal(x.notice(urgent).messages.length, 0);
  if (full) {
    c.onLocalPrune({ chunkEnd: 1, removedTokens: 100, summaryTokens: 10 }, x.session);
    assert.equal(c.foldCooldownUntilStep, 0);
    assert.equal(c.consecutiveFoldRejections, 1);
  } else {
    c.onNativeCompacted();
    assertReset(c);
  }
  prompt(x);
});

test("cross-turn rejection cooldown expires at the exact step and caps at 32", async (t) => {
  const x = await fixture(t);
  for (const [index, delay] of [0, 0, 16, 24, 32, 32].entries()) {
    prompt(x);
    const c = x.controller(), outer = outerCall(x);
    c.observe(outer.event, x.session);
    await assert.rejects(x.context({ action: "replace", changes: [] }, outer.exec), /Expected 1–8 changes/);
    outer.finish();
    assert.equal(c.consecutiveFoldRejections, index + 1);
    assert.equal(c.foldCooldownUntilStep, delay ? c.steps + delay : 0);
    nextTurn(x);
    for (let i = 0; i < delay; i++) {
      assert.equal(x.notice(urgent).messages.length, 0);
      c.observe({ type: "assistant/message", data: {} }, x.session);
    }
  }
  prompt(x);
});

for (const limit of [8, 4]) test(`only the ${limit} displayed ranges are authorized out of eleven`, async (t) => {
  const x = await fixture(t, 11);
  if (limit === 4) {
    const estimate = x.meter.estimateMessage.bind(x.meter);
    t.mock.method(x.meter, "estimateMessage", (message) => {
      const text = message.content?.[0]?.text;
      if (text?.startsWith("<live_compact_notice>")) return text.match(/r\d+ \(\d+ tokens/g).length * 200;
      return estimate(message);
    });
  }
  const text = prompt(x);
  const shown = [...text.matchAll(/(r\d+) \(\d+ tokens/g)].map((m) => m[1]);
  assert.equal(shown.length, limit);
  const { grant } = x.controller();
  assert.deepEqual([...grant.spans.keys()], shown);
  assert.deepEqual([...grant.allowed], shown);
  assert.deepEqual(grant.decision.authorizedIds, shown);
  assert.deepEqual(grant.decision.authorizedWorkIds, shown);
  assert.deepEqual(grant.decision.authorizedSummaryIds, []);
  const { matches } = await x.context({ action: "find", queries: ["evidence record"] });
  assert.equal(matches.length, 11);
  const outer = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [change(matches[limit].id)] }, outer.exec),
    /Protected or stale range/);
  outer.finish();
});

for (const kind of ["tool-jobs", "subagent-settled", "time-context", "progress-rules", "user"]) {
  test(`a pending fold distinguishes ${kind} from other user-channel events`, async (t) => {
    const x = await fixture(t);
    prompt(x);
    const c = x.controller(), [id] = c.grant.spans.keys();
    const source = kind === "progress-rules" ? { kind, form: "notice", summary: "过程纪律：要求正文通报" } : { kind };
    x.append("user/message", createUserMessage({
      source, content: [{ type: "text", text: "status" }],
    }), { surfaceOp: "append" });
    const outer = outerCall(x);
    const result = x.context({ action: "fold", changes: [change(id)] }, outer.exec);
    if (kind === "user") await assert.rejects(result, new Error("No current fold notice"));
    else assert.equal((await result).folded.length, 1);
    outer.finish();
  });
}

test("busy counts once, logging cannot mask it, and aborting a commit does not consume a retry", async (t) => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller(), outer = outerCall(x);
  const args = { action: "fold", changes: [change([...c.grant.spans.keys()][0])] };
  const log = t.mock.method(x.engine, "recordDecision", () => { throw Error("log unavailable"); });
  c.busy = true;
  await assert.rejects(x.context(args, outer.exec), new Error("Session busy"));
  assert.equal(c.busy, true);
  c.busy = false;
  const abort = new AbortController();
  t.mock.method(x.engine, "shadowProtection", () => {
    abort.abort(new Error("cancelled"));
    throw abort.signal.reason;
  });
  await assert.rejects(x.context(args, { ...outer.exec, signal: abort.signal }), (e) => e === abort.signal.reason);
  assert.equal(c.busy, false);
  assert.equal(c.turnFoldRejections, 1);
  assert.equal(c.consecutiveFoldRejections, 1);
  assert.equal(log.mock.callCount(), 1);
  outer.finish();
});
