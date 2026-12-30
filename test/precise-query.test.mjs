import assert from "node:assert/strict";
import test from "node:test";
import { setup } from "./helpers/hybrid.mjs";
import { readArchive } from "../penro-vault.js";
import { hybridSettings, engineConfig } from "../settings.js";

const block = (text) => ({ type: "text", text });
async function ingress(x, callId, text, name = "bash", extra = {}) {
  const exec = { agent: x.agent, name, arguments: { command: "pwd" }, callId, signal: x.signal, ...extra.exec };
  const result = { content: [block(text)], isError: false, ...extra.result };
  return await x.tools.ctx.waterfall("tools/post-execute", exec, result, async () => ({ kind: "accept" }));
}

test("query details preserve Unicode columns and count literal hits within budget", async t => {
  const x = await setup(t, { queryDetails: true });
  x.begin();
  const text = "İ🙂".repeat(70000) + "A.b a.B " + "x".repeat(20000) + "A.B";
  await ingress(x, "detail", text);
  const args = {action:"read", target:"ingress:detail", query:"a.b"};
  assert.equal((await x.context(args)).pageHits, 0);
  const page = await x.context({...args, ignoreCase:true});
  assert.equal(page.pageHits, 2);
  assert.equal(page.nextMatchColumn, text.lastIndexOf("A.B"));
  assert.equal(page.lines[0].column + page.lines[0].text.indexOf("A.b"), text.indexOf("A.b"));
  assert.ok(x.controller().estimate(JSON.stringify(page)) <= 3900);
  const next = await x.context({...args, ignoreCase:true, column:page.nextMatchColumn});
  assert.equal(next.pageHits, 1);
  assert.equal(next.nextMatchColumn, null);
  assert.throws(() => readArchive(x.session, {...args, ignoreCase:true}, s => s.length), /queryDetails/);
});

test("precise query: a hit after 220k characters is visible on the first page without changing plain reads", async (t) => {
  const x = await setup(t, { preciseQuery: true });
  x.begin();
  const prefix = "a".repeat(220000);
  const tail = "🙂b".repeat(9000);
  const line = prefix + "NEEDLE" + tail;
  assert.ok((await ingress(x, "late", line)).content);
  const hit = line.indexOf("NEEDLE");
  const target = "ingress:late";

  const page = await x.context({ action: "read", target, query: "NEEDLE" });
  assert.equal(page.totalLines, 1);
  assert.equal(page.lines.length, 1);
  const [row] = page.lines;
  assert.equal(row.line, 1);
  assert.ok(Number.isSafeInteger(row.column) && row.column >= 0 && row.column <= hit);
  assert.ok(row.text.includes("NEEDLE"), "first query page must show the keyword");
  assert.equal(row.column + row.text.indexOf("NEEDLE"), hit);
  assert.equal(line.slice(row.column, row.column + row.text.length), row.text);
  assert.ok(row.text.isWellFormed());
  assert.ok(x.controller().estimate(JSON.stringify(page)) <= 3900);

  const chunks = [row.text];
  let offset = page.nextOffset,
    column = page.nextColumn,
    prior = row;
  let guard = 0;
  while (offset != null) {
    assert.ok(column > 0, "a partial line must publish nextColumn");
    assert.equal(offset, prior.line, "continuation revisits the same original line");
    const next = await x.context({ action: "read", target, query: "NEEDLE", offset, column });
    assert.equal(next.lines.length, 1);
    const [continued] = next.lines;
    assert.equal(continued.line, prior.line);
    assert.equal(continued.column, prior.column + prior.text.length);
    assert.ok(continued.column > prior.column, "pagination must advance");
    assert.ok(continued.text.isWellFormed());
    assert.equal(line.slice(continued.column, continued.column + continued.text.length), continued.text);
    chunks.push(continued.text);
    prior = continued;
    offset = next.nextOffset;
    column = next.nextColumn;
    assert.ok(++guard < 30, "pagination must not loop");
  }
  assert.equal(chunks.join(""), line.slice(row.column));
  assert.equal(chunks.join("").split("NEEDLE").length - 1, 1);

  // No query, explicit column and full original readback keep their old shape.
  const plain = await x.context({ action: "read", target });
  assert.equal(plain.lines.length, 1);
  assert.equal("column" in plain.lines[0], false);
  assert.equal(plain.lines[0].text, line.slice(0, plain.lines[0].text.length));
  const plainChunks = [plain.lines[0]];
  let nextOffset = plain.nextOffset,
    nextColumn = plain.nextColumn;
  guard = 0;
  while (nextOffset != null) {
    const more = await x.context({ action: "read", target, offset: nextOffset, column: nextColumn });
    assert.equal("column" in more.lines[0], false);
    plainChunks.push(more.lines[0]);
    nextOffset = more.nextOffset;
    nextColumn = more.nextColumn;
    assert.ok(++guard < 60, "plain pagination must not loop");
  }
  assert.equal(plainChunks.map((r) => r.text).join(""), line);
  const at = line.length - 18;
  await assert.rejects(x.context({ action: "read", target, column: at + 1 }), /unavailable/);
  const explicit = await x.context({ action: "read", target, column: at });
  assert.equal(explicit.lines[0].text, line.slice(at));
  assert.equal("column" in explicit.lines[0], false);
  assert.equal(explicit.nextOffset, null);
  const emptyQuery = await x.context({ action: "read", target, query: "" });
  assert.equal("column" in emptyQuery.lines[0], false);
  assert.equal(emptyQuery.lines[0].text, plain.lines[0].text);
  const atEnd = await x.context({ action: "read", target, query: "NEEDLE", column: line.length });
  assert.equal(atEnd.lines[0].text, "");
  assert.equal(atEnd.nextOffset, null);
});

