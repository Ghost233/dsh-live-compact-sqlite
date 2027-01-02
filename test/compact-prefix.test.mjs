import Engine from "../index.js";
import assert from "node:assert/strict";
import test from "node:test";
import { compactPrefixMessages } from "../compact-prefix.js";
import { leavePrefix, mayProject, observePrefix, prefixStatus, stagePrefix } from "../penro-prefix-state.js";
import { opaquePrefixMessage, prefixRoute } from "../penro-route.js";
import { installHybrid, prefixSummary } from "../penro-host.js";
import { engineConfig, hybridSettings } from "../settings.js";

const kinds = messages => messages.map(m => m.source.kind);
const text = value => [{ type: "text", text: value }];
const message = (kind, source = {}, role = "user") =>
  ({ id: kind, role, source: { kind, ...source }, content: text(kind) });

function fixture() {
  const head = message("system-prompt", {}, "system");
  const checkpoint = message("compact-checkpoint", { compactionId: "c" });
  const task = message("user");
  const rules = message("agent-instructions", {
    form: "instructions", baseline: true, baselineIdentity: "project",
    changes: [{ action: "set", path: "AGENTS.md", digest: "current" }],
  });
  const catalog = message("skill-catalog", {
    form: "catalog", update: true, entries: [{ name: "translate", description: "Translate" }],
  });
  const runtime = message("runtime-context", { form: "snapshot", sections: [{ name: "mode", text: "now" }] });
  const time = message("time-context", { form: "snapshot", sections: [] });
  const call = { ...message("model", {}, "assistant"), content: [{ type: "tool-call", id: "t" }] };
  const result = { ...message("result", {}, "tool"), callId: "t" };
  const batch = [task, rules, runtime, catalog, time];
  const messages = [head, checkpoint, call, result, ...batch];
  const events = {
    2: { type: "user/message", data: structuredClone(rules) },
    3: { type: "user/message", data: structuredClone(catalog) },
    19: { type: "compaction/summary", data: { compactionId: "c", shadowedSeqs: [2, 3] } },
    20: { type: "user/message", surfaceOp: { op: "replace", startSeq: 2, endSeq: 3 },
      sourceEventSeqs: [18, 19, 2, 3], data: checkpoint },
    26: { type: "system/message", data: { message: head } },
  };
  batch.forEach((data, i) => { events[27 + i] = { type: "user/message", surfaceOp: "append", data }; });
  for (let seq = 21; seq < 32; seq++) events[seq] = { seq, ...(events[seq] ?? { type: "step/start", data: { turn: 3, step: 1 } }) };
  const session = {
    id: "session", seq: 32, inheritedEventCount: 0, eventAt: seq => events[seq], deriveMessages: () => messages,
    surface: { nodes: [26, 20, 14, 16, 27, 28, 29, 30, 31] },
  };
  return { session, events, messages, head, checkpoint, call, result, task, rules, runtime, catalog, time };
}

test("one prefix setting covers both boundaries and never leaks into Basic", () => {
  const enabled = (config, env = {}) => hybridSettings(config, env).firstStepPrefix;
  assert.equal(enabled({}), false);
  assert.equal(enabled({}, { SPINE_FIRST_STEP_PREFIX: "1" }), true);
  assert.equal(enabled({}, { SPINE_COMPACT_PREFIX: "1" }), true);
  assert.equal(enabled({ compactPrefix: true }), true);
  assert.equal(enabled({ firstStepPrefix: { get: () => false }, compactPrefix: true }), false);
  assert.equal(enabled({ firstStepPrefix: true, compactPrefix: false }), true);
  assert.equal(enabled({ firstStepPrefix: false }, { SPINE_COMPACT_PREFIX: "1" }), false);
  assert.equal("compactPrefix" in hybridSettings({}, {}), false);
  assert.deepEqual(engineConfig({ compactPrefix: true, firstStepPrefix: true }, {}), engineConfig({}, {}));
});

test("project only fresh, complete blocks and keep the exact checkpoint, tools, task and snapshots", () => {
  const x = fixture();
  const before = structuredClone(x.messages);
  const out = compactPrefixMessages(x.session, Object.freeze(x.messages));
  const expected = [x.head, x.rules, x.catalog, x.checkpoint, x.call, x.result, x.task, x.runtime, x.time];
  assert.ok(Object.isFrozen(out));
  assert.equal(out.length, expected.length);
  expected.forEach((m, i) => assert.equal(out[i], m));
  assert.deepEqual(x.messages, before);
  assert.equal(compactPrefixMessages(x.session, out), out);
  assert.deepEqual(compactPrefixMessages(x.session, structuredClone(x.messages)), out);
});

const ptc = id => ({ ...message("ptc-mode"), id, content: text("<system-reminder>Use PTC tools.</system-reminder>") });

function withPtc(...reminders) {
  const x = fixture();
  x.messages.splice(6, 0, ...reminders);
  x.session.surface.nodes.length = 4;
  x.messages.slice(4).forEach((data, i) => {
    const seq = 27 + i;
    x.events[seq] = { seq, type: "user/message", surfaceOp: "append", data };
    x.session.surface.nodes.push(seq);
    x.session.seq = seq;
  });
  return x;
}

test("#301 post-checkpoint projection preserves ptc reminders and respects the selected slice", () => {
  for (const count of [1, 2, 4]) {
    const reminders = Array.from({ length: count }, (_, i) => ptc("ptc-" + i));
    const x = withPtc(...reminders);
    const rest = [x.checkpoint, x.call, x.result, x.task, ...reminders, x.runtime];
    assert.deepEqual(compactPrefixMessages(x.session, x.messages), [x.head, x.rules, x.catalog, ...rest, x.time]);
    const selected = x.messages.slice(0, -2);
    assert.deepEqual(compactPrefixMessages(x.session, selected), [x.head, x.rules, ...rest]);
  }
});

test("#301 a shadowed ptc reminder does not invalidate the prior rules and catalog", () => {
  const x = withPtc(ptc("new"));
  x.events[4] = { type: "user/message", data: ptc("old") };
  x.events[19].data.shadowedSeqs.push(4);
  x.events[20].sourceEventSeqs.push(4);
  x.events[20].surfaceOp.endSeq = 4;
  assert.deepEqual(compactPrefixMessages(x.session, x.messages),
    [x.head, x.rules, x.catalog, x.checkpoint, x.call, x.result, x.task, x.messages[6], x.runtime, x.time]);
});

