import assert from "node:assert/strict";
import test from "node:test";
import { previewBody } from "../penro-ingress.js";
import { setup } from "./helpers/hybrid.mjs";
import { hybridSettings, engineConfig } from "../settings.js";

const block = (text) => ({ type: "text", text });
async function ingress(x, callId, text, name = "bash", extra = {}) {
  const exec = { agent: x.agent, name, arguments: { command: "pwd" }, callId, signal: x.signal, ...extra.exec };
  const result = { content: [block(text)], isError: false, ...extra.result };
  return await x.tools.ctx.waterfall("tools/post-execute", exec, result, async () => ({ kind: "accept" }));
}

const TOTAL = 6600;
function logWith(entries = [], total = TOTAL) {
  const lines = Array.from({ length: total }, (_, i) => "info ok " + (i + 1));
  for (const [line, text] of entries) lines[line - 1] = text;
  return lines.join("\n");
}
function diagnosticLine(preview) {
  return /\[(first error|diagnostic) @ line (\d+)\]/.exec(preview);
}

test("mixed previews retain diff and JSON coordinates and deduplicate strong lines", async t => {
  const x = await setup(t, {mixedPreview:true, multiDiagnostics:true});
  x.begin();
  const log = logWith([[101, `DATA: {"error":"bad record","rows":[1]}`],
    [110, "diff --git a/a b/a"], [112, "@@ -5 +6 @@"], [190, "TypeError: first"],
    [200, "TypeError: first"], [300, "Error: second"]]);
  const preview = (await ingress(x,"outline",log)).content[0].text;
  assert.match(preview, /L101 JSON keys: error, rows bad record/);
  assert.match(preview, /L110 diff --git/);
  assert.match(preview, /L112 @@/);
  assert.match(preview, /strong diagnostic lines: 3/);
  assert.equal(preview.split("TypeError: first").length, 2);
  assert.match(preview, /Error: second/);
  assert.equal((await x.context({action:"read",target:"ingress:outline",offset:101,limit:1})).lines[0].text, log.split("\n")[100]);
});

test("precise preview: filenames, source code, diffs and zero counts never steal the error slot", async (t) => {
  const x = await setup(t, { precisePreview: true });
  x.begin();
  const cases = [
    ["filename-path", "docs/reports/FAILURE-VERDICT-EVIDENCE.md", "Error: database locked", /Error: database locked/],
    ["filename-bare", "FAILURE-VERDICT-EVIDENCE.md", "Error: database locked", /Error: database locked/],
    ["source", '  if (message.isError) throw new Error("boom");', "TypeError: Cannot read properties of undefined", /TypeError: Cannot read properties of undefined/],
    ["numbered-source", "316       if (!ordinaryFailure || message.isError !== true || call.ptc) return", "Error: socket hang up", /Error: socket hang up/],
    ["numbered-throw", '316:   throw new Error("example")', "Error: connection refused after retry", /Error: connection refused after retry/],
    ["numbered-const", "9:   const result = { content: [block(text)], isError: false };", "Error: timeout reached", /Error: timeout reached/],
    ["diff-line", '+  const error = new Error("example");', "Error: disk quota exceeded", /Error: disk quota exceeded/],
    ["zero-prefix", "Tests: 0 failed, 0 errors, 42 passed", "FAILED tests/test_api.py::test_login - AssertionError: assert 200 == 500", /FAILED tests\/test_api\.py/],
    ["zero-suffix-node", "ℹ fail 0", "Error: real failure below", /Error: real failure below/],
    ["zero-suffix-json", '{"error": null, "failed": 0, "ok": true}', "Error: upstream 502", /Error: upstream 502/],
  ];
  for (const [name, noise, real, expected] of cases) {
    const original = logWith([[40, noise], [6401, real]]);
    const out = await ingress(x, "noise-" + name, original);
    assert.ok(out.content, name + " expected preview");
    const preview = out.content[0].text;
    const hit = diagnosticLine(preview);
    assert.ok(hit, name + " should expose a diagnostic line");
    assert.equal(hit[1], "first error", name + " noise is skipped so real error is first");
    assert.equal(hit[2], "6401", name + " must locate the real diagnostic line");
    assert.match(preview, expected, name);
    assert.doesNotMatch(preview, /@ line 40\]/, name + " noise must not be labeled");
    const page = await x.context({ action: "read", target: "ingress:noise-" + name + "#L6401" });
    assert.equal(page.lines[0].text, real, name + " exact readback");

    const cleanOut = await ingress(x, "clean-" + name, logWith([[40, noise]]));
    assert.ok(cleanOut.content, name + " clean expected preview");
    assert.equal(diagnosticLine(cleanOut.content[0].text), null, name + " clean log must have zero false alarms");
  }
});