test("precise query: multi-line, duplicate hits, misses and line-to-line continuation paginate cleanly", async (t) => {
  const x = await setup(t, { preciseQuery: true });
  x.begin();
  const pad = " ordinary padding".repeat(4000);
  const lines = [
    "ordinary one" + pad,
    "prefix " + "x".repeat(400) + " needle alpha",
    "needle duplicate text",
    "ordinary two" + pad,
    "needle duplicate text",
    "needle last",
    "ordinary three" + pad,
  ];
  const text = lines.join("\n");
  assert.ok((await ingress(x, "many", text)).content);
  const target = "ingress:many";
  const expected = lines.flatMap((l, i) => (l.includes("needle") ? [i + 1] : []));
  const seenLines = [];
  const pages = [];
  let cursor = { offset: 1 };
  let guard = 0;
  for (;;) {
    const page = await x.context({ action: "read", target, query: "needle", limit: 2, ...cursor });
    pages.push(page);
    assert.ok(page.lines.length > 0, "pages must not be empty");
    for (const row of page.lines) {
      assert.ok(row.column >= 0 && Number.isSafeInteger(row.column));
      assert.ok(row.text.includes("needle"), "every fresh match shows its keyword");
      assert.equal(lines[row.line - 1].slice(row.column, row.column + row.text.length), row.text);
      if (seenLines.at(-1) !== row.line) seenLines.push(row.line);
    }
    if (page.nextOffset == null) break;
    cursor = { offset: page.nextOffset, ...(page.nextColumn != null && { column: page.nextColumn }) };
    assert.ok(++guard < 20, "pagination must not loop");
  }
  assert.deepEqual(seenLines, expected);
  assert.equal(pages.length, 2);
  const duplicateRows = pages.flatMap((p) => p.lines).filter((r) => r.text.includes("duplicate"));
  assert.equal(duplicateRows.length, 2);
  assert.notEqual(duplicateRows[0].line, duplicateRows[1].line);

  const miss = await x.context({ action: "read", target, query: "not-present" });
  assert.deepEqual(miss.lines, []);
  assert.equal(miss.nextOffset, null);
  assert.equal(miss.totalLines, lines.length);

  // Long line 1 finishing continuation advances directly to anchored hit on line 2.
  const twoLong = ["a".repeat(20000) + "MARK" + "b".repeat(12000), "c".repeat(20000) + "MARK" + "d".repeat(50)].join("\n");
  assert.ok((await ingress(x, "twolong", twoLong)).content);
  let c = { offset: 1 };
  const seenTwo = [];
  guard = 0;
  for (;;) {
    const p = await x.context({ action: "read", target: "ingress:twolong", query: "MARK", ...c });
    for (const r of p.lines) seenTwo.push({ line: r.line, column: r.column, hasMark: r.text.includes("MARK") });
    if (p.nextOffset == null) break;
    c = { offset: p.nextOffset, ...(p.nextColumn != null && { column: p.nextColumn }) };
    assert.ok(++guard < 20);
  }
  assert.ok(seenTwo.some((r) => r.line === 1 && r.hasMark && r.column > 19000));
  assert.ok(seenTwo.some((r) => r.line === 2 && r.hasMark && r.column > 19000));
});

