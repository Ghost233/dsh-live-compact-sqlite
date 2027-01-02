import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { archive } from "../penro-vault.js";
import { bindStats, restoreStats } from "../penro-history.js";
import { changeControls, controlStatus } from "../penro-controls.js";
import { outerCall, persist, setup } from "./helpers/hybrid.mjs";

const urgent = { contextWindow: 3000 };
const paused = new Error("Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)");
const change = (start_id) => ({ start_id, text: "Completed " + start_id });

async function fixture(t, ranges = 1, restored, localCut = false) {
  const x = await setup(t, { localCut }, restored);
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

test("mixed fold arguments stop suggesting retries when paused", async t => {
  const x = await fixture(t);
  for (const extra of [{ queries: ["record"] }, { offset: 0 }]) {
    prompt(x);
    const call = outerCall(x);
    const changes = [change([...x.controller().grant.allowed][0])];
    await assert.rejects(x.context({ action: "fold", changes, ...extra }, call.exec),
      extra.queries ? /Remove queries and retry/ : /Remove read arguments\. .*0 retries left/);
    call.finish();
  }
  assert.equal(x.controller().foldPausedForTurn, true);
});

test("invalid fold token counts do not suggest a summary budget", async t => {
  const x = await fixture(t);
  prompt(x);
  const call = outerCall(x);
  const changes = [change([...x.controller().grant.allowed][0])];
  const estimate = x.meter.estimateMessage.bind(x.meter);
  t.mock.method(x.meter, "estimateMessage", m => m.source?.kind === "spine-fold" ? NaN : estimate(m));
  await assert.rejects(x.context({ action: "fold", changes }, call.exec), /Invalid fold token counts for \w+ \(1 retry left/);
  call.finish();
  assert.ok(!x.session.snapshotEvents().some(event => event.type === "compaction/prune"));
});

test("#300 count errors preserve the uncapped count and remaining retries", async t => {
  const x = await fixture(t);
  for (const count of [12, 0]) {
    prompt(x);
    const call = outerCall(x);
    await assert.rejects(x.context({ action: "fold", changes: Array(count).fill(change("r000001")) }, call.exec),
      count ? /Expected 1–8 changes \(got 12; submit at most 8 listed entries.*1 retry left on next step/
        : /Expected 1–8 changes \(got 0; pass 1–8 non-overlapping listed entries.*0 retries left; stage fold is now paused/);
    call.finish();
  }
  assert.equal(x.controller().foldPausedForTurn, true);
});

test("#300 crossing a user boundary lists legal splits and overlap identifies the reused group", async t => {
  const x = await fixture(t, 3);
  prompt(x);
  const [a, b, c] = [...x.controller().grant.allowed];
  const call = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [change(a), { ...change(b), end_id: c }] }, call.exec),
    new RegExp(`crosses unlisted user group .*; submit separate changes: ${b}, ${c} .*1 retry left`));
  call.finish();
  prompt(x);
  const retry = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [change(b), change(b)] }, retry.exec),
    new RegExp(`Protected or stale range: ${b} overlaps another change at ${b}; submit non-overlapping listed ranges .*0 retries left`));
  retry.finish();
});

test("#300 expired grant points to a new notice without advertising a retry", async t => {
  const x = await fixture(t);
  prompt(x);
  x.controller().invalidateGrant();
  const call = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [] }, call.exec),
    /No current fold notice \(grant expired, already used, or paused for this turn; wait for a new <live_compact_notice> and continue the task normally\)$/);
  call.finish();
});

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

for (const [pause, resume] of [["freeze", "unfreeze"], ["disable", "enable"]]) {
  test(`a turn starting during ${pause} clears only the turn's rejection limit`, async t => {
    const x = await fixture(t);
    t.after(x.ctx.sessions.enter(x.session));
    x.ctx.sessions.announce(x.session);
    const reject = async () => {
      prompt(x);
      const call = outerCall(x);
      await assert.rejects(x.context({ action: "fold", changes: [] }, call.exec), /Expected 1–8 changes/);
      call.finish();
    };
    await reject();
    await reject();
    const c = x.controller();
    const toggle = action => changeControls(c.state, x.agent, action);
    toggle(pause);
    toggle(resume);
    assert.equal(x.notice(urgent).messages.length, 0);
    assert.deepEqual([c.foldPausedForTurn, c.turnFoldRejections], [true, 2]);

    const crossTurn = () => {
      toggle(pause);
      x.end();
      x.begin("next request");
      assert.equal(x.notice(urgent).messages.length, 0);
      toggle(resume);
      assert.deepEqual([c.foldPausedForTurn, c.turnFoldRejections], [false, 0]);
    };
    crossTurn();
    assert.equal(c.consecutiveFoldRejections, 2);
    await reject();
    const deadline = c.foldCooldownUntilStep;
    assert.equal(deadline, c.deadlineStep + 16);
    crossTurn();
    assert.equal(c.foldCooldownUntilStep, deadline);
    assert.equal(x.notice(urgent).messages.length, 0);
  });
}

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
    new RegExp("Protected or stale range: .*use listed entries: " + shown.join(", ") + " .*1 retry left"));
  outer.finish();
});

test("#249 a CUA activity notice keeps a paused fold paused until the next user request", async t => {
  const x = await fixture(t);
  for (let i = 0; i < 2; i++) {
    prompt(x);
    const outer = outerCall(x);
    await assert.rejects(x.context({ action: "fold", changes: [] }, outer.exec), /Expected 1–8/);
    outer.finish();
  }
  const c = x.controller();
  assert.equal(c.foldPausedForTurn, true);
  const user = c.requestUser;
  const content = [{ type: "text", text: "A user or an automated program interacted with a window" }];
  const source = { kind: "cua-activity", form: "notice", summary: "Computer use activity update" };
  const append = (source, parts = content) => x.append("user/message",
    createUserMessage({ source, content: parts }), { surfaceOp: "append" });
  for (let i = 0; i < 2; i++) {
    append(source);
    assert.equal(x.notice(urgent).messages.length, 0);
    assert.equal(c.requestUser, user);
    assert.equal(c.turnFoldRejections, 2);
    assert.equal(c.foldPausedForTurn, true);
  }
  // Identical text from a person must still open a new turn.
  append({ kind: "user" });
  prompt(x);
  assert.notEqual(c.requestUser, user);
  assert.equal(c.turnFoldRejections, 0);
  assert.equal(c.foldPausedForTurn, false);
});