test("precise preview: real diagnostic families stay detectable", async (t) => {
  const x = await setup(t, { precisePreview: true });
  x.begin();
  const families = [
    ["timestamped-log", "2026-12-25T22:00:00.123Z ERROR worker crashed", /ERROR worker crashed/],
    ["timestamped-lower", "2026-12-25 22:00:00 error: database locked", /error: database locked/],
    ["bracketed", "[2026-12-25 22:00:00] [error] worker stopped", /\[error\] worker stopped/],
    ["npm-err", "npm ERR! code ENOENT", /npm ERR! code ENOENT/],
    ["npm-error", "npm error code ERESOLVE", /npm error code ERESOLVE/],
    ["pytest-summary", "FAILED tests/test_api.py::test_login - AssertionError: assert 200 == 500", /FAILED tests\/test_api\.py/],
    ["pytest-repr", "E   AssertionError: assert 200 == 500", /E   AssertionError/],
    ["typescript", "src/index.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.", /TS2322/],
    ["http", "HTTP/1.1 503 Service Unavailable", /HTTP\/1\.1 503 Service Unavailable/],
    ["traceback", "Traceback (most recent call last):", /Traceback \(most recent call last\)/],
    ["exception-type", "ValueError: invalid literal for int()", /ValueError: invalid literal/],
    ["type-error-undefined", "TypeError: undefined", /TypeError: undefined/],
    ["error-bare-null", "Error: null", /Error: null/],
    ["qualified-exception", "io.EOFError: unexpected end of stream", /io\.EOFError: unexpected/],
    ["error-null-msg", "Error: null pointer dereference", /Error: null pointer dereference/],
    ["error-zero-msg", "Error: 0 bytes written to disk", /Error: 0 bytes written/],
    ["export-failed", "export failed: permission denied", /export failed: permission denied/],
    ["delete-failed", "delete failed: HTTP 500 Internal Server Error", /delete failed: HTTP 500/],
    ["node-test-fail", "✖ test/sqlite-capacity.mjs (224.20ms)", /✖ test\/sqlite-capacity\.mjs/],
    ["fatal", "fatal: not a git repository", /fatal: not a git repository/],
    ["count-failed", "1 failed, 20 passed in 3.21s", /1 failed, 20 passed/],
  ];
  for (const [name, real, expected] of families) {
    const out = await ingress(x, "real-" + name, logWith([[6401, real]]));
    assert.ok(out.content, name + " expected preview");
    const preview = out.content[0].text;
    const hit = diagnosticLine(preview);
    assert.ok(hit, name + " should expose a diagnostic line");
    assert.equal(hit[2], "6401", name + " original line number");
    assert.match(preview, expected, name);
  }
});

test("precise preview: strong diagnostics outrank earlier prose without falsely claiming first error", async (t) => {
  const x = await setup(t, { precisePreview: true });
  x.begin();
  const out = await ingress(x, "ranked", logWith([
    [40, "Note: see error recovery docs when retries happen"],
    [6401, "Error: database unavailable"],
  ]));
  const preview = out.content[0].text;
  const hit = diagnosticLine(preview);
  assert.ok(hit, "expected strong diagnostic");
  assert.equal(hit[1], "diagnostic", "must not claim first error when earlier weak match existed");
  assert.equal(hit[2], "6401");
  assert.match(preview, /Error: database unavailable/);

  const weakOnly = await ingress(x, "weak-only", logWith([[40, "unexpected failure during sync"]]));
  const weakHit = diagnosticLine(weakOnly.content[0].text);
  assert.ok(weakHit);
  assert.equal(weakHit[1], "first error");
  assert.equal(weakHit[2], "40");
});

