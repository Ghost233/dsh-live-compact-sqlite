import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import {
  collectReadTargets,
  readTargets,
  failedCalls,
  normalizeReadPath,
  ptcDispatches,
} from "../penro-read-targets.js";
import { PolicyController, POLICY_PRIORS } from "../penro-policy.js";
import { archive, loadArchive } from "../penro-vault.js";
import { shadowDirectory } from "../shadow.js";
import { setup, outerCall } from "./helpers/hybrid.mjs";

const shell = (command, root) => readTargets("bash", { command }, root);
const block = (text) => ({ type: "text", text });

test("v1.3 read targets distinguish programs, input files, redirects and known writes", () => {
  const history = ".penro/history.txt";
  for (const command of [
    `grep -n '${history}' docs.txt`,
    `grep -e '${history}' docs.txt`,
    `rg --regexp '${history}' docs.txt`,
    `sed -n 's|x|${history}|p' docs.txt`,
    `awk '{print "${history}"}' docs.txt`,
    `jq '."${history}"' docs.json`,
    `cat docs.txt >${history}`,
    `cat docs.txt 2>>${history}`,
    `cat docs.txt &>${history}`,
    `cat docs.txt &>>${history}`,
    `cat <<<"${history}"`,
    `false && cat ${history}`,
    `true || cat ${history}`,
    `echo "ok && cat ${history}"`,
    `echo ok | command tee ${history}`,
    `sed -ni.bak p ${history}`,
    `sed --in-place p ${history}`,
    `rg --files ${history}`,
    `env X=y awk -f ${history}`,
    `env X=y jq -f ${history}`,
  ]) assert.deepEqual(shell(command), [], command);
  for (const command of [
    `echo ok && cat ${history}`,
    `false || grep -n needle ${history}`,
    `sed -n '1,2p' ${history}`,
    `env X=y command head -n 2 ${history}`,
    `awk '{print $1}' ${history}`,
    `jq --arg name value '.' ${history}`,
    `cat <${history} >tool-out/output.txt`,
    `echo ok | wc -l ${history}`,
  ]) assert.deepEqual(shell(command), ["history.txt"], command);
  assert.deepEqual(collectReadTargets("bash", {
    command: "env MODE=read command grep -n needle docs/input.txt > docs/output.txt; head -n 2 docs/other.txt",
  }), ["docs/input.txt", "docs/other.txt"]);
  for (const tool of ["write", "write_file", "edit", "edit_file", "replace_file", "delete", "rm", "mv", "mkdir"])
    assert.deepEqual(collectReadTargets(tool, { path: history }), [], tool);
  assert.deepEqual(collectReadTargets("str_replace_editor", { command: "str_replace", path: history }), []);
  assert.deepEqual(readTargets("search", { query: history, pattern: history, path: "docs.txt" }), []);
});

test("v1.3 archive inputs retain script, heredoc and nested custom-tool parity", () => {
  assert.deepEqual(shell("node -e \"fs.readFileSync('.penro/history.txt')\""), ["history.txt"]);
  assert.deepEqual(shell("node -e \"fs.readFileSync('/repo/.penro/catalog/page.md')\""), ["catalog/page.md"]);
  assert.deepEqual(shell("env X=y python - <<END > tool-out/output.txt\nopen('.penro/catalog/page.md').read()\nEND\ncat .penro/history.txt"),
    ["catalog/page.md", "history.txt"]);
  assert.deepEqual(shell("cat <<<tool-out/a.txt; cat 0<<<'.penro/history.txt'"), []);
  assert.deepEqual(shell("cat <<<tool-out/a.txt && cat <tool-out/b.txt"), ["tool-out/b.txt"]);
  assert.deepEqual(readTargets("mcp__files__fetch_text", JSON.stringify({
    input: [{ uri: "file:///repo/.penro/history.txt" }],
  })), ["history.txt"]);
  assert.deepEqual(readTargets("inspect_file", { input: [{ source: ".penro/catalog/stage.md" }] }), ["catalog/stage.md"]);
  assert.deepEqual(readTargets("read", "not-json"), []);
  assert.deepEqual(readTargets("read", null), []);
  assert.deepEqual(collectReadTargets("run_code", { code: "await tools.read({path:'.penro/history.txt'})" }), []);
});