test("#301 invalid ptc reminders reject the whole admission even outside the selected slice", () => {
  const a = ptc("a");
  for (const reminders of [
    [{ ...a, content: text("plain text") }],
    [{ ...a, content: text("<system-reminder> </system-reminder>") }],
    [{ ...a, content: text(a.content[0].text.repeat(2)) }],
    [{ ...a, source: { ...a.source, extra: true } }],
    [{ ...a, content: [{ ...a.content[0], extra: true }] }],
    [{ ...a, content: [...a.content, ...a.content] }],
    [a, ptc("a")], [ptc("user")], [ptc("skill-catalog")],
    [a, ptc("b"), ptc("c"), ptc("d"), ptc("e")],
  ]) {
    const x = withPtc(...reminders);
    for (const input of [x.messages, x.messages.slice(0, 6)]) {
      assert.equal(compactPrefixMessages(x.session, input), input);
    }
  }
});

test("a shorter summary window can only use messages actually selected by DSH", () => {
  const x = fixture();
  const beforeRules = x.messages.slice(0, 5);
  assert.equal(compactPrefixMessages(x.session, beforeRules), beforeRules);
  const shorter = x.messages.slice(0, 7);
  assert.deepEqual(compactPrefixMessages(x.session, shorter),
    [x.head, x.rules, x.checkpoint, x.call, x.result, x.task, x.runtime]);
  for (let end = 2; end <= x.messages.length; end++) {
    const selected = structuredClone(x.messages.slice(0, end));
    const out = compactPrefixMessages(x.session, selected);
    const expected = [0, 5, 7, 1, 2, 3, 4, 6, 8].filter(i => i < end);
    assert.equal(out.length, selected.length);
    expected.forEach((index, i) => assert.equal(out[i], selected[index]));
  }
  const mismatched = structuredClone(shorter);
  mismatched[4].content = text("not the selected task");
  assert.equal(compactPrefixMessages(x.session, mismatched), mismatched);
});

function interrupted(empty = false) {
  const x = fixture();
  const next = { ...message("user"), id: "retry" };
  const step = { turn: 4, step: 1 };
  Object.assign(x.events, {
    14: { type: "assistant/message", data: { message: x.call } },
    16: { type: "tool/result", data: { message: x.result } },
    32: { type: "request/header" },
    33: empty
      ? { type: "assistant/message", surfaceOp: "append", data: { ...step, message: { role: "assistant", content: [] } } }
      : { type: "assistant/attempt", data: step },
    34: { type: "step/end", data: step },
    35: { type: "turn/end", data: { turn: 4 } },
    36: { type: "turn/start", data: { turn: 5 } },
    37: { type: "step/start", data: { turn: 5, step: 1 } },
    38: { type: "user/message", surfaceOp: "append", data: next },
  });
  x.session.seq = 38;
  x.session.deriveEventMessage = e => {
    const m = e.type === "user/message" ? e.data : e.data.message;
    return m.content.length ? m : null;
  };
  if (empty) x.session.surface.nodes.push(33);
  x.session.surface.nodes.push(38);
  x.messages.push(next);
  return x;
}

test("a failed attempt or an empty response ends the first admission even without a visible reply", () => {
  for (const empty of [false, true]) {
    const x = interrupted(empty);
    for (const size of [5, 7, 9, 10]) {
      const input = structuredClone(x.messages.slice(0, size));
      const out = compactPrefixMessages(x.session, input);
      const order = [0, 5, 7, 1, 2, 3, 4, 6, 8, 9].filter(i => i < size);
      assert.equal(out.length, size);
      order.forEach((index, i) => assert.equal(out[i], input[index]));
    }
  }
});

test("empty assistant nodes in the retained tail and later history stay off the wire", () => {
  const x = interrupted(true);
  x.events[17] = structuredClone(x.events[33]);
  x.session.surface.nodes.splice(4, 0, 17);
  x.events[39] = structuredClone(x.events[33]);
  x.session.surface.nodes.push(39);
  x.session.seq = 39;
  assert.deepEqual(compactPrefixMessages(x.session, x.messages),
    [x.head, x.rules, x.catalog, x.checkpoint, x.call, x.result, x.task, x.runtime, x.time, x.messages.at(-1)]);
});

test("an empty first reply cannot make later injections look like the original admission", () => {
  const x = interrupted(true);
  x.events[23] = structuredClone(x.events[33]);
  x.session.surface.nodes.splice(4, 0, 23);
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
});

test("unproven gaps and unrecognized or mismatched projections preserve the request", () => {
  for (const edit of [
    x => { delete x.events[33]; },
    x => { x.events[33].type = "user/message"; },
    x => { x.events[34].data = { turn: 5, step: 1 }; },
    x => { x.events[37].type = "turn/start"; },
    x => { x.events[38].data = x.task; },
  ]) {
    const x = interrupted();
    edit(x);
    assert.equal(compactPrefixMessages(x.session, x.messages), x.messages, String(edit));
  }
  for (const edit of [
    x => { x.events[17].type = "developer/message"; },
    x => { x.events[17].surfaceOp = "replace"; },
    x => { x.events[17].data.message.content = text("actually visible"); },
    x => { x.events[16].data.message = x.call; },
    x => { delete x.session.deriveEventMessage; },
  ]) {
    const x = interrupted(true);
    x.events[17] = structuredClone(x.events[33]);
    x.session.surface.nodes.splice(4, 0, 17);
    edit(x);
    const selected = x.messages.slice(0, 7);
    assert.equal(compactPrefixMessages(x.session, selected), selected, String(edit));
  }
});

test("relay tasks and an initial complete catalog can reuse the prefix", () => {
  const x = fixture();
  x.task.source = { kind: "agent-message", form: "relay", senderSessionId: "parent" };
  delete x.catalog.source.update;
  const out = compactPrefixMessages(x.session, x.messages);
  assert.deepEqual(out.slice(0, 4), [x.head, x.rules, x.catalog, x.checkpoint]);
  assert.equal(out[6], x.task);
});

test("an incomplete, empty or ambiguous catalog stays in place without displacing complete instructions", () => {
  for (const edit of [{ incomplete: true }, { entries: [] }, { delta: true }, { update: "maybe" }]) {
    const x = fixture();
    Object.assign(x.catalog.source, edit);
    assert.deepEqual(compactPrefixMessages(x.session, x.messages),
      [x.head, x.rules, x.checkpoint, x.call, x.result, x.task, x.runtime, x.catalog, x.time]);
  }
});