test("precise preview: ANSI, long lines and surrogates locate the hit without losing line numbers or verbatim text", async (t) => {
  const x = await setup(t, { precisePreview: true });
  x.begin();
  const detail = "detail-" + "z".repeat(260) + "-END_DETAIL";
  const colored = "\x1b[32mok\x1b[0m " + "😀".repeat(2000) + " \x1b[1;31mError: remote exploded " + detail + "\x1b[0m " + "😀".repeat(2000);
  const original = logWith([[40, "\x1b[33mwarning\x1b[0m"], [100, ""], [6401, colored]]);
  const out = await ingress(x, "ansi-long", original);
  assert.ok(out.content, "expected preview");
  const preview = out.content[0].text;
  const hit = diagnosticLine(preview);
  assert.ok(hit, "ANSI colored diagnostic should be found");
  assert.equal(hit[2], "6401");
  assert.match(preview, /Error: remote exploded/);
  assert.match(preview, /END_DETAIL/, "post-hit context keeps diagnostic details");
  assert.doesNotMatch(preview, /\x1b|\u001b/);
  assert.ok(preview.isWellFormed(), "clipped preview must not split surrogate pairs");
  assert.match(preview, /… .*Error: remote exploded.* …/);
  const page = await x.context({ action: "read", target: "ingress:ansi-long#L6401" });
  assert.equal(page.lines[0].text, colored, "verbatim readback keeps ANSI bytes");
  assert.equal(page.totalLines, TOTAL, "original line count preserved");
});

test("precise preview: first claim is truthful and terminal/structured formats stay intact", async (t) => {
  const x = await setup(t, { precisePreview: true });
  x.begin();
  const two = await ingress(x, "two-errors", logWith([[300, "Error: earlier failure"], [6401, "Error: later failure"]]));
  let text = two.content[0].text;
  assert.equal(diagnosticLine(text)?.[1], "first error");
  assert.equal(diagnosticLine(text)?.[2], "300");
  assert.match(text, /Error: earlier failure/);
  assert.doesNotMatch(text, /@ line 6401\]/);

  const json = await ingress(x, "json", JSON.stringify({ data: logWith([[6401, "Error: inside json"]]) }));
  text = json.content[0].text;
  assert.match(text, /JSON object keys: data/);
  assert.equal(diagnosticLine(text), null);

  const ndjson = await ingress(x, "ndjson", '{"foo":"widget"}\n'.repeat(6000));
  text = ndjson.content[0].text;
  assert.match(text, /NDJSON \(6000 records\) keys: foo/);

  const exit = await ingress(x, "exit-code", logWith([[6401, "Error: exit status test"]]), "bash", {
    result: { value: { kind: "foreground", exitCode: 2 } },
  });
  text = exit.content[0].text;
  assert.equal(diagnosticLine(text)?.[2], "6401");
  assert.ok(text.endsWith("\n[exit code: 2]"), "exit marker stays last");
  assert.equal(text.split("[exit code: 2]").length, 2, "exit marker appears once");

  const receipt = "[still running after 500ms; moved to background job pwsh-2]";
  const promoted = await ingress(x, "promoted", logWith([[6401, "Error: still working"]]) + "\n" + receipt + "\n", "pwsh", {
    result: { value: { kind: "promoted" } },
  });
  text = promoted.content[0].text;
  assert.equal(diagnosticLine(text)?.[2], "6401");
  assert.ok(text.endsWith(receipt), "job receipt stays last");
  assert.equal(text.split(receipt).length, 2, "job receipt appears once");
});