test("#249 partial or extended CUA metadata does not preserve a fold grant", async t => {
  const source = { kind: "cua-activity", form: "notice", summary: "Computer use activity update" };
  const text = { type: "text", text: "status" };
  for (const [candidate, content = [text]] of [
    [{ kind: "cua-activity" }], [{ ...source, form: "snapshot" }],
    [{ ...source, summary: "unexpected" }], [{ ...source, extra: true }],
    [source, [text, text]], [source, [{ ...text, extra: true }]],
  ]) {
    const x = await fixture(t);
    prompt(x);
    const [id] = x.controller().grant.spans.keys();
    x.append("user/message", createUserMessage({ source: candidate, content }), { surfaceOp: "append" });
    const outer = outerCall(x);
    await assert.rejects(x.context({ action: "fold", changes: [change(id)] }, outer.exec), /No current fold notice/);
    outer.finish();
  }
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

test("ignored urgent notices stop within the turn without consuming the rejection cooldown", async t => {
  const x = await fixture(t);
  const first = prompt(x);
  assert.equal(prompt(x), first, "the same request cannot count as an ignored notice");
  const c = x.controller();
  for (let step = 1; step <= 12; step++) {
    x.round("ordinary-" + step, "continuing work");
    if (step === 1) prompt(x);
    else {
      assert.equal(x.notice(urgent).messages.length, 0);
      assert.equal(c.grant, null);
    }
  }
  assertReset(c);
  nextTurn(x);
  prompt(x);
});

test("separate tiny completed turns cannot mask profitable emergency work", async t => {
  const x = await setup(t, { localCut: false });
  for (let i = 0; i < 15; i++) {
    x.begin("small " + i);
    x.round("tiny-" + i, "ok");
    x.end();
  }
  x.begin("continue");
  const older = x.round("older", "evidence\n".repeat(800));
  const newest = x.round("newest", "recent");
  const measure = x.meter.measure.bind(x.meter);
  t.mock.method(x.meter, "measure", session => {
    const { nodes } = measure(session);
    return { totalTokens: 8500, nodes: nodes.map(n => ({ ...n, tokens: n.seq === older.seq ? 5000 : 100 })) };
  });
  const notice = x.notice({ contextWindow: 12000 }).messages.at(-1)?.content[0].text;
  assert.match(notice, /Low headroom/);
  const grant = x.controller().grant;
  assert.equal(grant.spans.size, 1);
  assert.equal([...grant.spans.values()][0].split(",").at(-1), String(older.seq));
  assert.equal(grant.decision.protectedTailStartId, "r" + String(newest.seq - 2).padStart(6, "0"));
  assert.equal(grant.decision.emergencyTailRelaxed, true);
});

// The hybrid fixture uses a detached session. Forward the same events as
// index.js, including the gap between assistant/message and tool completion.
function startStep(x, name = "shell") {
  const outer = outerCall(x, { name });
  const emit = event => x.ctx.emit("session/event", x.session, event);
  emit(outer.event);
  return {
    exec: outer.exec,
    finish(withEnd = true) {
      outer.finish();
      const events = x.session.snapshotEvents();
      emit(events.at(-2));
      if (withEnd) emit(events.at(-1));
    },
  };
}

function alwaysDue(t, x) {
  const c = x.controller();
  const decide = c.policy.decide.bind(c.policy);
  return t.mock.method(c.policy, "decide", (groups, pressure, opts) => {
    // The fixture isolates pacing. The visible range itself must cover
    // the routine minimum even after the first checkpoint is committed.
    const first = groups.find(g => g.complete && g.kind === "work" && g.foldable !== false);
    if (first) first.tokens = 16000;
    const d = decide(groups, pressure, opts);
    // Exercise the host gate even if a policy returns a fresh economic offer.
    return { ...d, shouldNotify: true, urgent: false, mode: "done", removableTokens: first?.tokens ?? 0 };
  });
}

test("ordinary ignores back off 8/16/32/32 steps, even across repeated request hooks", async t => {
  const x = await fixture(t);
  await x.context({ action: "find", queries: ["record"] });
  const c = x.controller();
  const decide = alwaysDue(t, x);
  const delivered = t.mock.method(c.policy, "onNoticeDelivered");
  const steps = [];
  for (let i = 0; i <= 92; i++) {
    const request = x.notice();
    assert.deepEqual(x.notice().messages[0]?.content, request.messages[0]?.content);
    if (request.messages.length) steps.push(i);
    assert.equal(c.steps, i);
    assert.equal(c.noticeDelivered, !!request.messages.length);
    const outer = startStep(x);
    if (i === 0) {
      assert.equal(x.notice().messages.length, 0, "a partial tool exchange is not a completed step");
      assert.equal(c.ignoreStreak, 0);
    }
    outer.finish();
    assert.equal(c.ignoreStreak, steps.length);
  }
  assert.deepEqual(steps, [0, 9, 26, 59, 92]);
  assert.equal(decide.mock.callCount(), 93);
  assert.equal(delivered.mock.callCount(), steps.length);
  assert.equal(c.noticeCooldown, c.steps + 32);
  assertReset(c);
  nextTurn(x);
  assert.equal(c.ignoreStreak, 0);
  assert.equal(x.notice().messages.length, 1);
  startStep(x).finish();
  assert.equal(c.ignoreStreak, 1);
  c.onNativeCompacted();
  assert.deepEqual([c.ignoreStreak, c.noticeCooldown, c.urgentCooldown], [0, 0, 0]);
});

test("urgent ignores leave four full quiet requests, even without step/end", async t => {
  const x = await fixture(t);
  const steps = [];
  for (let i = 0; i < 16; i++) {
    const request = x.notice(urgent);
    const c = x.controller();
    if (request.messages.length) steps.push(i);
    assert.equal(c.ignoreStreak, Math.ceil(i / 5));
    assert.deepEqual(x.notice(urgent).messages[0]?.content, request.messages[0]?.content);
    startStep(x).finish(i % 2 === 1);
  }
  assert.deepEqual(steps, [0, 5, 10, 15]);
});

for (const action of ["find", "fold"]) test(action + " earns only one scoped follow-up and a second search cannot escape pacing", async t => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller(), spans = c.grant.spans;
  const first = startStep(x, "live_compact_context");
  if (action === "find") await x.context({ action, queries: ["record"] }, first.exec);
  else await assert.rejects(x.context({ action, changes: [] }, first.exec), /Expected 1–8/);
  first.finish();
  if (action === "find") {
    assert.equal(x.notice(urgent).messages.length, 0);
    assert.equal(x.notice(urgent).messages.length, 0);
    assert.equal(c.ignoreStreak, 1);
  } else {
    const repeated = prompt(x);
    assert.equal(prompt(x), repeated);
    assert.equal(c.ignoreStreak, 0);
  }
  assert.equal(c.grant.retry, true);
  assert.deepEqual(c.grant.spans, spans);
  const second = startStep(x, "live_compact_context");
  await x.context({ action: "find", queries: ["record"] }, second.exec);
  second.finish();
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(c.ignoreStreak, 1);
  assert.equal(c.urgentCooldown, action === "find" ? 5 : 6);
  assert.equal(c.noticeCooldown, action === "find" ? 9 : 10);
  assert.equal(c.grant, null);
  assert.equal(c.noticeDelivered, false);
});

test("a committed fold bars ordinary offers for exactly eight steps, including across a turn", async t => {
  const x = await fixture(t, 2);
  prompt(x);
  const c = x.controller();
  const [id] = c.grant.allowed;
  const call = startStep(x, "live_compact_context");
  const callPrice = x.meter.measure(x.session).nodes.at(-1).tokens;
  const result = await x.context({ action: "fold", changes: [change(id)] }, call.exec);
  call.finish();
  assert.equal(c.ignoreStreak, 0);
  assert.equal(c.exchangeTokens, callPrice + c.estimate(JSON.stringify(result)));
  assert.equal(c.postFoldUntil, c.steps + 8);
  const decide = alwaysDue(t, x);
  for (let i = 0; i < 8; i++) {
    if (i === 3) nextTurn(x);
    assert.equal(x.notice().messages.length, 0);
    assert.equal(c.grant, null);
    assert.equal(decide.mock.calls.at(-1).arguments[2].minimumRelief, c.exchangeTokens + 256);
    startStep(x).finish();
  }
  assert.equal(x.notice().messages.length, 1);
  assert.equal(c.grant.bypass, false);
  assert.equal(decide.mock.calls.at(-1).arguments[2].minimumRelief, 0);
  c.onNativeCompacted();
  assert.deepEqual([c.postFoldUntil, c.exchangeTokens, c.ignoreStreak], [0, 0, 0]);
});

test("post-fold urgency prices only visible blocks and suppressed offers do not spend headroom", async t => {
  const x = await fixture(t, 2);
  await x.context({ action: "find", queries: ["record"] });
  const c = x.controller();
  const estimate = x.meter.estimateMessage.bind(x.meter);
  t.mock.method(x.meter, "estimateMessage", message => {
    const text = message.content?.[0]?.text;
    if (text?.startsWith("<live_compact_notice>")) return text.match(/r\d+ \(\d+ tokens/g).length * 500;
    return estimate(message);
  });
  const { nodes } = x.meter.measure(x.session);
  const first = nodes.filter(n => ["assistant/message", "tool/result"].includes(x.session.eventAt(n.seq).type)).slice(0, 2);
  const tokens = first.reduce((sum, n) => sum + n.tokens, 0);
  t.mock.method(c.policy.est, "expectedSummaryOut", n => Math.floor(n / 2));
  const relief = tokens - Math.floor(tokens / 2);
  c.postFoldUntil = c.steps + 8;
  c.exchangeTokens = relief - 255;
  const initial = {
    rentDone: 101, rentActive: 102, rentSummary: 103, rentMixed: 104,
    lastUrgentHeadroom: undefined, lastCliffHeadroom: 50000,
    emergencyTailStartId: "old", activeSplitUnlocked: true, foldAuthorized: true, foldOnlyLatch: true,
  };
  Object.assign(c.policy, initial);
  const decide = t.mock.method(c.policy, "decide");
  const delivered = t.mock.method(c.policy, "onNoticeDelivered");
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(decide.mock.calls[0].result.urgent, true, "the untrimmed offer qualified");
  for (const [key, value] of Object.entries(initial)) {
    assert.equal(c.policy[key], value, key);
  }
  assert.equal(delivered.mock.callCount(), 0);
  assert.equal(c.grant, null);
  startStep(x).finish();
  c.exchangeTokens--;
  const notice = prompt(x);
  assert.equal(prompt(x), notice);
  assert.equal(delivered.mock.callCount(), 1);
  assert.equal(c.policy.lastUrgentHeadroom, c.grant.decision.urgentHeadroom);
  assert.equal(c.grant.allowed.size, 1);
  assert.equal(c.grant.bypass, true);
});

for (const start of [0, 6, 7]) test(`bypass from step ${start} and its retry must save 256 after the actual exchange`, async t => {
  const x = await fixture(t);
  await x.context({ action: "find", queries: ["record"] });
  const c = x.controller();
  c.postFoldUntil = 8;
  c.steps = start;
  c.exchangeTokens = 150;
  prompt(x);
  const [id] = c.grant.allowed;
  const estimate = x.meter.estimateMessage.bind(x.meter);
  const removed = c.grant.spans.get(id).split(",").reduce((sum, seq) =>
    sum + estimate(x.session.deriveEventMessage(x.session.eventAt(Number(seq)))), 0);
  let checkpoint;
  t.mock.method(x.meter, "estimateMessage", message => {
    if (message.source?.kind === "spine-fold" && checkpoint) return checkpoint;
    if (message.content?.[0]?.text?.startsWith('{"folded":')) return 80;
    return estimate(message);
  });
  for (const net of [255, 256]) {
    assert.equal(c.grant.bypass, true);
    assert.equal(c.grant.retry, net === 256);
    assert.equal(c.grant.minimumRelief, 406);
    assert.equal(c.steps, start + (net === 256 ? 1 : 0));
    const call = startStep(x, "live_compact_context");
    const cost = x.meter.measure(x.session).nodes.at(-1).tokens + 80;
    checkpoint = removed - cost - net;
    const before = x.session.seq;
    const fold = x.context({ action: "fold", changes: [change(id)] }, call.exec);
    if (net === 255) {
      await assert.rejects(fold, /Insufficient net saving after fold exchange/);
      assert.equal(x.session.seq, before);
      assert.equal(c.postFoldUntil, 8);
      assert.equal(c.exchangeTokens, 150);
      call.finish();
      checkpoint = undefined;
      prompt(x);
    } else {
      assert.equal((await fold).folded.length, 1);
      call.finish();
      assert.equal(c.state.foldSavedTokens - cost, 256);
      assert.equal(c.exchangeTokens, cost);
      assert.equal(c.postFoldUntil, c.steps + 8);
      assertReset(c);
    }
  }
});

for (const everyStep of [true, false]) test(`16 steps of ${everyStep ? "find" : "find/work"} respect both cooldowns`, async t => {
  const x = await fixture(t);
  const delivered = [];
  for (let step = 0; step < 16; step++) {
    const offered = x.notice(urgent).messages.length;
    if (offered) delivered.push(step);
    const search = offered || everyStep;
    const call = startStep(x, search ? "live_compact_context" : "shell");
    if (search) await x.context({ action: "find", queries: ["record"] }, call.exec);
    call.finish(step % 2 === 0);
  }
  assert.deepEqual(delivered, [0, 5, 10, 15]);
  const c = x.controller();
  assert.deepEqual([c.ignoreStreak, c.noticeCooldown, c.urgentCooldown], [4, 48, 20]);
});

test("an urgent search preserves exactly one silent opportunity to fold the original scope", async t => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller(), [id] = c.grant.allowed;
  const search = startStep(x, "live_compact_context");
  await x.context({ action: "find", queries: ["record"] }, search.exec);
  search.finish();
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(c.grant.retry, true);
  const call = startStep(x, "live_compact_context");
  const result = await x.context({ action: "fold", changes: [change(id)] }, call.exec);
  assert.equal(result.folded.length, 1);
  call.finish();
  assert.equal(c.grant, null);
});

test("a settled open todo expires the grant even without step/end or a result callback", async t => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller(), [id] = c.grant.allowed;
  const result = x.round("todo", "count: 1", "todo_write", {
    todos: [{ content: "unfinished", status: "in_progress" }],
  });
  c.observe(x.session.eventAt(result.seq - 2), x.session);
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(c.ignoreStreak, 1);
  assert.equal(c.grant, null);
  const next = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [change(id)] }, next.exec), /No current fold notice/);
  next.finish();
});