test("later updates stay appended without undoing the projected prefix in either request", () => {
  for (const kind of ["skill-catalog", "agent-instructions"]) {
    const x = fixture();
    const previous = compactPrefixMessages(x.session, x.messages);
    const next = { ...message(kind), id: "new" };
    x.messages.push(message("reply", {}, "assistant"), next);
    x.session.surface.nodes.push(33, 39);
    const out = compactPrefixMessages(x.session, x.messages);
    assert.deepEqual(out.slice(0, -2), previous);
    assert.equal(out.at(-1), next);
    const selected = x.messages.slice(0, -1);
    assert.deepEqual(compactPrefixMessages(x.session, selected), out.slice(0, -1));
  }
});

test("a new rule must match the actual pre-checkpoint instructions, not just the workspace identity", () => {
  for (const edit of [
    x => { x.events[2].data.source.changes[0].digest = "old"; },
    x => { x.events[2].data.content = text("old rule"); },
    x => { x.events[2].data.source.baselineIdentity = "different"; },
    x => { x.events[2].data.source.changes[0].action = "remove"; },
    x => { delete x.events[2]; },
    x => { delete x.events[19].data.shadowedSeqs; },
    x => { x.events[19].data.shadowedSeqs[0] = 28; },
    x => { x.events[20].surfaceOp.startSeq = 5; },
    x => { x.events[20].sourceEventSeqs[2] = 4; },
    x => { x.session.inheritedEventCount = 3; },
    x => { x.events[20].sourceEventSeqs.pop(); },
  ]) {
    const x = fixture();
    edit(x);
    assert.equal(compactPrefixMessages(x.session, x.messages), x.messages, String(edit));
  }
});

test("do not reuse a mixed baseline or a retained older instruction", () => {
  const x = fixture();
  x.events[4] = { type: "user/message", data: message("agent-instructions", { form: "instructions" }) };
  x.events[19].data.shadowedSeqs.push(4);
  x.events[20].sourceEventSeqs.push(4);
  x.events[20].surfaceOp.endSeq = 4;
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
  const y = fixture();
  y.messages.splice(2, 0, { ...message("agent-instructions"), id: "older" });
  y.session.surface.nodes.splice(2, 0, 10);
  assert.equal(compactPrefixMessages(y.session, y.messages), y.messages);
});

test("index an immutable checkpoint once per session, never cache a request or reuse a stale event list", () => {
  const x = fixture();
  const seqs = Object.freeze([2, 5, 3]);
  x.events[5] = { type: "assistant/message" };
  const replace = () => {
    x.events[19] = Object.freeze({ ...x.events[19], data: { compactionId: "c", shadowedSeqs: seqs } });
    x.events[20] = Object.freeze({ ...x.events[20], sourceEventSeqs: Object.freeze([18, 19, ...seqs]) });
  };
  replace();
  let visits = 0;
  x.session.eventAt = seq => { if (seq === 5) visits++; return x.events[seq]; };
  for (let i = 0; i < 5; i++) {
    const request = structuredClone(x.messages);
    assert.equal(compactPrefixMessages(x.session, request)[1], request[5]);
  }
  assert.equal(visits, 1);
  const other = { ...x.session };
  compactPrefixMessages(other, x.messages);
  assert.equal(visits, 2);
  replace();
  x.events[5] = { type: "user/message", data: message("agent-instructions") };
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
  assert.equal(visits, 3);
});

test("a changed catalog stays after the summary, but identical entries may get a new host banner", () => {
  const x = fixture();
  x.events[3].data.content = text("unexplained rewrite");
  assert.deepEqual(compactPrefixMessages(x.session, x.messages).slice(0, 3), [x.head, x.rules, x.checkpoint]);
  delete x.events[3].data.source.update;
  assert.deepEqual(compactPrefixMessages(x.session, x.messages).slice(0, 3), [x.head, x.rules, x.checkpoint]);
  x.events[3].data.content = text("first catalog\n<available_skills>\ntranslate\n</available_skills>\nhelp");
  x.catalog.content = text("catalog update\n<available_skills>\ntranslate\n</available_skills>\nhelp");
  const firstThree = () => compactPrefixMessages(x.session, x.messages).slice(0, 3);
  const rawCatalog = [x.head, x.rules, x.checkpoint];
  assert.deepEqual(firstThree(), rawCatalog);
  const old = x.events[3].data;
  const native = (title, hint) => text([
    "<system-reminder>", title, "", "<available_skills>", "- `translate`: Translate &amp; &lt;name&gt;",
    "</available_skills>", "", hint,
    "A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.",
    "</system-reminder>",
  ].join("\n"));
  old.source.entries[0].description = x.catalog.source.entries[0].description = "Translate & <name>";
  old.content = native("A skill is a reusable set of task-specific instructions. The following skills are available in this session:",
    "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.");
  x.catalog.content = native("The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:",
    "Use only names in this replacement catalog. If the user names a listed skill, or the task clearly matches its description, call the `skill` tool with the exact name before acting.");
  assert.deepEqual(compactPrefixMessages(x.session, x.messages).slice(0, 4), [x.head, x.rules, x.catalog, x.checkpoint]);
  for (const entry of [old, x.catalog]) {
    const saved = entry.content, body = saved[0].text;
    for (const forged of ["added\n" + body, body + "\nadded", body.replace("<available_skills>", "<available_skills>\nadded"),
      body.replace("skill_content", "other"), body.replace("Translate", "Rewrite")]) {
      entry.content = text(forged);
      assert.deepEqual(firstThree(), rawCatalog);
    }
    entry.content = [{ ...saved[0], extra: "only for this request" }];
    assert.deepEqual(firstThree(), rawCatalog);
    entry.content = saved;
  }
  x.events[3].data.source.entries[0].description = "previous description";
  const projected = compactPrefixMessages(x.session, x.messages);
  assert.deepEqual(projected.slice(0, 3), [x.head, x.rules, x.checkpoint]);
  assert.equal(projected.at(-2), x.catalog);
});