test("precise preview: except/catch handlers never steal diagnostics while real errors stay detectable", async (t) => {
  const x = await setup(t, { precisePreview: true });
  x.begin();
  const noiseCases = [
    ["py-except-bare", "    except NoCredentialsError:", "Error: real crash below", /Error: real crash below/],
    ["py-except-numbered", "120:     except (ValueError, KeyError) as error:", "ValueError: bad payload", /ValueError: bad payload/],
    ["py-except-group", "+    except* TimeoutError:", "TimeoutError: upstream hung", /TimeoutError: upstream hung/],
    ["py-except-grep", "eval/ckpt.py:120:    except botocore.exceptions.NoCredentialsError:", "RuntimeError: checkpoint missing", /RuntimeError: checkpoint missing/],
    ["py-except-json-diff", './data/sample.json:18:    "diff": "return local_filename\\n     except NoCredentialsError:\\n@@ -122,6 +123,7 @@ def run_eval"', "Error: credential scan failed", /Error: credential scan failed/],
    ["js-catch-inline", "handler: } catch (NetworkError err) { retry(); }", "TypeError: cannot read property", /TypeError: cannot read property/],
    ["java-catch-grep", "src/Api.java:42: } catch (IllegalArgumentException | IOException ex) {", "IOException: broken pipe", /IOException: broken pipe/],
    ["kt-catch-typed", "runCatching(); } catch (e: TimeoutException) { fallback() }", "TimeoutException: read timed out", /TimeoutException: read timed out/],
    ["catch-json-diff", './log.json:9:    "patch": "call()\\n    } catch (TimeoutError err) {\\n    return null"', "Error: real failure", /Error: real failure/],
  ];
  for (const [name, noise, real, expected] of noiseCases) {
    const out = await ingress(x, "handler-" + name, logWith([[40, noise], [6401, real]]));
    assert.ok(out.content, name + " expected preview");
    const preview = out.content[0].text;
    const hit = diagnosticLine(preview);
    assert.ok(hit, name + " should expose real diagnostic");
    assert.equal(hit[1], "first error", name + " handler noise skipped");
    assert.equal(hit[2], "6401", name + " must locate real diagnostic line");
    assert.match(preview, expected, name);
    assert.doesNotMatch(preview, /@ line 40\]/, name + " handler must not be labeled");

    const clean = await ingress(x, "handler-clean-" + name, logWith([[40, noise]]));
    assert.ok(clean.content, name + " clean expected preview");
    assert.equal(diagnosticLine(clean.content[0].text), null, name + " clean log must have zero false alarms");
  }

  // Same-line real error after an embedded except handler must still be detected.
  const sameLine = 'entry: "return x\\n    except NoCredentialsError:\\n" | ValueError: bad token';
  const sameOut = await ingress(x, "handler-same-line", logWith([[6401, sameLine]]));
  const sameHit = diagnosticLine(sameOut.content[0].text);
  assert.ok(sameHit, "same-line real error after except should be found");
  assert.equal(sameHit[2], "6401");
  assert.match(sameOut.content[0].text, /ValueError: bad token/);

  // Real diagnostics mentioning caught/except/catch in prose or after a closed catch(...) stay detectable.
  const mustDetect = [
    ["real-qualified-nocred", "botocore.exceptions.NoCredentialsError: Unable to locate credentials", /NoCredentialsError: Unable to locate/],
    ["real-caught-prose", "Caught IOException: connection reset by peer", /IOException: connection reset/],
    ["real-failed-to-catch", "Failed to catch error: socket closed", /error: socket closed/],
    ["real-prose-except", "All checks passed except ValueError: invalid checksum", /ValueError: invalid checksum/],
    ["real-after-closed-catch", "wrapper: catch (e) { log(); } Error: boom after catch", /Error: boom after catch/],
  ];
  for (const [name, real, expected] of mustDetect) {
    const out = await ingress(x, "keep-" + name, logWith([[6401, real]]));
    const hit = diagnosticLine(out.content[0].text);
    assert.ok(hit, name + " must stay detectable");
    assert.equal(hit[2], "6401", name + " line number");
    assert.match(out.content[0].text, expected, name);
  }
});