test("trailing tool-jobs cannot hide 12 settled steps without step/end", async t => {
  const x = await fixture(t);
  const delivered = [];
  for (let i = 0; i < 12; i++) {
    if (x.notice(urgent).messages.length) delivered.push(i);
    const result = x.round("work" + i, "completed");
    x.controller().observe(x.session.eventAt(result.seq - 2), x.session);
    x.append("user/message", createUserMessage({
      source: { kind: "tool-jobs" }, content: [{ type: "text", text: "job settled" }],
    }), { surfaceOp: "append" });
  }
  assert.deepEqual(delivered, [0, 5, 10]);
  assert.equal(x.controller().ignoreStreak, 3);
});

test("40 metadata appends neither replace a detached grant nor replenish its one repeat", async t => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller();
  for (let pass = 0; pass < 2; pass++) {
    const grant = c.grant;
    for (let i = 0; i < 40; i++) {
      x.append("request/context", { ...x.agent.options, ...urgent });
      assert.equal(x.notice(urgent).messages.length, 0);
      assert.equal(c.grant, grant);
    }
    x.round("ordinary-" + pass, "continuing");
    assert.equal(x.notice(urgent).messages.length, 1 - pass);
  }
  assert.deepEqual([c.steps, c.ignoreStreak, c.l3SinceAttach.notices], [0, 1, 2]);
});