test("a verified local fold is a boundary, not a new admission or an instruction", () => {
  for (const kind of ["spine-fold", "spine-checkpoint"]) {
    for (const retained of [false, true]) {
      const x = fixture();
      const fold = message(kind, { compactionId: "fold-id" });
      const seqs = retained ? [14, 16] : [33];
      const start = seqs[0], end = seqs.at(-1);
      x.events[38] = { type: "compaction/prune", data: { shadowedRange: { start, end }, shadowedSeqs: seqs } };
      x.events[39] = { type: "user/message", data: fold, sourceEventSeqs: [38, ...seqs],
        surfaceOp: { op: "replace", startSeq: start, endSeq: end } };
      const index = retained ? 2 : x.messages.length;
      x.messages.splice(index, retained ? 2 : 0, fold);
      x.session.surface.nodes.splice(index, retained ? 2 : 0, 39);
      const expected = [x.head, x.rules, x.catalog, x.checkpoint,
        ...x.messages.slice(2).filter(m => m !== x.rules && m !== x.catalog)];
      assert.deepEqual(compactPrefixMessages(x.session, x.messages), expected);
      const window = x.messages.slice(0, -1);
      assert.deepEqual(compactPrefixMessages(x.session, window), expected.slice(0, -1));
      x.events[39].sourceEventSeqs[1] = 99;
      assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
      x.events[39].sourceEventSeqs[1] = start;
      x.events[38].data.shadowedRange.end = 28;
      assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
    }
  }
});

test("a short selection must not promote part of a rejected admission or cross a reset", () => {
  for (const edit of [
    x => { x.time.source.kind = "unknown"; },
    x => { x.messages.push(message("reply", {}, "assistant"), message("compact-checkpoint")); x.session.surface.nodes.push(35, 41); },
    x => { x.messages.push(message("later", {}, "developer")); x.session.surface.nodes.push(34); },
  ]) {
    const x = fixture();
    edit(x);
    const selected = x.messages.slice(0, 7);
    assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
    assert.equal(compactPrefixMessages(x.session, selected), selected);
  }
});

test("leave first steps, retained injections, mismatched events and unknown shapes alone", () => {
  for (const edit of [
    x => { x.checkpoint.source.kind = "user"; },
    x => { x.checkpoint.source.kind = "spine-checkpoint"; },
    x => { x.head.id = x.checkpoint.id; },
    x => { x.events[26].data.message = { ...x.head, content: text("changed system") }; },
    x => { x.events[19].data.compactionId = "other"; },
    x => { x.events[20].surfaceOp = "append"; },
    x => { x.session.inheritedEventCount = 22; },
    x => { x.session.surface.nodes[5] = 15; },
    x => { x.session.surface.nodes[6] = 37; },
    x => { x.events[28].data = { ...x.rules, content: text("different") }; },
    x => { x.task.source = { kind: "agent-message", form: "relay" }; },
    x => { x.rules.source.baseline = false; },
    x => { x.rules.source.changes[0].action = "remove"; },
    x => { x.rules.content.push(...text("incremental context")); },
    x => { x.rules.id = x.catalog.id; },
    x => { x.runtime.source = x.rules.source; },
    x => { x.runtime.source.kind = "plugin"; },
    x => { x.time.source.sections = [{}]; },
    x => { x.call.source = x.rules.source; },
    x => { x.result.role = "developer"; },
    x => { x.session.eventAt = () => { throw Error("unavailable"); }; },
  ]) {
    const x = fixture();
    edit(x);
    assert.equal(compactPrefixMessages(x.session, x.messages), x.messages, String(edit));
  }
});

test("the owning marked stream preserves registration and appends any Penro notice last", () => {
  const x = fixture();
  const registration = {};
  const dispatch = (options, actual) => { assert.equal(actual, registration); return options; };
  const llm = { stream: dispatch, streamWithRegistration: dispatch };
  const tools = { register() {}, ctx: { on() { return () => {}; } } };
  const agent = { session: x.session, ctx: {} };
  const state = { agent, penro: { l3SinceAttach: { requests: 0, notices: 0 }, configure() {}, invalidateGrant() {}, notice: () => "fold" } };
  const engine = {
    liveConfig: { stageFold: false, firstStepPrefix: false },
    hostService: key => ({ tools, llm })[key], ctx: {}, standDown: () => false, appendOnlyGuard: () => false,
    historyEditScope: Engine.prototype.historyEditScope && (() => ({ first: 0, allowNotice: true })),
    stateFor: () => state, sessionState: new Map([[x.session.id, state]]),
  };
  const marked = new WeakSet();
  const mark = input => { marked.add(input); return input; };
  let wrap = mark;
  const remove = installHybrid(engine, {
    isAgentLoopRequest: input => marked.has(input), markAgentLoopRequest: input => wrap(input),
    liveAgent: entry => entry?.agent, createUserMessage: data => data,
  });
  const send = options => llm.streamWithRegistration(options, registration);
  const input = Object.freeze(mark({ ...route, sessionId: x.session.id, messages: Object.freeze(x.messages), tools: [] }));
  try {
    agent.ctx.compaction = engine;
    assert.equal(send(input), input);
    engine.liveConfig.firstStepPrefix = true;
    const unmarked = { ...input };
    assert.equal(send(unmarked), unmarked);
    agent.ctx.compaction = {};
    assert.equal(send(input), input);
    agent.ctx.compaction = engine;
    for (wrap of [() => undefined, () => { throw Error("unsupported marker"); }, () => input]) {
      assert.equal(send(input), input);
      assert.equal(prefixStatus(x.session, state).state, "guarded");
    }
    wrap = mark;
    const projected = send(input);
    assert.equal(projected.messages[1], x.rules);
    assert.equal(projected.tools, input.tools);
    assert.ok(marked.has(projected));
    engine.liveConfig.stageFold = true;
    const notified = send(input);
    assert.deepEqual(kinds(notified.messages), [...kinds(projected.messages), "live-compact-notice"]);
    assert.ok(marked.has(notified));
    assert.equal(input.messages[1], x.checkpoint);
  } finally {
    remove();
  }
  assert.equal(llm.streamWithRegistration, dispatch);
});

test("inbox splices, preparation metadata and an empty restore marker preserve the completed boundary", () => {
  for (const empty of [false, true]) {
    for (const extra of ["agent/inbox/spliced", "request/context", "request/header", "image/offload", "session/end-seed"]) {
      const x = interrupted(empty);
      const at = extra === "session/end-seed" ? 36 : 34;
      for (let i = 38; i >= at; i--) x.events[i + 1] = x.events[i];
      x.session.seq++;
      x.session.surface.nodes[x.session.surface.nodes.length - 1]++;
      x.events[at] = { type: extra, data: {} };
      const out = compactPrefixMessages(x.session, x.messages);
      assert.deepEqual(out.slice(0, 4), [x.head, x.rules, x.catalog, x.checkpoint], extra);
      assert.equal(out.at(-1), x.messages.at(-1));
      x.events[at].surfaceOp = "append";
      assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
      delete x.events[at].surfaceOp;
      if (extra === "session/end-seed") {
        x.events[at].data = { inheritedEventCount: 1 };
        assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
      }
      x.events[at].type = "unknown/marker";
      assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
    }
  }
});