test("precise preview: off by default and volatile toggle ON/OFF cleanly restores exact upstream behavior", async (t) => {
  const env = { SPINE_PRECISE_PREVIEW: "1" };
  assert.equal(hybridSettings({}, {}).precisePreview, false);
  assert.equal(hybridSettings({}, env).precisePreview, true);
  assert.equal(hybridSettings({ precisePreview: { get: () => false } }, env).precisePreview, false);
  assert.equal("precisePreview" in engineConfig({ precisePreview: true }), false);

  let enabled = false;
  const x = await setup(t);
  x.engine.liveConfig = { ...x.engine.liveConfig, precisePreview: { get: () => enabled } };
  x.begin();
  const original = logWith([[40, "docs/reports/FAILURE-VERDICT-EVIDENCE.md"], [6401, "Error: database locked"]]);

  // Default OFF -> exact upstream behavior (line 40 filename hijacks [first error]).
  const off1 = await ingress(x, "toggle-off-1", original);
  assert.match(off1.content[0].text, /\[first error @ line 40\] docs\/reports\/FAILURE-VERDICT-EVIDENCE\.md/);
  assert.doesNotMatch(off1.content[0].text, /@ line 6401\]/);

  // Live toggle ON -> precise preview skips line 40 and locates line 6401.
  enabled = true;
  const on1 = await ingress(x, "toggle-on-1", original);
  assert.match(on1.content[0].text, /\[first error @ line 6401\] Error: database locked/);
  assert.doesNotMatch(on1.content[0].text, /@ line 40\]/);

  // Live toggle back to OFF -> immediately restores exact upstream preview while prior archives stay intact.
  enabled = false;
  const off2 = await ingress(x, "toggle-off-2", original);
  assert.match(off2.content[0].text, /\[first error @ line 40\] docs\/reports\/FAILURE-VERDICT-EVIDENCE\.md/);
  assert.doesNotMatch(off2.content[0].text, /@ line 6401\]/);
  for (const id of ["toggle-off-1", "toggle-on-1", "toggle-off-2"]) {
    const page = await x.context({ action: "read", target: `ingress:${id}#L6401` });
    assert.equal(page.lines[0].text, "Error: database locked");
  }
});

test("excerpt boundaries describe original UTF-16 gaps without repeating overlapping text", () => {
  const preview = (text, precisePreview = true) => previewBody(text, text.split("\n"), false, { precisePreview });
  assert.equal(preview("x".repeat(2000)), "x".repeat(2000));
  const long = "a".repeat(1499) + "😀" + "x".repeat(10000);
  assert.ok(preview(long, false).isWellFormed());
  assert.match(preview("\x1b[31m" + long + "\x1b[0m"), /omitted \[L1:C1504, L1:C9756\)/);
  const rows = Array.from({length:100}, (_,i) => String(i)).join("\r\n");
  assert.match(preview(rows), /omitted \[L30:C3, L66:C0\)/);
});

test("structured samples keep original error positions and distinguish clean records", () => {
  const rows = Array(100).fill('{"ok":true}');
  rows[20] = "";
  const show = (record, enabled = true) => {
    rows[50] = record;
    return previewBody(rows.join("\n"), rows, false, { precisePreview: enabled });
  };
  assert.match(show('{"error":"db locked"}'), /line 51\].*db locked/);
  assert.match(show('{"level":"error","message":"timeout"}'), /line 51\].*timeout/);
  assert.match(show("Error: test failed"), /line 51\].*test failed/);
  assert.doesNotMatch(show("Error: test failed"), /NDJSON/);
  const clean = show('{"error":null,"errors":[],"failed":0,"message":"ok"}');
  assert.match(clean, /sampled/);
  assert.doesNotMatch(clean, /diagnostic @/);
  assert.doesNotMatch(show('{"error":"db locked"}', false), /sampled|db locked/);
});