for (const switched of [false, true]) for (const blocked of ["suppressed", "filtered"]) {
  test(`${blocked} detached repeat settles before ordinary work (${switched ? "new provider" : "same provider"})`, async t => {
    const x = await fixture(t);
    prompt(x);
    const c = x.controller();
    x.round("first", "work");
    const decide = c.policy.decide.bind(c.policy);
    const mock = t.mock.method(c.policy, "decide", (...args) => {
      const d = decide(...args);
      return blocked === "suppressed" ? { ...d, shouldNotify: false } : { ...d, authorizedIds: [] };
    });
    assert.equal(x.notice(urgent).messages.length, 0);
    mock.mock.restore();
    assert.equal(c.grant, null);
    assert.deepEqual([c.ignoreStreak, c.urgentCooldown, c.noticeCooldown], [1, 5, 9]);
    alwaysDue(t, x);
    const route = switched ? { ...urgent, provider: "alternate" } : urgent;
    for (let i = 2; i <= 9; i++) {
      x.round("ordinary-" + i, "work");
      assert.equal(x.notice(route).messages.length, Number(i === 9), "exchange " + i);
      assert.equal(c.ignoreStreak, 1);
    }
  });
}

test("a genuine detached user turn recovers without an observed turn/start", async t => {
  const x = await fixture(t);
  for (let i = 0; i < 3; i++) {
    prompt(x);
    x.round("first-" + i, "work");
    prompt(x);
    x.round("second-" + i, "work");
    assert.equal(x.notice(urgent).messages.length, 0);
    assert.equal(x.controller().steps, 0);
    x.end();
    x.begin("another task " + i);
  }
  prompt(x);
  assert.equal(x.controller().ignoreStreak, 0);
});

test("a new session object with the same ID, sequence and generation cannot reuse the request cache", async t => {
  // A V4 restore can add a bookkeeping event. Reopen both instances by
  // the same path so their sequence numbers intentionally collide.
  const { header } = (await setup(t)).session;
  const reopen = () => fixture(t, 1, { header, events: [], inheritedEventCount: 0 });
  const x = await reopen();
  prompt(x);
  const c = x.controller(), prior = c.grant;
  const y = await reopen();
  assert.notEqual(y.session, x.session);
  assert.deepEqual([y.session.id, y.session.seq, y.session.surface.contentGeneration],
    [x.session.id, x.session.seq, x.session.surface.contentGeneration]);
  const reopened = { ...x.agent, session: y.session };
  x.engine.stateFor(reopened);
  prompt(x);
  assert.notEqual(c.grant, prior);
  assert.equal(c.grant.session.deref(), y.session);
  assert.deepEqual(c.l3SinceAttach, { requests: 1, evaluations: 1, notices: 1, submissions: 0, commits: 0 });
});

test("old agent events cannot settle a replacement session's invitation", async t => {
  const { header } = (await setup(t)).session;
  const reopen = () => fixture(t, 1, { header, events: [], inheritedEventCount: 0 });
  const x = await reopen(), y = await reopen();
  assert.deepEqual([y.session.id, y.session.seq, y.session.surface.contentGeneration],
    [x.session.id, x.session.seq, x.session.surface.contentGeneration]);
  x.ctx.emit("agent/created", { agent: x.agent });
  prompt(x);
  const c = x.controller();
  const replacement = { ...x.agent, session: y.session };
  x.ctx.emit("agent/created", { agent: replacement });
  prompt(x);
  const grant = c.grant;
  assert.equal(grant.session.deref(), y.session);
  const start = x.session.seq;
  x.round("retired", "old result");
  for (const event of x.session.snapshotEvents().slice(start)) x.ctx.emit("session/event", x.session, event);
  assert.equal(c.grant, grant);
  assert.equal(c.noticeDelivered, true);
  assert.deepEqual([c.steps, c.ignoreStreak, c.urgentCooldown, c.noticeCooldown], [0, 0, 0, 0]);
  const work = outerCall(y, { name: "shell" });
  c.observe(work.event, y.session);
  work.finish();
  c.observe(y.session.snapshotEvents().at(-1), y.session);
  assert.deepEqual([c.steps, c.ignoreStreak, c.urgentCooldown, c.noticeCooldown], [1, 1, 5, 9]);
});

for (const failed of [false, true]) test(`old fold flush ${failed ? "failure" : "success"} cannot mutate a replacement session`, async t => {
  const { header } = (await setup(t)).session;
  const reopen = () => fixture(t, 1, { header, events: [], inheritedEventCount: 0 });
  const x = await reopen(), y = await reopen();
  assert.deepEqual([y.session.id, y.session.seq, y.session.surface.contentGeneration],
    [x.session.id, x.session.seq, x.session.surface.contentGeneration]);
  prompt(x);
  const c = x.controller(), [id] = c.grant.allowed;
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  x.ctx.sessions.flush = session => {
    started.resolve(session);
    return pending.promise;
  };
  const fold = outerCall(x);
  const submit = x.context({ action: "fold", changes: [change(id)] }, fold.exec);
  assert.equal(await started.promise, x.session);
  const replacement = { ...x.agent, session: y.session };
  x.engine.stateFor(replacement);
  prompt(x);
  const grant = c.grant;
  assert.equal(grant.session.deref(), y.session);
  const busy = c.busy;
  c.busy = true;
  if (failed) {
    pending.reject(Error("old flush failed"));
    await assert.rejects(submit, /old flush failed/);
  } else {
    pending.resolve();
    assert.equal((await submit).folded.length, 1);
  }
  assert.deepEqual(c.l3SinceAttach, { requests: 1, evaluations: 1, notices: 1, submissions: 0, commits: 0 });
  assert.equal(c.state.stageFoldCount ?? 0, 0);
  assertReset(c);
  assert.equal(c.grant, grant);
  assert.equal(c.busy, true, "old finally cannot release another session's lock");
  assert.equal(!!busy, false, "a pending flush does not pin a new session");
});

async function sameIdAgents(t, localCut = false) {
  const { header } = (await setup(t)).session;
  const reopen = () => fixture(t, 1, { header, events: [], inheritedEventCount: 0 }, localCut);
  const x = await reopen(), y = await reopen();
  x.ctx.emit("agent/created", { agent: x.agent });
  prompt(x);
  const c = x.controller(), agent = { ...x.agent, session: y.session };
  return { x, y, c, agent, bind: () => x.ctx.emit("agent/created", { agent }) };
}

for (const path of ["queued turn/end", "agent/status", "agent/pre-step", "agent/turn-stopping"]) {
  test(`retired ${path} cannot reclaim a replacement's binding or fold grant`, async t => {
    const { x, y, c, agent } = await sameIdAgents(t, true);
    const store = x.ctx.sessions;
    const detach = store.enter(x.session);
    store.announce(x.session);
    x.end();
    assert.equal(c.state.turnEndScheduled, true);
    // Isolate the delayed listeners from the queued turn/end case.
    if (path !== "queued turn/end") {
      await new Promise(resolve => setImmediate(resolve));
      await c.state.maintenanceJob;
    }
    detach();
    t.after(store.enter(y.session));
    store.announce(y.session);
    await x.ctx.serial("agent/created", { agent });
    prompt(x);
    const grant = c.grant, prefix = c.state.statsPrefix;
    assert.equal(grant.session.deref(), y.session);
    const lookup = t.mock.method(x.engine, "stateFor");
    const event = { agent: x.agent, signal: x.signal, turn: 2, step: 1, status: "idle" };
    if (path === "queued turn/end") await new Promise(resolve => setImmediate(resolve));
    else if (path === "agent/pre-step") {
      const next = t.mock.fn(() => ({ kind: "enter" }));
      await x.ctx.waterfall(path, event, next);
      assert.equal(next.mock.callCount(), 1);
    } else await x.ctx.serial(path, event);
    assert.equal(lookup.mock.calls.filter(call => call.arguments[0] === x.agent).length, 0);
    assert.equal(c.pairing.liveAgent(c.state), agent);
    assert.equal(c.state.statsPrefix, prefix);
    assert.equal(prefix.session.deref(), y.session);
    assert.equal(c.grant, grant);
    const fold = outerCall(y);
    const result = await x.context({ action: "fold", changes: [change([...grant.allowed][0])] }, { ...fold.exec, agent });
    fold.finish();
    assert.equal(result.folded.length, 1);
    assert.equal(y.session.snapshotEvents().filter(e => e.type === "compaction/prune").length, 1);
  });
}