test("a steer can resume at the next step of the same turn, never skip steps or skip an attempt", () => {
  const x = interrupted();
  x.events[35] = { type: "agent/inbox/spliced" };
  x.events[36] = { type: "request/context" };
  x.events[37].data = { turn: 4, step: 2 };
  const out = compactPrefixMessages(x.session, x.messages);
  assert.equal(out[1], x.rules);
  assert.equal(out.at(-1), x.messages.at(-1));
  x.events[37].data.step = 3;
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
  x.events[37].data.step = 2;
  x.events[33].type = "request/header";
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
});

test("retry snapshots remain at the tail and cannot authorize a new task or a changed rule", () => {
  const x = interrupted();
  const latest = x.messages.at(-1);
  latest.source = structuredClone(x.runtime.source);
  x.events[34] = { type: "request/context" };
  x.events[35] = { type: "agent/inbox/spliced" };
  x.events[36] = { type: "request/header" };
  x.events[37] = { type: "assistant/attempt", data: { turn: 4, step: 1 } };
  const out = compactPrefixMessages(x.session, x.messages);
  assert.equal(out[1], x.rules);
  assert.equal(out.at(-1), latest);
  x.events[37].data.step++;
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
  x.events[37].data.step--;
  for (const kind of ["user", "agent-instructions", "skill-catalog"]) {
    latest.source = { kind };
    assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
  }
});

test("only a host-confirmed image omission may differ from the persisted task", () => {
  const x = fixture();
  x.task.content.push({ type: "image", attachmentId: "fixture-image", mediaType: "image/png" });
  const data = structuredClone(x.task);
  x.events[27].data = data;
  x.task.content[1].offloaded = true;
  x.session.deriveEventMessage = e => e === x.events[27] ? x.task : e.data;
  const out = compactPrefixMessages(x.session, x.messages);
  assert.equal(out[1], x.rules);
  assert.equal(out[6], x.task);
  assert.equal(data.content[1].offloaded, undefined);
  x.session.deriveEventMessage = () => data;
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
  x.session.deriveEventMessage = () => x.task;
  x.task.content[1].attachmentId = "unrelated";
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
  x.task.content[1].attachmentId = "fixture-image";
  x.task.content[0].text = "rewritten task";
  assert.equal(compactPrefixMessages(x.session, x.messages), x.messages);
});

const route = { provider: "deepseek-account", model: "deepseek-flash" };

function appendReply(x, changes = {}, source = route) {
  const seq = x.session.seq++;
  const reply = { ...message("model", source, "assistant"), id: "reply-" + seq };
  const event = x.events[seq] = { seq, type: "assistant/message", surfaceOp: "append",
    data: { turn: 3, step: 1, message: reply, ...changes } };
  x.messages.push(event.data.message);
  x.session.surface.nodes.push(seq);
  return event;
}

function bound(t, init = {}) {
  const x = fixture();
  const llm = { stream: o => o };
  const tools = { register() {}, ctx: { on() { return () => {}; } } };
  const agent = { session: x.session, ctx: {}, options: {} };
  const state = { agent, penro: { l3SinceAttach: { requests: 0 }, configure() {}, invalidateGrant() {} } };
  const engine = {
    liveConfig: { stageFold: false, firstStepPrefix: true }, ctx: {}, standDown: () => false,
    hostService: key => ({ tools, llm })[key], appendOnlyGuard: () => false,
    historyEditScope: Engine.prototype.historyEditScope && (() => ({ first: 0, allowNotice: true })),
    stateFor: () => state, sessionState: new Map([[x.session.id, state]]),
  };
  agent.ctx.compaction = engine;
  const marked = new WeakSet();
  const mark = o => { marked.add(o); return o; };
  const remove = installHybrid(engine, { isAgentLoopRequest: o => marked.has(o), markAgentLoopRequest: mark,
    liveAgent: entry => entry?.agent, createUserMessage: data => data });
  t.after(remove);
  const input = mark({ ...route, sessionId: x.session.id, messages: x.messages, ...init });
  const selected = x.messages.slice(0, 7);
  const final = message("summarize");
  const options = { ...input, purpose: "compaction", messages: [...selected, final] };
  const next = (opts = options) => prefixSummary(engine, agent, x.session, selected, opts);
  const confirm = () => observePrefix(x.session, appendReply(x), engine);
  return { ...x, llm, agent, state, engine, mark, remove, input, selected, final, options, next, confirm };
}

test("only a confirmed matching primary dispatch can authorize a bounded summary", t => {
  const x = bound(t);
  const { llm, engine, agent, state, input, next, options, selected, final, remove } = x;
  assert.equal(next(), options);
  assert.equal(llm.stream(input).messages[1], x.rules);
  assert.equal(next(), options);
  assert.equal(prefixStatus(x.session, state).state, "pending");
  x.confirm();
  const expected = [x.head, x.rules, x.checkpoint, x.call, x.result, x.task, x.runtime, final];
  assert.deepEqual(next().messages, expected);
  assert.equal(prefixSummary(engine, { ...agent }, x.session, selected, options), options);
  for (const update of [
    { messages: [...selected].reverse().concat(final) }, { provider: "another" }, { model: "another" },
    { api: "anthropic-messages" }, { api: "openai-completions" }, { conversation: "other" },
    { provider: "openai-responses", model: "gpt-6.3-astra" }, { store: true }, { signal: { aborted: true } },
  ]) {
    const changed = { ...options, ...update };
    assert.equal(next(changed), changed);
    assert.deepEqual(next().messages, expected);
  }
  for (const flags of [{ frozen: true }, { enabled: false }, { guardedRequest: {} }]) {
    Object.assign(state, flags);
    assert.equal(next(), options);
    delete state[Object.keys(flags)[0]];
  }
  for (const grant of [null, { first: 1 }, { first: 5, allowNotice: true }]) {
    engine.historyEditScope = () => grant;
    assert.equal(next(), options);
  }
  engine.historyEditScope = () => ({ first: 0 });
  engine.liveConfig.appendOnlyReasoningGuard = "on";
  assert.equal(next(), options);
  delete engine.liveConfig.appendOnlyReasoningGuard;
  engine.liveConfig.firstStepPrefix = false;
  assert.equal(next(), options);
  engine.liveConfig.firstStepPrefix = true;
  agent.ctx.compaction = {};
  assert.equal(next(), options);
  agent.ctx.compaction = engine;
  const original = llm.stream;
  llm.stream = o => o;
  assert.equal(next(), options);
  llm.stream = original;
  assert.deepEqual(next().messages, expected);
  remove();
  assert.equal(next(), options);
});