test("precise query: surrogate boundaries survive anchored hits, mid-pair column and repeated hits on one line", async (t) => {
  const x = await setup(t, { preciseQuery: true });
  x.begin();
  // Odd prefix puts hit - 256 right on a low surrogate.
  const prefix = "ab" + "😀".repeat(110000) + "c";
  const line = prefix + "NEEDLE" + "x".repeat(20000) + "NEEDLE" + "😀".repeat(1000);
  assert.ok((await ingress(x, "unicode", line)).content);
  const target = "ingress:unicode";
  const hit = line.indexOf("NEEDLE");
  const page = await x.context({ action: "read", target, query: "NEEDLE" });
  const [row] = page.lines;
  assert.equal(row.line, 1);
  assert.ok(row.column <= hit && row.column >= 0);
  assert.ok(row.text.isWellFormed());
  assert.ok(row.text.includes("NEEDLE"));
  assert.equal(line.slice(row.column, row.column + row.text.length), row.text);
  assert.ok(x.controller().estimate(JSON.stringify(page)) <= 3900);
  const chunks = [row.text];
  let offset = page.nextOffset,
    column = page.nextColumn,
    prior = row,
    guard = 0;
  while (offset != null) {
    assert.equal(offset, prior.line);
    const next = await x.context({ action: "read", target, query: "NEEDLE", offset, column });
    const [continued] = next.lines;
    assert.ok(continued.text.isWellFormed(), "every page is well formed");
    assert.equal(continued.column, prior.column + prior.text.length);
    assert.ok(continued.column > prior.column);
    assert.equal(line.slice(continued.column, continued.column + continued.text.length), continued.text);
    chunks.push(continued.text);
    prior = continued;
    offset = next.nextOffset;
    column = next.nextColumn;
    assert.ok(++guard < 30);
  }
  const joined = chunks.join("");
  assert.equal(joined, line.slice(row.column));
  assert.equal(joined.split("NEEDLE").length - 1, 2, "both repeated hits remain readable");

  // Explicit column landing on a low surrogate snaps cleanly to the pair start.
  const midPair = await x.context({ action: "read", target, query: "NEEDLE", offset: 1, column: hit - 256 });
  assert.equal(midPair.lines[0].column, hit - 257);
  assert.ok(midPair.lines[0].text.isWellFormed());
  assert.ok(midPair.lines[0].text.includes("NEEDLE"));

  // Tight budget with emoji context never splits a surrogate pair during left-shift or right-trim.
  const emojiBudget = "😀".repeat(150) + "BUDGET_TOKEN" + "😀".repeat(15000);
  assert.ok((await ingress(x, "emojibudget", emojiBudget)).content);
  const tight = (s) => s.length * 12;
  const ep = readArchive(x.session, { target: "ingress:emojibudget", query: "BUDGET_TOKEN" }, tight, undefined, { preciseQuery: true });
  assert.equal(ep.lines.length, 1);
  assert.ok(ep.lines[0].text.isWellFormed());
  assert.ok(ep.lines[0].text.includes("BUDGET_TOKEN"));
  assert.equal(emojiBudget.slice(ep.lines[0].column, ep.lines[0].column + ep.lines[0].text.length), ep.lines[0].text);
});