async function overlapMaintenance(t) {
  const { x, y, c, agent } = await sameIdAgents(t, true);
  const store = x.ctx.sessions, starts = [];
  const retired = Promise.withResolvers(), current = Promise.withResolvers();
  t.mock.method(x.engine, "finishTurn", async (owner, events) => {
    starts.push([owner, events.at(-1).seq]);
    return owner === x.agent ? retired.promise : current.promise;
  });
  const detach = store.enter(x.session);
  store.announce(x.session);
  x.end();
  await new Promise(resolve => setImmediate(resolve));
  const oldJob = c.state.maintenanceJob;
  assert.ok(oldJob);
  assert.equal(c.state.opPin, x.agent);
  assert.equal(starts[0][0], x.agent);
  detach();
  t.after(store.enter(y.session));
  store.announce(y.session);
  await x.ctx.serial("agent/created", { agent });
  return { x, y, c, agent, starts, retired, current, oldJob };
}

test("in-flight retired maintenance cannot block pre-step or reject a replacement fold", async t => {
  const { x, y, c, agent, retired, oldJob } = await overlapMaintenance(t);
  const next = t.mock.fn(() => ({ kind: "enter" }));
  const step = x.ctx.waterfall("agent/pre-step", { agent, signal: y.signal, turn: 2, step: 1 }, next);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(next.mock.callCount(), 1, "pre-step must enter while A is still held");
    await step;
    assert.equal(c.state.opPin, null);
    assert.equal(c.state.maintenanceJob, null);
    assert.equal(c.state.warming, false);
    prompt(x);
    const fold = outerCall(y);
    const result = await x.context({ action: "fold", changes: [change([...c.grant.allowed][0])] },
      { ...fold.exec, agent });
    fold.finish();
    assert.equal(result.folded.length, 1);
    assert.equal(c.l3SinceAttach.commits, 1);
    assertReset(c);
  } finally {
    retired.resolve();
    await Promise.all([oldJob, step]);
  }
});

test("in-flight retired maintenance cannot release the replacement job or consume its next turn/end", async t => {
  const { x, y, c, agent, starts, retired, current, oldJob } = await overlapMaintenance(t);
  try {
    y.end();
    const first = y.session.seq - 1;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts.length, 2);
    assert.equal(starts[1][0], agent);
    assert.equal(c.state.lastMaintenanceTurnEndSeq, first);
    const job = c.state.maintenanceJob;
    assert.ok(job && job !== oldJob);
    y.begin("next boundary");
    y.end();
    const second = y.session.seq - 1;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.state.turnEndPending, true);
    const schedule = t.mock.method(x.engine, "scheduleTurnEndMaintenance");
    retired.resolve();
    await oldJob;
    assert.equal(schedule.mock.callCount(), 0);
    assert.equal(c.state.turnEndPending, true);
    assert.equal(c.state.opPin, agent);
    assert.equal(c.state.opPinCount, 1);
    assert.equal(c.state.maintenanceJob, job);
    assert.equal(c.state.warming, true);
    current.resolve();
    await job;
    await new Promise(resolve => setImmediate(resolve));
    await c.state.maintenanceJob;
    assert.deepEqual(starts.slice(1).map(([owner, seq]) => [owner === agent, seq]), [[true, first], [true, second]]);
    assert.equal(c.state.lastMaintenanceTurnEndSeq, second);
    assert.equal(c.state.turnEndPending, false);
    assert.equal(c.state.opPin, null);
    assert.equal(c.state.warming, false);
  } finally {
    retired.resolve();
    current.resolve();
    await oldJob;
  }
});

test("a retired retry's step reservation cannot prevent the replacement from entering runMaintenance", async t => {
  const { x, y, c, agent } = await sameIdAgents(t, true);
  const store = x.ctx.sessions, detach = store.enter(x.session);
  store.announce(x.session);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(x.agent, "runMaintenance", async job => {
    started.resolve();
    await release.promise;
    return job(x.signal);
  });
  const runs = t.mock.method(agent, "runMaintenance");
  x.end();
  await started.promise;
  const retired = c.state, job = retired.maintenanceJob;
  try {
    assert.ok(job && retired.maintenanceAbort);
    detach();
    t.after(store.enter(y.session));
    store.announce(y.session);
    await x.ctx.serial("agent/created", { agent });
    y.end();
    const boundary = y.session.seq - 1;
    await new Promise(resolve => setImmediate(resolve));
    await x.engine.waitForMaintenance(agent, y.signal);
    assert.equal(c.state.lastMaintenanceTurnEndSeq, boundary);
    assert.equal(runs.mock.callCount(), 1, "the boundary must reach the host before A settles");
    assert.equal(c.state.warming, false);
  } finally {
    release.resolve();
    await job;
  }
  assert.equal(retired.opPin, null);
  assert.equal(retired.maintenanceJob, null);
  assert.equal(runs.mock.callCount(), 1);
});

test("synchronous agent/created inside checkpoint publication cannot charge the replacement", async t => {
  const { x, y, c, agent } = await sameIdAgents(t);
  const store = x.ctx.sessions;
  t.after(store.enter(x.session));
  store.announce(x.session);
  let created, synchronous, compacted;
  x.ctx.on("session/event", (session, event) => {
    if (session !== x.session || event.type !== "user/message" || !event.data.source?.foldId) return;
    created = x.ctx.serial("agent/created", { agent });
    synchronous = c.session.deref() === y.session;
    compacted = t.mock.method(c.policy, "onCompacted");
  });
  const flush = t.mock.method(store, "flush");
  const call = outerCall(x);
  const result = await x.context({ action: "fold", changes: [change([...c.grant.allowed][0])] }, call.exec);
  await created;
  assert.equal(synchronous, true);
  assert.equal(result.folded.length, 1);
  assert.equal(flush.mock.calls.filter(call => call.arguments[0] === x.session).length, 1);
  const status = await controlStatus(x.engine, agent, c);
  assert.deepEqual({
    foldEvents: y.session.snapshotEvents().filter(e => e.type === "compaction/prune").length,
    reportedFolds: status.folds, savedTokens: status.savedTokens, postFoldCooldown: c.postFoldUntil,
  }, { foldEvents: 0, reportedFolds: 0, savedTokens: 0, postFoldCooldown: 0 });
  assert.equal(compacted.mock.callCount(), 0);
  assert.equal(c.exchangeTokens, 0);
  assert.equal(status.l3SinceAttach.commits, 0);
});