test("enhanced preview points back to the exact archived ANSI and emoji boundary", async t => {
  const x = await setup(t, { precisePreview: true });
  x.begin();
  const text = "\x1b[31m" + "a".repeat(479) + "😀" + "x".repeat(210000) + "\x1b[0m";
  // The 650-token cap selects the compact 480-column excerpt.
  const preview = (await ingress(x, "gap", text)).content[0].text;
  const gap = /omitted \[L1:C(\d+), L1:C(\d+)\)/.exec(preview);
  assert.ok(gap);
  assert.equal(Number(gap[2]), text.length - 564);
  const page = await x.context({ action: "read", target: "ingress:gap", offset: 1, column: Number(gap[1]) });
  assert.ok(page.lines[0].text.startsWith("😀"));
  assert.equal(page.lines[0].text, text.slice(Number(gap[1]), page.nextColumn));
});

test("adaptive preview responds once per recalled archive and respects cache prices", async t => {
  const x = await setup(t, { adaptivePreview: true });
  x.begin();
  const text = Array.from({length:500}, (_,i) => i === 200 ? "Error: important" : "x".repeat(120)).join("\n");
  const get = async id => (await ingress(x, id, text)).content[0].text;
  const first = await get("adapt-one");
  assert.match(first, /line 201\] Error: important/);
  const args = {action:"read",target:"ingress:adapt-one",offset:201,limit:1};
  await x.context(args);
  const again = await get("adapt-two");
  assert.ok(again.length > first.length);
  await x.context(args);
  assert.equal((await get("adapt-tri")).length, again.length);
  x.controller().cacheWriteMultiplier = 4;
  assert.ok((await get("adapt-exp")).length < again.length);
});

test("adaptive diagnostic receipt points at the original failure instead of a broad first page", async t => {
  const x = await setup(t, {adaptivePreview:true});
  x.begin();
  const text = logWith([[490,"Error: short read"]]);
  const result = await ingress(x, "hint", text);
  const preview = result.content[0].text;
  assert.match(preview, /"action":"read","target":"ingress:hint","offset":489,"limit":3/);
  assert.ok(!preview.includes('"limit":120'));
  const page = await x.context({action:"read",target:"ingress:hint",offset:489,limit:3});
  assert.equal(page.lines[1].text, "Error: short read");
});