test("the dispatch keeps route guards, native compaction, ownership and opaque metadata intact", t => {
  const x = bound(t);
  const { engine, llm, input, mark, state, next, options } = x;
  const raw = update => {
    const request = mark({ ...input, ...update });
    assert.equal(llm.stream(request), request, JSON.stringify(update));
    assert.equal(next(), options);
  };
  for (const flags of [{ frozen: true }, { enabled: false }, { guardedRequest: {} }]) {
    Object.assign(state, flags);
    raw({});
    delete state[Object.keys(flags)[0]];
    assert.equal(llm.stream(input).messages[1], x.rules);
  }
  for (const extra of [{ previous_response_id: "r" }, { previousResponseId: "r" }, { store: true },
    { conversation_id: "c" }, { conversationId: "c" }, { conversation: {} }, { signal: { aborted: true } },
    { provider: "" }, { model: "" }, { provider: "anthropic" }, { model: "claude-4" },
    { api: "anthropic-messages" }, { adapter: { id: "openai-codex-responses" } },
    { apiType: "azure-openai-responses" }, { provider: "openai-responses" }]) raw(extra);
  const normal = engine.historyEditScope;
  for (const grant of [null, { first: 1 }, { first: 5, allowNotice: true }]) {
    engine.historyEditScope = () => grant;
    raw({});
  }
  engine.historyEditScope = normal;
  engine.liveConfig.responsesCompactionRoutes = { get: () => [{ ...route, compactThreshold: 4096 }] };
  raw({});
  assert.equal(llm.stream(mark({ ...input, provider: "other", api: "openai-completions" })).messages[1], x.rules);
  delete engine.liveConfig.responsesCompactionRoutes;
  x.call.source.replayState = { blocks: [{ type: "tool-call", thoughtSignature: "opaque" }] };
  raw({});
  delete x.call.source.replayState;
  assert.equal(llm.stream(input).messages[1], x.rules);
});

test("warm history without a matching order cannot be taken over before a new checkpoint", t => {
  const x = bound(t);
  const { session, checkpoint, rules, state, input, engine, llm } = x;
  assert.ok(mayProject(session, checkpoint));
  assert.equal(llm.stream(input).messages[1], rules);
  assert.equal(prefixStatus(session, state).state, "pending");
  x.confirm();
  assert.deepEqual(prefixStatus(session, state), { state: "adopted", instructions: true, skills: true });
  assert.ok(mayProject(session, checkpoint));
  assert.equal(stagePrefix(session, checkpoint, [rules], { ...route, api: "" }, {}), false);
  assert.equal(prefixStatus(session, state).state, "waiting");
  session.eventAt = () => { throw Error("warm history must not be walked again"); };
  assert.equal(mayProject(session, checkpoint), false);
  assert.equal(prefixStatus(session, state, true).state, "paused");
  session.surface.nodes[1] = session.seq++;
  const next = message("compact-checkpoint", { compactionId: "next" });
  assert.equal(prefixStatus(session, { statsPrefix: { afterCompact: { state: "pending" } } }).state, "pending");
  assert.ok(mayProject(session, next));
  leavePrefix(session, next, "unchanged");
  assert.equal(prefixStatus(session, {}).state, "unchanged");
});

test("failed attempts, cancellation, mismatched steps and stale agents cannot publish adoption", t => {
  for (const edit of ["attempt", "cancel", "interrupted", "empty", "route", "step", "agent", "owner", "detach", "event", "cut"]) {
    const signal = { aborted: false };
    const x = bound(t, { signal });
    assert.equal(x.llm.stream(x.input).messages[1], x.rules);
    if (edit === "attempt") {
      const seq = x.session.seq++;
      x.events[seq] = { type: "assistant/attempt", seq, data: { turn: 3, step: 1 } };
      observePrefix(x.session, x.events[seq], x.engine);
    }
    if (edit === "cancel") signal.aborted = true;
    if (edit === "agent") x.agent.session = {};
    if (edit === "detach") x.remove();
    const event = appendReply(x, edit === "interrupted" ? { interrupted: true } : edit === "step" ? { step: 2 } : {},
      edit === "route" ? { ...route, model: "another" } : route);
    if (edit === "empty") event.data.message.content = [];
    if (edit === "event") x.events[event.seq] = { ...event, data: { ...event.data, step: 2 } };
    if (edit === "cut") x.session.surface.nodes[1]++;
    observePrefix(x.session, event, edit === "owner" ? {} : x.engine);
    assert.notEqual(prefixStatus(x.session, x.state).state, "adopted", edit);
    assert.equal(x.next(), x.options, edit);
  }
});

test("a retry cannot use a negative reply lookup after new events arrive", () => {
  const { session, events, checkpoint } = fixture();
  assert.ok(mayProject(session, checkpoint));
  const seq = session.seq++;
  events[seq] = { seq, type: "assistant/message", data: { message: { content: text("reply") } } };
  assert.equal(mayProject(session, checkpoint), false);
  for (const size of [0, 20, 5000, NaN]) {
    const copy = { ...session, seq: size };
    assert.equal(mayProject(copy, checkpoint), false);
  }
});

test("a request cannot commit under a replaced agent or a different active compaction provider", t => {
  for (const change of ["agent", "service", "disposed"]) {
    const x = bound(t);
    assert.equal(x.llm.stream(x.input).messages[1], x.rules);
    if (change === "agent") x.state.agent = { ...x.agent };
    if (change === "service") x.agent.ctx.compaction = {};
    if (change === "disposed") x.engine.disposed = true;
    x.confirm();
    assert.notEqual(prefixStatus(x.session, x.state).state, "adopted", change);
    assert.equal(x.next(), x.options);
  }
});