test("a delayed find cannot reclaim the live binding or break the replacement's fold", async t => {
  const { x, y, c, agent, bind } = await sameIdAgents(t);
  bind();
  prompt(x);
  const grant = c.grant;
  assert.equal(grant.session.deref(), y.session);
  const lookup = t.mock.method(x.engine, "stateFor");
  await assert.rejects(x.context({ action: "find", queries: ["evidence"] }), /No active Live Compact session/);
  assert.equal(c.pairing.liveAgent(c.state), agent);
  assert.equal(c.state.statsPrefix.session.deref(), y.session);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(c.grant, grant);
  const fold = outerCall(y);
  const result = await x.context({ action: "fold", changes: [change([...grant.allowed][0])] }, { ...fold.exec, agent });
  fold.finish();
  assert.equal(result.folded.length, 1);
  assert.equal(y.session.snapshotEvents().filter(e => e.type === "compaction/prune").length, 1);
});

test("an old flush resolving between agent/created and the first request cannot charge the new session", async t => {
  const { x, y, c, agent, bind } = await sameIdAgents(t);
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  x.ctx.sessions.flush = session => {
    started.resolve(session);
    return pending.promise;
  };
  const submit = x.context({ action: "fold", changes: [change([...c.grant.allowed][0])] }, outerCall(x).exec);
  assert.equal(await started.promise, x.session);
  bind();
  assert.equal(c.state.statsPrefix.session.deref(), y.session);
  pending.resolve();
  assert.equal((await submit).folded.length, 1);
  const status = await controlStatus(x.engine, agent, c);
  assert.equal(y.session.snapshotEvents().filter(e => e.type === "compaction/prune").length, 0);
  assert.equal(status.folds, 0);
  assert.equal(status.savedTokens, 0);
  assert.deepEqual(status.l3SinceAttach, { requests: 0, evaluations: 0, notices: 0, submissions: 0, commits: 0 });
  prompt(x);
  assert.equal(c.grant.session.deref(), y.session);
});

test("a retired replacement event cannot revoke the current fold grant", async t => {
  const { x, y, c, agent, bind } = await sameIdAgents(t);
  bind();
  prompt(x);
  const grant = c.grant;
  const seq = x.session.surface.nodes[0];
  const event = x.append("user/message", createUserMessage({
    source: { kind: "user" }, content: [{ type: "text", text: "old replacement" }],
  }), { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
  const note = t.mock.method(x.engine, "noteEvent");
  x.ctx.emit("session/event", x.session, event);
  assert.equal(c.grant, grant);
  assert.equal(note.mock.callCount(), 0);
  const fold = outerCall(y);
  const result = await x.context({ action: "fold", changes: [change([...grant.allowed][0])] }, { ...fold.exec, agent });
  assert.equal(result.folded.length, 1);
});

test("window, provider and model are validated before same-sequence cache hits", async t => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller(), seq = x.session.seq;
  for (const opts of [{ provider: "other" }, { provider: "other", model: "other" }]) {
    const prior = c.grant;
    assert.equal(x.notice({ ...urgent, ...opts }).messages.length, 1);
    assert.notEqual(c.grant, prior);
  }
  assert.equal(x.notice({ provider: "other", model: "other", contextWindow: 1000000 }).messages.length, 0);
  assert.equal(c.grant, null);
  assert.equal(x.session.seq, seq);
});

for (const oversized of [false, true]) test(`direct retry at expiry prices the full ${oversized ? "oversized" : "profitable"} exchange`, async t => {
  const x = await fixture(t);
  await x.context({ action: "find", queries: ["record"] });
  const c = x.controller();
  Object.assign(c, { steps: 7, postFoldUntil: 8, exchangeTokens: 150 });
  prompt(x);
  const [id] = c.grant.allowed;
  const first = startStep(x, "live_compact_context");
  await assert.rejects(x.context({ action: "fold", changes: [] }, first.exec), /Expected 1–8/);
  first.finish();
  assert.equal(c.steps, c.postFoldUntil);
  prompt(x);
  assert.equal(c.grant.minimumRelief, 406);
  const args = { action: "fold", changes: [change(id)] };
  const call = { type: "tool-call", id: "retry", name: "live_compact_context", arguments: JSON.stringify(args) };
  const pair = x.nextStep(), before = x.meter.measure(x.session).totalTokens;
  x.append("step/start", pair);
  const event = x.append("assistant/message", {
    ...pair, stream: [], message: createAssistantMessage({ source: x.agent.options,
      content: [...(oversized ? [{ type: "text", text: "Review evidence. ".repeat(1400) }] : []), call] }),
  }, { surfaceOp: "append" });
  c.observe(event, x.session);
  x.append("tool/call", { ...pair, callId: call.id, name: call.name, arguments: call.arguments });
  const submit = x.context(args, { callId: call.id });
  if (oversized) {
    await assert.rejects(submit, error => {
      const match = /Insufficient net saving after fold exchange: gross saving (\d+) tok - call\+receipt (\d+) tok = (-?\d+) tok < required 256 tok; shorten summary text by >= (\d+) tok .*0 retries left/.exec(error.message);
      assert.ok(match, error.message);
      const [, gross, exchange, net, deficit] = match.map(Number);
      assert.equal(net, gross - exchange);
      assert.equal(deficit, 256 - net);
      return true;
    });
    assert.equal(x.session.snapshotEvents().some(e => e.type === "compaction/prune"), false);
    assert.equal(c.exchangeTokens, 150);
  } else {
    const receipt = await submit;
    const message = createToolResultMessage({ callId: call.id, isError: false,
      content: [{ type: "text", text: JSON.stringify(receipt) }] });
    x.append("tool/result", { ...pair, message }, { surfaceOp: "append" });
    const after = x.meter.measure(x.session);
    assert.equal(c.exchangeTokens, after.nodes.slice(-2).reduce((n, item) => n + item.tokens, 0));
    assert.ok(before - after.totalTokens >= 256);
  }
});

test("ten detached route changes revoke grants without erasing urgent pacing", async t => {
  const x = await fixture(t);
  const routes = [urgent, { provider: "alternate", model: "other", contextWindow: 3100 }];
  prompt(x);
  const c = x.controller(), offered = [0];
  for (let i = 1; i <= 10; i++) {
    x.round("routed-" + i, "work");
    const route = routes[i % 2];
    c.configure(x.agent, route);
    assert.equal(c.grant, null);
    if (x.notice(route).messages.length) offered.push(i);
    if (i === 1) {
      assert.equal(c.ignoreStreak, 1);
      assert.deepEqual([c.urgentCooldown, c.noticeCooldown], [5, 9]);
    }
  }
  assert.deepEqual(offered, [0]);
  assert.equal(c.ignoreStreak, 1);
  assert.equal(c.grant, null);
});

for (const mode of ["detached", "observed", "mixed"]) {
  test(`three rejected folds leave exactly 16 subsequent exchanges on cooldown (${mode})`, async t => {
    const x = await fixture(t);
    const observed = i => mode === "observed" || (mode === "mixed" && i % 2 === 1);
    for (let i = 0; i < 3; i++) {
      prompt(x);
      const reject = outerCall(x);
      if (observed(i)) x.controller().observe(reject.event, x.session);
      await assert.rejects(x.context({ action: "fold", changes: [] }, reject.exec), /Expected 1–8/);
      reject.finish();
      x.end();
      x.begin("new task " + i);
      if (observed(i)) x.controller().observe({ type: "turn/start" }, x.session);
    }
    const c = x.controller();
    assert.equal(c.consecutiveFoldRejections, 3);
    for (let i = 0; i <= 16; i++) {
      assert.equal(x.notice(urgent).messages.length, Number(i === 16), "after " + i + " subsequent exchanges");
      assert.equal(c.deadlineStep, 3 + i);
      if (i === 16) break;
      const work = outerCall(x, { name: "shell" });
      if (observed(i)) c.observe(work.event, x.session);
      work.finish();
    }
    assert.equal(c.foldCooldownUntilStep, 19);
  });

  test(`post-fold cooldown expires at exactly eight completed exchanges (${mode})`, async t => {
    const x = await fixture(t, 2);
    prompt(x);
    const c = x.controller(), [id] = c.grant.allowed;
    const fold = outerCall(x);
    if (mode === "observed") c.observe(fold.event, x.session);
    await x.context({ action: "fold", changes: [change(id)] }, fold.exec);
    fold.finish();
    const decide = alwaysDue(t, x);
    const baseline = c.postFoldUntil - 8;
    for (let i = 0; i <= 8; i++) {
      if (i === 3) {
        x.end();
        x.begin("another task");
      }
      const offered = x.notice().messages.length;
      assert.equal(offered, Number(i === 8), "exchange " + i);
      assert.equal(decide.mock.calls.at(-1).arguments[2].postCompaction, i < 8);
      assert.equal(decide.mock.calls.at(-1).arguments[2].quiet, false);
      assert.equal(c.deadlineStep, baseline + i);
      assert.equal(x.notice().messages.length, offered);
      if (i === 8) break;
      const work = outerCall(x, { name: "shell" });
      if (mode === "observed" || (mode === "mixed" && i % 2)) c.observe(work.event, x.session);
      assert.equal(x.notice().messages.length, 0, "unfinished exchange");
      work.finish();
    }
    assert.equal(c.grant.bypass, false);
    assert.equal(c.steps, mode === "observed" ? 9 : mode === "mixed" ? 4 : 0);
  });
}

test("a genuine detached user clears two rejections but preserves a cross-turn deadline", async t => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller();
  async function reject() {
    const outer = outerCall(x);
    await assert.rejects(x.context({ action: "fold", changes: [] }, outer.exec), /Expected 1–8/);
    outer.finish();
  }
  await reject();
  prompt(x);
  await reject();
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(c.foldPausedForTurn, true);
  x.append("user/message", createUserMessage({
    source: { kind: "tool-jobs" }, content: [{ type: "text", text: "completed" }],
  }), { surfaceOp: "append" });
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(c.turnFoldRejections, 2);
  x.end();
  x.begin("genuine request");
  prompt(x);
  assert.deepEqual([c.foldPausedForTurn, c.turnFoldRejections, c.ignoreStreak], [false, 0, 0]);
  assert.equal(c.consecutiveFoldRejections, 2);
  await reject();
  const deadline = c.foldCooldownUntilStep;
  assert.ok(deadline > 0);
  x.end();
  x.begin("another request");
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.deepEqual([c.foldPausedForTurn, c.turnFoldRejections, c.foldCooldownUntilStep], [false, 0, deadline]);
  for (let i = 0; c.deadlineStep < deadline && i < 16; i++) {
    x.round("cooling-" + i, "completed");
    assert.equal(x.notice(urgent).messages.length, Number(c.deadlineStep === deadline));
  }
  assert.equal(c.deadlineStep, deadline);
});