test("v1.3 paths normalize POSIX, Windows relative/drive/UNC and isolate archive roots", () => {
  const cases = [
    ["docs/../src/file.txt", "src/file.txt"],
    [String.raw`.\docs\..\src\file.txt`, "src/file.txt"],
    [String.raw`C:\repo\docs\..\src\file.txt`, "C:/repo/src/file.txt"],
    [String.raw`\\example.invalid\share\docs\..\src\file.txt`, "//example.invalid/share/src/file.txt"],
  ];
  for (const [path, expected] of cases) {
    assert.equal(normalizeReadPath(path), expected);
    assert.deepEqual(collectReadTargets("read", { path }), [expected]);
    assert.deepEqual(collectReadTargets("bash", { command: "cat " + path }), [expected]);
  }
  assert.deepEqual(collectReadTargets("bash", { command: "cat 'docs/with spaces.txt'" }), ["docs/with spaces.txt"]);
  assert.deepEqual(collectReadTargets("read_file", { file_path: "docs/with spaces.txt", encoding: "utf8" }), ["docs/with spaces.txt"]);
  assert.deepEqual(shell("cat '/repo/.penro/catalog/with spaces.md'"), ["catalog/with spaces.md"]);
  const roots = ["/repo/.penro/own", String.raw`C:\repo\.penro\own`, String.raw`\\example.invalid\share\.penro\own`];
  for (const root of roots) {
    const slash = root.startsWith("/") ? "/" : "\\";
    const path = root + slash + "tool-out" + slash + "a.txt";
    assert.deepEqual(readTargets("read", { path }, root), ["tool-out/a.txt"]);
    assert.deepEqual(shell("cat " + path, root), ["tool-out/a.txt"]);
    assert.deepEqual(readTargets("read", { path: root + slash + ".." + slash + "tool-out" + slash + "a.txt" }, root), []);
  }
  assert.deepEqual(readTargets("read", { path: "/other/tool-out/a.txt" }, roots[0]), []);
  assert.deepEqual(readTargets("read", { path: String.raw`C:\other\tool-out\a.txt` }, roots[1]), []);
  assert.deepEqual(readTargets("read", { path: String.raw`.penro\history.txt` }, roots[1]), ["history.txt"]);
  assert.deepEqual(readTargets("read", { path: "/repo/shadow/task/archive.raw" }, "/repo/shadow"), ["shadow:task/archive.raw"]);
  assert.deepEqual(readTargets("read", { path: "/repo/shadow-other/task/archive.raw" }, "/repo/shadow"), []);
});

test("v1.3 context reads canonicalize feedback without treating queries or writes as reads", () => {
  for (const [target, expected] of [
    ["ingress:call-1#L3-L8", "ingress:call-1"],
    ["call-1|item-1#S4#L3", "ingress:call-1|item-1"],
    ["cut:stage-1#L1", "cut:stage-1"],
    ["fold:stage-1:catalog#L1-L2", "fold:stage-1:catalog"],
    ["fold:index", "fold:index"],
  ]) {
    assert.deepEqual(readTargets("live_compact_context", { action: "read", target }), [expected]);
    assert.deepEqual(collectReadTargets("live_compact_context", JSON.stringify({ action: "read", target })), [expected]);
  }
  for (const action of ["find", "fold", "replace"])
    assert.deepEqual(readTargets("live_compact_context", { action, target: "ingress:call-1", query: ".penro/history.txt" }), []);
  assert.deepEqual(readTargets("live_compact_context", { action: "read", target: "../unavailable" }), []);
  assert.deepEqual(readTargets("penro_context", { action: "read" }), ["history.txt"]);
});