test("precise query: tight estimator budgets preserve keyword and omit empty continuation at line end", async (t) => {
  const x = await setup(t, { preciseQuery: true });
  x.begin();
  const single = "p".repeat(300) + "BUDGET_TOKEN" + "q".repeat(50000);
  assert.ok((await ingress(x, "tight", single)).content);
  const session = x.session;
  // Truly tight budget: 3900 / 12 = 325 JSON characters max (forces left-context shift).
  const tight = (s) => s.length * 12;
  const page = readArchive(session, { target: "ingress:tight", query: "BUDGET_TOKEN" }, tight, undefined, { preciseQuery: true });
  assert.equal(page.lines.length, 1);
  const [row] = page.lines;
  assert.ok(row.text.includes("BUDGET_TOKEN"), "tight budget keeps keyword visible");
  assert.ok(row.column > 44, "left context trimmed to fit budget");
  assert.ok(tight(JSON.stringify(page)) <= 3900);
  assert.equal(single.slice(row.column, row.column + row.text.length), row.text);
  assert.equal(row.column + row.text.indexOf("BUDGET_TOKEN"), single.indexOf("BUDGET_TOKEN"));
  assert.equal(page.nextOffset, 1);
  assert.equal(page.nextColumn, row.column + row.text.length);

  // When left-context shift makes the slice reach the exact end of line, do not emit an empty continuation.
  const shortTail = "p".repeat(300) + "BUDGET_TOKEN" + "q".repeat(30);
  assert.ok((await ingress(x, "tight-end", shortTail + "\n" + "z".repeat(40000))).content);
  const endPage = readArchive(session, { target: "ingress:tight-end", query: "BUDGET_TOKEN" }, tight, undefined, { preciseQuery: true });
  assert.equal(endPage.lines.length, 1);
  assert.ok(endPage.lines[0].text.includes("BUDGET_TOKEN"));
  assert.equal(endPage.lines[0].column + endPage.lines[0].text.length, shortTail.length);
  assert.equal(endPage.nextOffset, null);
  assert.equal(endPage.nextColumn, undefined);

  const lines = Array.from({ length: 90 }, (_, i) =>
    "line " + String(i + 1).padStart(3, "0") + " " + "w".repeat(500) + " BUDGET_TOKEN",
  );
  assert.ok((await ingress(x, "budgetmany", lines.join("\n"))).content);
  const countBudget = (s) => s.length;
  const collected = [];
  let offset = 1,
    column = 0,
    guard = 0;
  for (;;) {
    const current = readArchive(session, { target: "ingress:budgetmany", query: "BUDGET_TOKEN", offset, ...(column ? { column } : {}) }, countBudget, undefined, { preciseQuery: true });
    assert.ok(countBudget(JSON.stringify(current)) <= 3900, "each page respects the estimator budget");
    assert.ok(current.lines.length > 0);
    for (const r of current.lines) {
      assert.ok(r.text.includes("BUDGET_TOKEN"));
      assert.equal(lines[r.line - 1].slice(r.column, r.column + r.text.length), r.text);
      if (collected.at(-1) !== r.line) collected.push(r.line);
    }
    if (current.nextOffset == null) break;
    assert.ok(current.nextOffset > offset || current.nextColumn > column, "cursor must advance");
    offset = current.nextOffset;
    column = current.nextColumn ?? 0;
    assert.ok(++guard < 60, "pagination must not loop");
  }
  assert.deepEqual(collected, lines.map((_, i) => i + 1));
});

test("combined preview and query locate diagnostics and late keywords in one archived output", async (t) => {
  const x = await setup(t, { precisePreview: true, preciseQuery: true });
  x.begin();
  const needle = "证据🧪 端口不一致";
  const row = "x".repeat(220000) + needle + "y".repeat(20000);
  const lines = [
    "FAILURE-VERDICT-EVIDENCE.md",
    ...Array(80).fill("ok"),
    row,
    "src/app.ts(12,9): error TS2322: type mismatch",
    ...Array(80).fill("ok"),
  ];
  const out = await ingress(x, "combined", lines.join("\n"), "bash", {
    result: { value: { kind: "foreground", exitCode: 1 } },
  });
  const preview = out.content[0].text;
  assert.ok(preview.includes("TS2322"), "preview highlights real TypeScript error");
  assert.ok(!preview.includes("@ line 1]"), "filename noise is not labeled");
  assert.ok(preview.trimEnd().endsWith("[exit code: 1]"), "exit code preserved last");

  const read = (args) => x.context({ action: "read", target: "ingress:combined", ...args });
  const page = await read({ query: needle });
  assert.equal(page.lines[0].line, 82);
  assert.ok(page.lines[0].text.includes(needle), "first query page shows late CJK+emoji keyword");
  assert.equal(row.slice(page.lines[0].column, page.lines[0].column + page.lines[0].text.length), page.lines[0].text);

  let actual = "";
  let cursor = { offset: 82 };
  for (let i = 0; i < 100; i++) {
    const p = await read({ ...cursor, limit: 1 });
    actual += p.lines[0].text;
    if (p.nextOffset !== 82) break;
    cursor = { offset: p.nextOffset, column: p.nextColumn };
  }
  assert.equal(actual, row, "lossless full-line readback");
});