for (const switched of [false, true]) for (const oversized of [true, false]) {
  test(`urgent bypass prices 12 images on the ${switched ? "switched" : "logged"} route before a ${oversized ? "losing" : "profitable"} fold`, async t => {
    const x = await setup(t, { localCut: false });
    const provider = switched ? "alternate" : x.agent.options.provider;
    const model = switched ? "gpt-5.4-alt" : x.agent.options.model;
    x.llm.imageRequestPricing = (p, m) => p === provider && m === model ? ({
      priceImages: images => images.map(() => ({ visualTokens: 0, text: "image" })),
    }) : undefined;
    x.begin();
    const source = outerCall(x, { id: "images", name: "read" });
    const evidence = "image description\n".repeat(450);
    const images = Array.from({ length: 12 }, (_, i) => ({ type: "image", attachment: {
      attachmentId: String(i).padStart(64, "0"), mediaType: "image/png", bytes: 100, width: 10, height: 10,
    } }));
    const output = createToolResultMessage({ callId: "images", isError: false,
      content: [{ type: "text", text: evidence }, ...images] });
    x.append("tool/result", { turn: 1, step: 1, message: output }, { surfaceOp: "append" });
    x.append("step/end", { turn: 1, step: 1 });
    x.end();
    x.begin("continue");
    await x.context({ action: "find", queries: ["description"] });
    const c = x.controller();
    Object.assign(c, { postFoldUntil: 8, exchangeTokens: 100 });
    const notice = x.notice({ ...urgent, provider, model }).messages.at(-1).content[0].text;
    const logged = x.session.requestHeader();
    const route = { ...logged, config: { ...logged.config, provider, model } };
    assert.equal(c.grant.bypass, true);
    const [id] = c.grant.allowed;
    const args = { action: "fold", changes: [change(id)] };
    const call = { type: "tool-call", id: "direct", name: "live_compact_context", arguments: JSON.stringify(args) };
    const before = x.meter.measure(x.session, route);
    const structural = x.meter.estimateMessage(source.event.data.message) + x.meter.estimateMessage(output);
    const priced = before.nodes.filter(n => c.grant.spans.get(id).split(",").includes(String(n.seq)))
      .reduce((sum, n) => sum + n.tokens, 0);
    assert.ok(structural - priced > 400, "the route projects image references to cheap placeholders");
    const pair = x.nextStep();
    x.append("step/start", pair);
    x.append("assistant/message", { ...pair, stream: [], message: createAssistantMessage({
      source: x.agent.options, content: [...(oversized ? [{ type: "text", text: evidence }] : []), call],
    }) }, { surfaceOp: "append" });
    x.append("tool/call", { ...pair, callId: call.id, name: call.name, arguments: call.arguments });
    const callTokens = x.meter.measure(x.session, route).nodes.at(-1).tokens;
    const prices = t.mock.method(x.meter, "estimateMessage");
    const submit = x.context(args, { callId: call.id });
    if (oversized) {
      await assert.rejects(submit, /Insufficient net saving after fold exchange/);
      assert.equal(x.session.snapshotEvents().some(e => e.type === "compaction/prune"), false);
      assert.ok(x.session.surface.nodes.includes(source.event.seq));
      const checkpoint = prices.mock.calls.findLast(c => c.arguments[0].source?.kind === "spine-fold");
      const receipt = prices.mock.calls.findLast(c => c.arguments[0].toolCallId === call.id);
      const cost = checkpoint.result + callTokens + receipt.result;
      assert.equal(priced - cost, -105);
      assert.equal(structural - cost, 387);
    } else {
      const receipt = await submit;
      const message = createToolResultMessage({ callId: call.id, isError: false,
        content: [{ type: "text", text: JSON.stringify(receipt) }] });
      x.append("tool/result", { ...pair, message }, { surfaceOp: "append" });
      const after = x.meter.measure(x.session, route);
      assert.equal(before.totalTokens - after.totalTokens, 1924);
      const prune = x.session.snapshotEvents().find(e => e.type === "compaction/prune");
      assert.equal(prune.data.shadowedTokenCount, structural);
    }
    assert.ok(notice.includes(`${id} (${priced} tokens,`), notice);
    assert.equal(x.session.requestHeader().config.provider, x.agent.options.provider);
  });
}