test("JSON diagnostics preserve numeric lexemes, literal replacement tokens and duplicate-key safety", async t => {
  const flags = { precisePreview: true, adaptivePreview: true, multiDiagnostics: true, mixedPreview: true };
  const pad = "x".repeat(230000);
  const x = await setup(t, flags);
  x.begin();

  const cases = [
    ["num", '"failed":9007199254740993', "failed=9007199254740993"],
    ["escaped-num", '"\\u0066ailed":9007199254740993', "failed=9007199254740993"],
    ["long-num", `"failed":${"9".repeat(210)}`, null],
    ["trail", '"failed":1.50', "failed=1.50"],
    ["huge", '"failed":1e309', "failed=1e309"],
    ["tiny", '"failed":1e-400', "failed=1e-400"],
    ["frac", '"failed":0.5', "failed=0.5"],
    ["money", '"error":"got $& instead of $1 ($$ $` $\')"', "got $& instead of $1 ($$ $` $\')"],
    ["dup", '"error":"fake", "error":"real"', null],
    ["dup-esc", '"error":"fake", "\\u0065rror":"real"', null],
    ["dup-failed", '"failed":0, "failed":9007199254740993', null],
    ["dup-other", '"a":1, "a":2, "failed":9007199254740993', null],
    ["dup-nested", '"error":{"message":"fake","message":"real"},"failed":1', null],
    ["dup-errors", '"errors":[{"message":"fake","message":"real"}],"failed":1', null],
    ["dup-proto", '"__proto__":1, "__proto__":2, "error":"boom"', null],
    ["proto-ok", '"__proto__":1, "error":"boom"', "boom"],
    ["zero", '"failed":0', null],
    ["neg-zero", '"failed":-0', null],
    ["zero-frac", '"failed":0.0', null],
    ["neg", '"failed":-1', null],
    ["fallback", '"error":null, "failure":"used"', "used"],
    ["no-fallback", '"error":false, "failure":"ignored"', null],
    ["zero-error-fall", '"error":"0", "failed":9007199254740993', "failed=9007199254740993"],
  ];

  for (const [id, field, expected] of cases) {
    const arr = `[{${field},"msg":"${pad}"},{"ok":true}]`;
    const arrView = (await ingress(x, `arr-${id}`, arr)).content[0].text;
    if (expected === null) assert.doesNotMatch(arrView, /\[diagnostic @/, `array ${id}`);
    else assert.ok(arrView.includes(`[diagnostic @ index 0] ${expected}\nFirst: {`), `array ${id}: ${arrView.slice(0, 180)}`);

    const obj = `{${field},"msg":"${pad}"}`;
    const objView = (await ingress(x, `obj-${id}`, obj)).content[0].text;
    if (expected === null) assert.doesNotMatch(objView, /\[diagnostic @/, `object ${id}`);
    else assert.ok(objView.includes(`[diagnostic @ root] ${expected}\nSample: {`), `object ${id}: ${objView.slice(0, 180)}`);

    const nd = `{"ok":true}\n{${field},"msg":"${pad}"}\n{"ok":true}`;
    const ndView = (await ingress(x, `nd-${id}`, nd)).content[0].text;
    if (expected === null) assert.doesNotMatch(ndView, /\[diagnostic @/, `ndjson ${id}`);
    else assert.ok(ndView.includes(`[diagnostic @ line 2] ${expected}\nFirst: {`), `ndjson ${id}: ${ndView.slice(0, 180)}`);
  }

  const escapedKeyArr = `[{"\\u0066ailed":9007199254740993,"msg":"${pad}"},{"ok":true}]`;
  assert.ok((await ingress(x, "arr-esc-key", escapedKeyArr)).content[0].text.includes("[diagnostic @ index 0] failed=9007199254740993\nFirst: {"));

  const skipDupArr = `[{"error":"fake","error":"real"},{"failed":9007199254740993,"msg":"${pad}"}]`;
  const skipDupArrView = (await ingress(x, "arr-skip-dup", skipDupArr)).content[0].text;
  assert.doesNotMatch(skipDupArrView, /@ index 0\]/);
  assert.ok(skipDupArrView.includes("[diagnostic @ index 1] failed=9007199254740993\nFirst: {"));

  const skipDupNd = `{"ok":true}\n{"error":"fake","error":"real"}\n{"failed":9007199254740993,"msg":"${pad}"}`;
  const skipDupNdView = (await ingress(x, "nd-skip-dup", skipDupNd)).content[0].text;
  assert.doesNotMatch(skipDupNdView, /@ line 2\]/);
  assert.ok(skipDupNdView.includes("[diagnostic @ line 3] failed=9007199254740993\nFirst: {"));

  const errorsObj = `[{"errors":[{"message":"nested fail"}],"msg":"${pad}"},{"ok":true}]`;
  assert.ok((await ingress(x, "arr-errors-obj", errorsObj)).content[0].text.includes("[diagnostic @ index 0] nested fail\nFirst: {"));

  // Stock previewBody path (no estimate) also uses exact lexical diagnostics.
  assert.match(previewBody('[{"failed":9007199254740993},{"ok":true}]', [], false, { precisePreview: true }), /\[diagnostic @ index 0\] failed=9007199254740993/);
  assert.doesNotMatch(previewBody('[{"error":"fake","error":"real"}]', [], false, { precisePreview: true }), /\[diagnostic @/);

  // Disabled flags keep upstream behavior without diagnostics.
  const off = await setup(t, { precisePreview: false, adaptivePreview: false, multiDiagnostics: false, mixedPreview: false });
  off.begin();
  const offRaw = `[{"failed":9007199254740993,"msg":"${pad}"},{"ok":true}]`;
  const offView = (await ingress(off, "off-num", offRaw)).content[0].text;
  assert.doesNotMatch(offView, /\[diagnostic @/);
  assert.ok(offView.includes('First: {"failed":9007199254740993'));
});