test("v1.3 failed call filtering covers native, batched and PTC outcomes independently", () => {
  const result = failedCalls([
    { isError: true, resultFor: "old-error", content: "failure" },
    { role: "tool", toolCallId: "native-error", isError: true, content: [] },
    { role: "tool", toolCallId: "native-good", isError: false, content: [] },
    { type: "tool/result", data: { isError: true, message: { toolCallId: "event-error", content: [] } } },
    { resultContents: { "batch-good": "ok", "batch-error": "failure" }, resultErrors: { "batch-good": false, "batch-error": true } },
    { isError: true, resultContents: { "all-error-a": "failure", "all-error-b": "failure" } },
    { type: "tool/ptc-dispatch", data: { rootCallId: "outer", subCallId: "inner-error", isError: true } },
    { type: "tool/ptc-dispatch", data: { rootCallId: "outer", subCallId: "inner-good", isError: false } },
    { content: [{ type: "tool-result", toolCallId: "block-error", isError: true }] },
  ]);
  assert.deepEqual([...result].sort(), [
    "all-error-a", "all-error-b", "batch-error", "block-error", "event-error", "inner-error", "native-error", "old-error",
  ]);
});

test("v1.3 PTC evidence belongs to the current outer call and uses legacy callId only without rootCallId", () => {
  const event = (data) => ({ type: "tool/ptc-dispatch", data });
  const previous = event({ rootCallId: "current", name: "write" });
  const current = event({ rootCallId: "current", name: "read" });
  const fallback = event({ callId: "current", name: "view" });
  const events = [
    previous,
    { type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "current", name: "run_code" }] } } },
    current,
    event({ rootCallId: "other", callId: "current", name: "write" }),
    fallback,
  ];
  assert.deepEqual(ptcDispatches({ snapshotEvents: () => events }, "current"), [current, fallback]);
  assert.deepEqual(ptcDispatches({ snapshotEvents: () => events }, "missing"), []);
  assert.deepEqual(ptcDispatches({}, "current"), []);
});

test("v1.3 PTC dispatch lookup reads only the current call tail without snapshot allocation", () => {
  const start = { type: "tool/ptc-dispatch-start", data: { rootCallId: "current", name: "read" } };
  const settled = { type: "tool/ptc-dispatch", data: { rootCallId: "current", name: "read", isError: false } };
  const tail = new Map([
    [9996, { type: "tool/call", data: { callId: "current", name: "run_code" } }],
    [9997, start],
    [9998, settled],
    [9999, { type: "tool/ptc-dispatch", data: { rootCallId: "other", name: "write" } }],
  ]), visited = [];
  const session = {
    seq: 10000,
    eventAt(seq) { visited.push(seq); assert.ok(tail.has(seq), "must stop before older history"); return tail.get(seq); },
    snapshotEvents() { assert.fail("indexed session must not allocate a full snapshot"); },
  };
  assert.deepEqual(ptcDispatches(session, "current"), [start, settled]);
  assert.deepEqual(visited, [9999, 9998, 9997, 9996]);
  assert.deepEqual(ptcDispatches({ seq: 1, eventAt() { throw Error("detached"); }, snapshotEvents: () => [settled] }, "current"), [settled]);
});

async function ingress(x, callId, text, name = "run_code", args = {}, extra = {}) {
  const exec = { agent: x.agent, name, arguments: args, callId, signal: x.signal };
  return await x.tools.ctx.waterfall("tools/post-execute", exec,
    { content: [block(text)], isError: false, ...extra }, async () => ({ kind: "accept" }));
}

function dispatch(x, rootCallId, name, index = 1, args = { path: "docs.txt" }, options = {}) {
  const data = { parentCallId: rootCallId, subCallId: rootCallId + ":ptc:" + index, name, arguments: args,
    ...(options.legacy ? { callId: rootCallId } : { rootCallId }),
  };
  if (options.start !== false) x.append("tool/ptc-dispatch-start", data);
  if (options.settled !== false) x.append("tool/ptc-dispatch", { ...data, isError: options.failed ?? false, content: [block("done")] });
}

function exactTokens(controller, tokens) {
  const text = "x".repeat(4 * (tokens - controller.estimate("xxxx") + 1));
  assert.equal(controller.estimate(text), tokens);
  return text;
}