test("route declarations and replay evidence take precedence over an ordinary provider alias", t => {
  const x = bound(t);
  const { input, call, llm, engine, session } = x;
  const preserved = () => assert.equal(llm.stream(input), input);
  engine.providerLayers = () => [{ override: { providers: { [route.provider]: {
    api: "openai-completions", models: { [route.model]: { adapter: { id: "anthropic-messages" } } },
  } } } }];
  preserved();
  engine.providerLayers = () => [{ inherited: { config: { providers: [{ id: route.provider, api: "openai-responses" }] } } }];
  preserved();
  delete engine.providerLayers;
  session.requestHeader = () => ({ config: { ...route, apiType: "azure-openai-responses" } });
  preserved();
  delete session.requestHeader;
  const response = { kind: "pi-ai", version: 2, ...route, api: "openai-completions", stopReason: "toolUse" };
  const blocks = [{ type: "tool-call" }];
  Object.assign(call.source, route);
  for (const replay of [
    { response: { ...response, api: "anthropic-messages" }, blocks },
    { response: { ...response, prefixDigest: "bound" }, blocks },
    { response: { ...response, provider: "foreign" }, blocks },
    { response, blocks: [] }, { response, blocks: [{ type: "text" }] }, { blocks },
  ]) {
    call.source.replayState = replay;
    preserved();
  }
  call.source.replayState = { response, blocks };
  assert.equal(llm.stream(input).messages[1], x.rules);
});

test("a protected reply outside the selected summary is never an order receipt", t => {
  for (const api of ["anthropic-messages", "openai-responses", "openai-completions"]) {
    const x = bound(t);
    assert.equal(x.llm.stream(x.input).messages[1], x.rules);
    const event = appendReply(x);
    event.data.message.source.replayState = {
      response: { ...route, api, version: 2, kind: "pi-ai", stopReason: "stop" },
      blocks: [{ type: "text", ...(api === "openai-completions" && { textSignature: "signed" }) }],
    };
    observePrefix(x.session, event, x.engine);
    assert.equal(prefixStatus(x.session, x.state).state, "guarded");
    assert.equal(x.next(), x.options);
    assert.equal(x.llm.stream(x.input), x.input);
  }
});

test("a later untracked reply invalidates a live panel and a summary without consuming another grant", t => {
  const x = bound(t);
  x.llm.stream(x.input);
  x.confirm();
  assert.equal(prefixStatus(x.session, x.state).state, "adopted");
  appendReply(x);
  let grants = 0;
  x.engine.historyEditScope = () => { grants++; return { first: 0 }; };
  assert.equal(prefixStatus(x.session, x.state).state, "waiting");
  assert.equal(x.next(), x.options);
  assert.equal(grants, 0);
  x.session.eventAt = () => { throw Error("no history"); };
  assert.equal(prefixStatus(x.session, x.state).state, "waiting");
});

function nativeReply(provider = route.provider) {
  const content = [{ type: "reasoning", text: "outline" }, ...text("plain"),
    { type: "tool-call", id: "tool-1", name: "read", arguments: "{}" }];
  const replayState = {
    response: { kind: "deepseek-messages", version: 1, model: route.model },
    blocks: content.map(({ type }) => ({ type })),
  };
  return { ...message("model", { ...route, provider, replayState }, "assistant"), content };
}

test("unsigned native DeepSeek v1 blocks are portable only with an exact schema and matching route", () => {
  for (const provider of ["deepseek-account", "deepseek-official", "deepseek"]) {
    const reply = nativeReply(provider);
    const before = structuredClone(reply);
    assert.equal(opaquePrefixMessage(reply, [], 0, { ...route, provider }), false);
    assert.equal(opaquePrefixMessage(reply, [], 0, { ...route, model: "other" }), true);
    assert.deepEqual(reply, before);
  }
  for (const edit of [
    m => m.source.provider = "unverified-relay",
    m => m.source.model = "other",
    m => m.content[0].signature = "opaque",
    m => m.content[1].textSignature = "opaque",
    m => m.content[2].extra = true,
    m => m.source.previous_response_id = "continuation",
    m => m.source.replayState.response.version++,
    m => m.source.replayState.response.hidden = {},
    m => m.source.replayState.response.prefixDigest = "bound",
    m => m.source.replayState.blocks[0].signature = "",
    m => m.source.replayState.blocks[0].signature = "signed",
    m => m.source.replayState.blocks[1].encryptedContent = "opaque",
    m => m.source.replayState.blocks[2].type = "text",
    m => m.source.replayState.blocks.pop(),
    m => delete m.source.replayState.blocks[1],
    m => m.source.replayState.unknown = "future",
    m => m.source.replayState.response.kind = "other",
    m => m.content[0].type = m.source.replayState.blocks[0].type = "future",
  ]) {
    const reply = nativeReply();
    edit(reply);
    assert.equal(opaquePrefixMessage(reply), true, String(edit));
  }
});

test("an ordinary reply cannot speak for a different model on the same custom provider", () => {
  const pair = { provider: "custom", model: "a" };
  const events = [
    { seq: 0, type: "assistant/message", data: { message: message("model", pair, "assistant") } },
    { seq: 1, data: { source: { compactionId: "checkpoint" } } },
  ];
  const agent = { session: { surface: { nodes: [0, 1] }, eventAt: i => events[i] } };
  const other = { provider: "custom", model: "b" };
  assert.deepEqual(prefixRoute({}, agent, pair), { ...pair, api: "" });
  assert.equal(prefixRoute({}, agent, other), undefined);
  assert.equal(prefixRoute({}, agent, { ...pair, provider: "another" }), undefined);
  const declared = { ...other, api: "openai-completions" };
  assert.deepEqual(prefixRoute({}, agent, declared), declared);
  assert.equal(prefixRoute({}, agent, { ...other, api: "openai-responses" }), undefined);
  assert.equal(prefixRoute({}, agent, other), undefined);
  assert.deepEqual(prefixRoute({}, agent, pair), { ...pair, api: "" });
});

test("native replay guards apply both before the cut and to the newly returned receipt", t => {
  for (const edge of ["before", "after"]) for (const signed of [false, true]) {
    const x = bound(t);
    const reply = nativeReply();
    if (signed) reply.source.replayState.blocks[0].signature = "opaque";
    if (edge === "before") {
      x.events[19].seq = 19;
      x.events[18] = { seq: 18, type: "assistant/message", data: { message: reply } };
    }
    const preserved = edge === "before" && signed;
    assert.equal(x.llm.stream(x.input) === x.input, preserved);
    if (!preserved) {
      const event = appendReply(x, edge === "after" ? { message: reply } : {});
      observePrefix(x.session, event, x.engine);
    }
    const status = prefixStatus(x.session, x.state);
    assert.equal(status.state, signed ? "guarded" : "adopted");
    assert.equal(status.lastReordered, signed && edge === "after" ? true : undefined);
    if (status.lastReordered) assert.ok(status.instructions && status.skills);
    assert.equal(x.next() === x.options, signed);
  }
});