const cheapRoute = { provider: "alternate", model: "gpt-5.4" };
const descriptions = "image description\n".repeat(450);

async function imageFixture(t, count, evidence, first) {
  const x = await setup(t, { localCut: false });
  x.llm.imageRequestPricing = provider => ({
    priceImages: images => images.map(() => ({ visualTokens: provider === cheapRoute.provider ? 0 : 2200, text: "image" })),
  });
  if (first) {
    x.begin("first");
    x.round("first", first);
    x.end();
  }
  x.begin();
  const { turn, step } = outerCall(x, { id: "images", name: "read" }).event.data;
  const images = Array.from({ length: count }, (_, i) => ({ type: "image", attachment: {
    attachmentId: String(i).padStart(64, "0"), mediaType: "image/png", bytes: 100, width: 10, height: 10,
  } }));
  const message = createToolResultMessage({ callId: "images", isError: false,
    content: [{ type: "text", text: evidence }, ...images] });
  x.append("tool/result", { turn, step, message }, { surfaceOp: "append" });
  x.append("step/end", { turn, step });
  x.end();
  x.begin("continue");
  return x;
}

test("12 images: previous provider usage cannot authorize another urgent fold after switching", async t => {
  const x = await imageFixture(t, 12, descriptions.slice(80), "evidence\n".repeat(2250));
  const budget = { contextWindow: 31600, maxTokens: 4740 };
  x.notice(budget);
  const c = x.controller(), [first, second] = c.grant.allowed;
  const fold = outerCall(x);
  const usage = { inputTokens: 32386, outputTokens: 20 };
  c.observe({ ...fold.event, data: { ...fold.event.data, usage } }, x.session);
  await x.context({ action: "fold", changes: [change(first)] }, fold.exec);
  fold.finish();
  assert.equal(c.latest, 27522);
  assert.equal(c.policy.cfg.usableWindow, 26860);
  assert.equal(c.measure(x.session, cheapRoute).totalTokens, 2374);
  const options = { ...cheapRoute, ...budget };
  assert.equal(x.notice(options).messages.length, 0);
  assert.equal(c.latest, 0);
  assert.equal(c.grant, null);
  const late = outerCall(x, { name: "shell" });
  c.observe({ ...late.event, data: { ...late.event.data, usage } }, x.session);
  late.finish();
  c.observe({ type: "assistant/message", data: { usage } }, x.session);
  assert.equal(c.latest, 0);
  assert.equal(x.notice(options).messages.length, 0);
  const retry = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [change(second)] }, retry.exec), /No current fold notice/);
  retry.finish();
  assert.equal(x.session.snapshotEvents().filter(e => e.type === "compaction/prune").length, 1);
  const observe = (source, inputTokens) => c.observe({ type: "assistant/message", data: {
    message: createAssistantMessage({ source, content: [{ type: "text", text: "complete" }] }),
    usage: { inputTokens },
  } }, x.session);
  observe(cheapRoute, 2450);
  observe({ ...cheapRoute, model: "retired" }, 30000);
  assert.equal(c.latest, 2450);
});

test("a profitable urgent batch cannot subsidize a growing image range", async t => {
  const x = await imageFixture(t, 12, descriptions, "evidence\n".repeat(3268) + "done");
  await x.context({ action: "find", queries: ["evidence"] });
  const c = x.controller();
  Object.assign(c, { postFoldUntil: 8, exchangeTokens: 100 });
  x.notice({ ...urgent, ...cheapRoute });
  assert.equal(c.grant.bypass, true);
  const ids = [...c.grant.allowed], before = [...x.session.surface.nodes];
  const { nodes } = c.measure(x.session);
  const removed = ids.map(id => c.grant.spans.get(id).split(",")
    .reduce((sum, seq) => sum + nodes.find(n => n.seq === Number(seq)).tokens, 0));
  const changes = ids.map(change);
  changes[1].text += "a".repeat(8440);
  const call = outerCall(x), prices = t.mock.method(x.meter, "estimateMessage");
  const submit = x.context({ action: "fold", changes }, call.exec);
  const cards = prices.mock.calls.filter(call => call.arguments[0].source?.kind === "spine-fold").map(call => call.result);
  assert.deepEqual([removed[0] - cards[0], removed[1], cards[1]], [7113, 2115, 2246]);
  await assert.rejects(submit, error => {
    const match = /Insufficient net saving for (\w+): removed 2115 tok - summary 2246 tok \(overhead (\d+) tok\) = -131 tok < required 256 tok; keep summary text <= (\d+) tok or pass text:null to delete .*1 retry left/.exec(error.message);
    assert.ok(match, error.message);
    assert.equal(match[1], ids[1]);
    assert.equal(Number(match[2]), cards[2]);
    assert.equal(Number(match[3]), 2115 - 256 - cards[2]);
    return true;
  });
  assert.equal(x.session.snapshotEvents().some(e => e.type === "compaction/prune"), false);
  assert.ok(before.every(seq => x.session.surface.nodes.includes(seq)));
});

for (const count of [1, 12]) test(`image fold savings survive persisted replay (images = ${count})`, async t => {
  const single = count === 1;
  const x = await imageFixture(t, count, single ? "a".repeat(450) : "image description\n".repeat(1250) + "a".repeat(188));
  x.notice({ contextWindow: 2000, ...(!single && cheapRoute) });
  const c = x.controller(), [id] = c.grant.allowed;
  const item = change(id);
  if (single) item.text += "a".repeat(596);
  const call = outerCall(x);
  const before = c.measure(x.session).totalTokens;
  await x.context({ action: "fold", changes: [item] }, call.exec);
  const saved = before - c.measure(x.session).totalTokens;
  call.finish();
  const events = x.session.snapshotEvents();
  const prune = events.find(e => e.type === "compaction/prune");
  const structural = prune.data.shadowedSeqs.reduce((sum, seq) =>
    sum + x.meter.estimateMessage(x.session.deriveEventMessage(events[seq])), 0);
  assert.equal(prune.data.shadowedTokenCount, structural);
  assert.equal(structural - x.meter.estimateMessage(events[prune.seq + 1].data), single ? -65 : 5995);
  assert.equal(saved, single ? 2094 : 5503);
  assert.equal(c.state.foldSavedTokens, saved);
  const log = await persist(x);
  await log.reopen();
  const reader = await log.backend().open(x.session.id, "read");
  try {
    const { events, inheritedEventCount } = await reader.read();
    const session = { id: x.session.id, seq: events.length, inheritedEventCount, snapshotEvents: () => events };
    const replay = { key: session.id };
    bindStats(replay, session);
    assert.ok(await restoreStats(replay, session, x.meter));
    assert.equal(replay.stageFoldCount, 1);
    assert.equal(replay.foldSavedTokens, c.state.foldSavedTokens);
  } finally {
    await reader.close();
  }
});

test("late assistant callbacks cannot buy a detached repeat or delay normal recovery", async t => {
  const x = await fixture(t);
  prompt(x);
  const c = x.controller();
  const first = x.round("first", "work");
  prompt(x);
  c.observe(x.session.eventAt(first.seq - 2), x.session);
  assert.deepEqual([c.steps, c.deadlineStep], [0, 1]);
  x.round("second", "work");
  assert.equal(x.notice(urgent).messages.length, 0);
  assert.equal(c.noticeCooldown, 10);
  alwaysDue(t, x);
  for (let i = 1; i <= 8; i++) {
    x.round("cooldown-" + i, "work");
    assert.equal(x.notice().messages.length, Number(i === 8));
  }
});