test("v1.3 pure PTC reads preserve the exact 12000-token floor and archive only above it", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 200000, cost: [2, 0.5, 8] });
  const c = x.controller(), cap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
  assert.equal(cap, 12000);
  c.latest = 90000;
  for (const name of ["read", "read_file", "view", "fs_read"]) {
    for (const over of [0, 1]) {
      const id = "pure-" + name + "-" + over;
      const outer = outerCall(x, { id, name: "run_code" });
      dispatch(x, id, name);
      const text = exactTokens(c, cap + over);
      const result = await ingress(x, id, text);
      if (!over) assert.equal(result.content, undefined, name);
      else {
        assert.match(result.content[0].text, new RegExp("shadow:ingress:" + id));
        assert.equal(loadArchive(x.session, "ingress:" + id).text, text);
      }
      outer.finish();
    }
  }
  for (const [label, options] of [["start", { settled: false }], ["settled", { start: false }], ["legacy", { legacy: true }], ["failed", { failed: true }]]) {
    const id = "evidence-" + label;
    const outer = outerCall(x, { id, name: "run_code" });
    dispatch(x, id, "read", 1, undefined, options);
    assert.equal((await ingress(x, id, exactTokens(c, cap))).content, undefined, label);
    outer.finish();
  }
});

test("extended reads require matching, successful, read-only dispatches", async t => {
  const x = await setup(t, { extendedReads: true });
  x.begin();
  x.notice({ contextWindow: 200000, cost: [2, 0.5, 8] });
  x.controller().latest = 90000;
  const medium = exactTokens(x.controller(), 4000);
  for (const [id, name, options, protect] of [
    ["ops", "ops_inspect_local_file", {}, true], ["lookup", "mcp__openviking__find", {}, true],
    ["search", "grep", {}, true], ["failed", "glob", { failed: true }, false],
    ["pending", "ops_read_pdf", { settled: false }, false], ["mixed", "grep", {}, false],
    ["unknown", "ops_read_unverified", {}, false],
  ]) {
    const outer = outerCall(x, { id, name: "run_code" });
    dispatch(x, id, name, 1, undefined, options);
    if (id === "mixed") dispatch(x, id, "write", 2);
    assert.equal(Boolean((await ingress(x, id, medium)).content), !protect, id);
    outer.finish();
  }
});

test("v1.3 mixed, empty and unrelated PTC evidence keep normal ingress pricing", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 200000, cost: [2, 0.5, 8] });
  const c = x.controller();
  c.latest = 90000;
  const medium = exactTokens(c, 4000);
  for (const mode of ["empty", "other", "mixed", "unknown"]) {
    const id = "normal-" + mode;
    const outer = outerCall(x, { id, name: "run_code" });
    if (mode === "other") dispatch(x, "unrelated", "read");
    if (mode === "mixed") {
      dispatch(x, id, "read");
      dispatch(x, id, "write", 2);
    }
    if (mode === "unknown") dispatch(x, id, "inspect");
    assert.ok((await ingress(x, id, medium)).content, mode);
    outer.finish();
  }
});

test("v1.3 ingress shares archive input grammar across native and PTC reads", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 200000 });
  const huge = "x".repeat(210000), path = join(shadowDirectory(), "archive.raw");
  assert.equal((await ingress(x, "native-vault", huge, "read", { path })).content, undefined);
  const outer = outerCall(x, { id: "ptc-vault", name: "run_code" });
  dispatch(x, "ptc-vault", "read_file", 1, { input: { file_path: path } });
  assert.equal((await ingress(x, "ptc-vault", huge)).content, undefined);
  outer.finish();
  assert.equal((await ingress(x, "shell-vault", huge, "bash", { command: `grep -n needle '${path}'` })).content, undefined);
  assert.ok((await ingress(x, "pattern-only", huge, "bash", { command: `grep -n '${path}' docs.txt` })).content);
});

test("v1.3 frozen controllers retain the full native and PTC result without creating an archive", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 200000 });
  const c = x.controller(), pending = c.pending.size;
  c.state.frozen = true;
  const huge = "x".repeat(210000);
  assert.equal((await ingress(x, "frozen-native", huge, "read", { path: "docs.txt" })).content, undefined);
  const outer = outerCall(x, { id: "frozen-ptc", name: "run_code" });
  dispatch(x, "frozen-ptc", "read");
  assert.equal((await ingress(x, "frozen-ptc", huge)).content, undefined);
  outer.finish();
  assert.equal(c.pending.size, pending);
  assert.throws(() => loadArchive(x.session, "ingress:frozen-native"));
  assert.throws(() => loadArchive(x.session, "ingress:frozen-ptc"));
});