const subscription = { provider: "chatgpt-fixture", model: "gpt-6.3-astra" };
function batch() {
  const marker = after => ({ response: { accountGeneration: "account-a", ...(after && { afterToolV1: after }) } });
  const call = message("model", { ...subscription, replayState: marker() }, "assistant");
  call.content = ["a", "b"].map(id => ({ type: "tool-call", id, name: "skill", arguments: "{}" }));
  const outputs = call.content.map(({ id }) => ({ ...message("tool", { callId: id }, "tool"), toolCallId: id }));
  const reply = message("model", { ...subscription, replayState: marker("b") }, "assistant");
  return [call, ...outputs, reply];
}

test("a subscription continuation binds the last result to the matching local tool batch", () => {
  const rows = batch(), before = structuredClone(rows);
  assert.equal(opaquePrefixMessage(rows[0], rows, 0, subscription), false);
  assert.equal(opaquePrefixMessage(rows[3], rows, 3, subscription), false);
  assert.equal(opaquePrefixMessage(rows[3], rows, 3, route), true);
  assert.equal(opaquePrefixMessage(rows[3]), true);
  assert.deepEqual(rows, before);
  for (const edit of [
    a => a[0].source.replayState.response.accountGeneration = "account-b",
    a => a[0].source.provider = "chatgpt-another",
    a => a[0].content[1].id = "unrelated",
    a => a[2].source.callId = "a",
    a => a[2].toolCallId = "a",
    a => a[2] = message("user"),
    a => a[3].source.replayState.response.afterToolV1 = "a",
    a => a[3].source.replayState.response.afterToolV1 = null,
    a => delete a[3].source.replayState.response.afterToolV1,
    a => a[3].source.replayState.response.accountGeneration = "",
    a => a[3].source.replayState.response.signature = "bound",
    a => a[3].source.replayState.response.conversation = "continuation",
    a => a[3].source.replayState.blocks = [],
    a => a[3].content[0].signature = "opaque",
    a => a[3].source.api = "openai-responses",
    a => a[3].source.provider = "unverified-relay",
    a => a[3].source.model = "other",
  ]) {
    const history = batch();
    edit(history);
    assert.equal(opaquePrefixMessage(history[3], history, 3, subscription), true, String(edit));
  }
});

test("the durable subscription log and current request must agree on the preceding tool", () => {
  const history = batch(), events = history.map((m, seq) => ({ seq, type: m.role === "tool" ?
    "tool/result" : "assistant/message", surfaceOp: "append", data: { message: m } }));
  events.splice(3, 0, { seq: 3, type: "step/start" });
  const session = { eventAt: i => events[i] };
  assert.equal(opaquePrefixMessage(history[3], session, 4), false);
  events[3].surfaceOp = { op: "replace" };
  assert.equal(opaquePrefixMessage(history[3], session, 4), true);
  delete events[3];
  assert.equal(opaquePrefixMessage(history[3], session, 4), true);
});

test("untracked visible interruptions block live adoption and a first summary after restore", t => {
  for (const old of [true, false]) for (const empty of [true, false]) {
    const x = bound(t);
    if (old) {
      x.llm.stream(x.input);
      x.confirm();
    }
    const event = appendReply(x, { interrupted: true });
    if (empty) event.data.message.content = [];
    assert.equal(x.next() === x.options, !old || !empty);
    assert.equal(mayProject(x.session, x.checkpoint), empty);
    if (!empty) {
      assert.equal(x.llm.stream(x.input), x.input);
      assert.equal(prefixStatus(x.session, x.state).state, "waiting");
    }
  }
});

test("only the same live order may retry a projected partial, with no summary grant", t => {
  for (const change of ["none", "order", "untracked", "foreign", "stale"]) {
    const x = bound(t, { signal: { aborted: false } });
    assert.equal(x.llm.stream(x.input).messages[1], x.rules);
    x.input.signal.aborted = true;
    const event = appendReply(x, { interrupted: true });
    observePrefix(x.session, event, x.engine);
    assert.equal(prefixStatus(x.session, x.state).state, "pending");
    assert.equal(x.next(), x.options);
    x.input.signal = { aborted: false };
    if (change === "order") x.rules.id = "new-record";
    if (change === "untracked") appendReply(x, { interrupted: true });
    if (change === "foreign") x.input.model = "another-model";
    if (change === "stale") event.data.message.id = "different";
    if (change === "none") {
      assert.equal(x.llm.stream(x.input).messages[1], x.rules);
      x.confirm();
      assert.equal(prefixStatus(x.session, x.state).state, "adopted");
    } else {
      assert.equal(x.llm.stream(x.input), x.input);
      assert.notEqual(prefixStatus(x.session, x.state).state, "adopted");
    }
  }
});

test("Windows cold write visibility follows the newest queued receipt, even when an earlier save fails",
  { skip: process.platform !== "win32" }, async t => {
    const { mkdtempSync, rmdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { readRecord, savePrefixRecord } = await import("../penro-session-file.js");
    const dir = mkdtempSync(join(tmpdir(), "prefix-queue-"));
    const previous = process.env.SPINE_SHADOW_DIR;
    process.env.SPINE_SHADOW_DIR = dir;
    t.after(() => {
      if (previous === undefined) delete process.env.SPINE_SHADOW_DIR;
      else process.env.SPINE_SHADOW_DIR = previous;
      rmdirSync(dir);
    });
    const jobs = [];
    const engine = { writePrefixReceipt(root, key, value) {
      assert.equal(root, dir);
      const job = Promise.withResolvers();
      jobs.push({ ...job, key, value });
      return job.promise;
    } };
    const id = "first", second = "other";
    const older = savePrefixRecord(engine, id, { v: 2, through: 18 });
    const newer = savePrefixRecord(engine, id, { v: 2, order: "" });
    const sibling = savePrefixRecord(engine, second, { v: 2, through: 24 });
    assert.deepEqual(jobs.map(j => j.key), [id, id, second]);
    assert.equal(readRecord(id, true).order, "");
    assert.throws(() => readRecord(id)); // never visible as a controls file
    jobs[0].reject(new Error("failed"));
    await assert.rejects(older, /failed/);
    assert.equal(readRecord(id, true).order, "");
    jobs[1].resolve();
    await newer;
    assert.throws(() => readRecord(id, true));
    assert.equal(readRecord(second, true).through, 24);
    // Rejecting the next post must not erase the first writer's ticket.
    const later = savePrefixRecord(engine, second, { v: 2, through: 25 });
    jobs[3].reject(new Error("post failed"));
    await assert.rejects(later, /post failed/);
    assert.equal(readRecord(second, true).through, 24);
    jobs[2].resolve();
    await sibling;
    assert.throws(() => readRecord(second, true));
  });