test("precise query: off by default and volatile toggle ON/OFF cleanly restores upstream pagination on the same archive", async (t) => {
  const env = { SPINE_PRECISE_QUERY: "1" };
  assert.equal(hybridSettings({}, {}).preciseQuery, false);
  assert.equal(hybridSettings({}, env).preciseQuery, true);
  assert.equal(hybridSettings({ preciseQuery: { get: () => false } }, env).preciseQuery, false);
  assert.equal("preciseQuery" in engineConfig({ preciseQuery: true }), false);

  let enabled = false;
  const x = await setup(t);
  x.engine.liveConfig = { ...x.engine.liveConfig, preciseQuery: { get: () => enabled } };
  x.begin();
  const line = "a".repeat(220000) + "NEEDLE" + "b".repeat(4000);
  assert.ok((await ingress(x, "toggle-q", line)).content);
  const target = "ingress:toggle-q";

  // Default OFF -> upstream column-0 slice without row.column.
  const off1 = await x.context({ action: "read", target, query: "NEEDLE" });
  assert.equal("column" in off1.lines[0], false);
  assert.equal(off1.lines[0].text.includes("NEEDLE"), false);
  assert.equal(off1.nextOffset, 1);
  assert.ok(off1.nextColumn > 0);

  // Live toggle ON on the same already-archived entry -> anchored first-page hit.
  enabled = true;
  const on1 = await x.context({ action: "read", target, query: "NEEDLE" });
  assert.ok(on1.lines[0].text.includes("NEEDLE"));
  assert.equal(on1.lines[0].column + on1.lines[0].text.indexOf("NEEDLE"), 220000);

  // Live toggle back to OFF -> immediately reverts to exact upstream shape.
  enabled = false;
  const off2 = await x.context({ action: "read", target, query: "NEEDLE" });
  assert.deepEqual(off2, off1);
});

test("final cursor counts against the budget on ordinary and precise pages", async t => {
  const x = await setup(t);
  x.begin();
  await ingress(x, "axxxx", Array(15000).fill("example short line").join("\n"));
  const meter = x.controller().estimate;
  for (const preciseQuery of [false, true]) {
    const args = { target: "ingress:axxxx", offset: 10000, limit: 360 };
    const page = readArchive(x.session, args, meter, undefined, undefined, { preciseQuery });
    assert.ok(meter(JSON.stringify(page)) <= 3900);
    assert.ok(page.lines.length >= 359);
    assert.equal(page.nextOffset, page.lines.at(-1).line + 1);
    const next = await x.context({ ...args, action: "read", offset: page.nextOffset });
    assert.equal(next.lines[0].line, page.nextOffset);
  }
});

test("column cursor overhead never breaks a continuous original or an anchored match", async t => {
  const x = await setup(t);
  x.begin();
  const text = "a".repeat(65000) + "MATCH" + "😀".repeat(30000);
  await ingress(x, "cursor-long", text);
  const target = "ingress:cursor-long";
  const meter = s => s.includes('"nextColumn"') ? s.length + 1800 : s.length;
  for (const preciseQuery of [false, true]) {
    const page = readArchive(x.session, {target}, meter, undefined, undefined, {preciseQuery});
    assert.ok(meter(JSON.stringify(page)) <= 3900);
    assert.ok(page.nextColumn > 0);
    assert.equal(page.lines[0].text, text.slice(0, page.nextColumn));
  }
  const match = readArchive(x.session, {target, query: "MATCH"}, meter, undefined, undefined, {preciseQuery:true});
  assert.ok(meter(JSON.stringify(match)) <= 3900);
  assert.ok(match.lines[0].text.includes("MATCH"));
  assert.equal(match.nextColumn, match.lines[0].column + match.lines[0].text.length);
});

test("plain pages retain absolute offsets, CRLF and a trailing empty line in large archives", async t => {
  const x = await setup(t);
  x.begin();
  const text = "line\r\n".repeat(50000) + "末行😀\n";
  await ingress(x, "range", text);
  const target = "ingress:range";
  for (const preciseQuery of [false, true]) {
    const read = args => readArchive(x.session, {target, ...args}, x.controller().estimate, undefined, undefined, {preciseQuery});
    const first = read({offset:50000, limit:1});
    assert.equal(first.totalLines, 50002);
    assert.deepEqual(first.lines, [{line:50000, text:"line\r"}]);
    assert.equal(first.nextOffset, 50001);
    const last = read({offset:first.nextOffset});
    assert.deepEqual(last.lines, [{line:50001, text:"末行😀"}, {line:50002, text:""}]);
    assert.equal(last.nextOffset, null);
    assert.throws(() => read({offset:50003}));
  }
});

test("ordinary short rows use a bounded number of full-page estimates without shrinking results", async t => {
  const x = await setup(t);
  x.begin();
  await ingress(x, "many-short", Array(5000).fill("example short line").join("\n"));
  const target = "ingress:many-short";
  for (const limit of [160, 500]) {
    let calls = 0;
    const meter = s => { calls++; return Math.ceil(s.length / 4); };
    const page = readArchive(x.session, {target, limit}, meter);
    assert.ok(page.lines.length >= Math.min(limit, 350));
    assert.equal(page.nextOffset, page.lines.length + 1);
    assert.ok(JSON.stringify(page).length <= 15600);
    assert.ok(calls < 16, `estimates: ${calls}`);
  }
});