test("latest: pagination has the same economic decision as a single read", async t => {
  const x = await setup(t, { penroPreset: "latest" });
  x.begin();
  x.notice();
  const c = x.controller();
  const target = "fold:ab43e782-d37c-4df6-a37a-e86db54479e9";
  archive(x.engine, x.agent, target, "one\ntwo\nthree\nfour", { catalog: "index" });
  const nodes = [{ id: "a", kind: "work", tokens: 5500, complete: true },
    { id: "u", kind: "user", tokens: 100, complete: true }];
  async function firstNotice(limit, preset = "latest", pressure = 30000) {
    c.policy = new PolicyController({ usableWindow: 200000, rates: [1, 1, 1], lambda: 2, preset });
    c.observe({ type: "turn/start" }, x.session);
    if (limit) {
      const lines = [];
      for (let offset = 1; offset <= 4; offset += limit) {
        const page = await x.context({ action: "read", target, offset, limit });
        assert.equal("source" in page, false);
        lines.push(...page.lines.map(row => row.text));
      }
      assert.deepEqual(lines, ["one", "two", "three", "four"]);
    }
    for (let step = 1; step <= 80; step++) {
      if (c.policy.decide(nodes, pressure).shouldNotify) return step;
    }
    return Infinity;
  }
  const none = await firstNotice(0), once = await firstNotice(4);
  assert.ok(none < once && Number.isFinite(once));
  assert.equal(await firstNotice(1), once);
  assert.equal(await firstNotice(1, "latest", 198000), 1, "urgent pressure still wins");
  await firstNotice(1, "paper-v1");
  assert.equal(c.policy.est.archiveMisses, 4, "paper baseline still counts reads independently");
  await firstNotice(1, "experimental");
  assert.equal(c.policy.est.archiveMisses, 1, "experimental still caps misses per turn");
});

test("latest: paging, directory navigation and empty searches do not inflate fold feedback", async t => {
  const x = await setup(t, { penroPreset: "latest" });
  x.begin();
  x.notice();
  const c = x.controller();
  const a = "fold:0f293a4c-5a71-4e97-8326-8d21b85dd3ab", b = "fold:0f293a4c-5a71-4e97-8326-8d21b85dd3ac";
  for (const key of [a, b]) archive(x.engine, x.agent, key, "one\ntwo\nthree\nfour", { catalog: "entry" });
  const read = (target, extra) => x.context({ action: "read", target, ...extra });
  const initialTau = c.policy.getReuseTau();
  await read(a + ":catalog#L1");
  assert.deepEqual((await read(a, { query: "absent" })).lines, []);
  await assert.rejects(read(a, { offset: 99 }));
  assert.equal(c.policy.getReuseTau(), initialTau);
  assert.equal(c.policy.est.getDoneMissRate(), 0);
  const first = await read(a, { limit: 1 });
  const tau = c.policy.getReuseTau();
  assert.ok(tau > initialTau);
  await read(a, { offset: first.nextOffset, limit: 1 });
  await read(a + "#L3-L4");
  await read(a, { query: "four" });
  assert.equal(c.policy.getReuseTau(), tau);
  assert.equal(c.policy.est.getDoneMissRate(), 1);
  assert.equal(c.state.recallCount, 6, "keep the actual number of successful reads");
  await read(b);
  assert.equal(c.state.archiveMissCount, 2);
  c.observe({ type: "turn/start" }, x.session);
  await read(a);
  assert.equal(c.state.archiveMissCount, 3, "a new user turn can reuse the same source again");
});

test("latest: a bare ingress alias never becomes a fold miss after settlement", async t => {
  const x = await setup(t, { penroPreset: "latest" });
  x.begin();
  x.notice();
  const c = x.controller(), id = "call_source|fc_a";
  const result = await ingress(x, id, "evidence\n".repeat(30000));
  const event = x.round(id, result.content[0].text);
  const read = (target, extra) => x.context({ action: "read", target, limit: 1, ...extra });
  const prior = c.policy.getOffloadPrior();
  await read(id, { query: "nonexistent" });
  assert.ok(c.pending.has("ingress:" + id));
  await read("ingress:" + id);
  const updated = c.policy.getOffloadPrior();
  assert.ok(updated > prior);
  await read(id + "#S" + event.seq + "#L2");
  await read(id + "#L3");
  assert.equal(c.policy.getOffloadPrior(), updated);
  assert.equal(c.policy.est.getDoneMissRate(), 0);
});

test("v1.3 experimental offload references evict oldest above 256 without changing recorded trials", async (t) => {
  const x = await setup(t, { penroPreset: "experimental" });
  x.begin();
  x.notice({ contextWindow: 200000 });
  const c = x.controller();
  assert.equal(c.policy.settings.preset, "experimental");
  let registered = 0;
  const register = c.policy.registerOffload.bind(c.policy);
  c.policy.registerOffload = () => { registered++; return register(); };
  c.policy.onOffloadOutcome = () => assert.fail("eviction must not reinterpret recorded offload trials");
  c.policy.registerReread = () => assert.fail("eviction must not record a reread");
  for (let i = 0; i < 260; i++) c.pending.set("ingress:seed-" + i, i);
  const huge = "x".repeat(210000);
  assert.ok((await ingress(x, "bounded-new", huge, "read", { path: "docs.txt" })).content);
  assert.equal(c.pending.size, 256);
  assert.equal(registered, 1);
  for (let i = 0; i < 5; i++) assert.equal(c.pending.has("ingress:seed-" + i), false);
  assert.equal(c.pending.keys().next().value, "ingress:seed-5");
  assert.ok(c.pending.has("ingress:seed-259"));
  assert.ok(c.pending.has("ingress:bounded-new"));
  assert.equal(loadArchive(x.session, "ingress:bounded-new").text, huge);
});

test("v1.3 successful PTC file reads observe reuse after filtering failed nested calls", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 200000 });
  const c = x.controller(), distances = [];
  c.policy.onReuseObserved = (distance, miss) => { if (!miss) distances.push(distance); };
  for (const [id, failed] of [["ptc-file-failed", true], ["ptc-file-first", false], ["ptc-file-again", false]]) {
    const outer = outerCall(x, { id, name: "run_code" });
    await x.ctx.emit("session/event", x.session, outer.event);
    dispatch(x, id, "read", 1, { path: "src/reused.txt" }, { failed });
    outer.finish();
    const result = x.session.snapshotEvents().findLast((event) => event.type === "tool/result" && event.data.message.toolCallId === id);
    await x.ctx.emit("session/event", x.session, result);
    assert.deepEqual(distances, id === "ptc-file-again" ? [1] : [], id);
  }
});

test("v1.3 failed PTC archive reads remain pending until one successful read", async (t) => {
  const x = await setup(t);
  x.begin();
  x.notice({ contextWindow: 200000 });
  const c = x.controller(), target = "ingress:archive-proof";
  assert.ok((await ingress(x, "archive-proof", "x".repeat(210000), "read", { path: "docs.txt" })).content);
  let outcomes = 0;
  const outcome = c.policy.onOffloadOutcome.bind(c.policy);
  c.policy.onOffloadOutcome = (reread) => { if (reread) outcomes++; return outcome(reread); };
  for (const [id, failed] of [["ptc-archive-failed", true], ["ptc-archive-good", false], ["ptc-archive-repeat", false]]) {
    const outer = outerCall(x, { id, name: "run_code" });
    await x.ctx.emit("session/event", x.session, outer.event);
    const args = { action: "read", target, limit: failed ? 0 : 1 };
    const extra = { rootCallId: id, callId: id + ":ptc:1", parent: {} };
    if (failed) await assert.rejects(x.context(args, extra));
    else assert.equal((await x.context(args, extra)).target, target);
    dispatch(x, id, "live_compact_context", 1, args, { failed });
    outer.finish();
    const result = x.session.snapshotEvents().findLast((event) => event.type === "tool/result" && event.data.message.toolCallId === id);
    await x.ctx.emit("session/event", x.session, result);
    assert.equal(c.pending.has(target), failed, id);
    assert.equal(outcomes, failed ? 0 : 1, id);
  }
});
