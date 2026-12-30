import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// Literal package imports freeze every named/default export on every public
// subpath in 88f7563. Relative imports would miss package export-map failures.
import { DEFAULTS } from "../settings.js";
import Entry, { preflightConfig } from "dsh-live-compact";
import Engine, {
  BIG_GATE, freshShadowFile, isCheckpoint, planMessages, saveShadow,
  saveShadowImpl, spineCheckpointSource,
} from "dsh-live-compact/engine";
import Gate, {
  GATE_SERVICE, PRESET_ENGINE_CONFIG, packageLoadable, rewritePresetConfig,
} from "dsh-live-compact/gate";
import { searchShadow } from "dsh-live-compact/shadow-search";

test("88f7563 public subpaths and named imports remain compatible", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  for (const [subpath, target] of Object.entries({
    "./penro": "./penro-policy.js", ".": "./shell.js", "./engine": "./index.js", "./gate": "./gate.js",
    "./shadow-search": "./shadow-search.js", "./package.json": "./package.json",
  })) assert.equal(pkg.exports[subpath], target, subpath);
  for (const value of [Entry, preflightConfig, Engine, freshShadowFile, isCheckpoint,
    planMessages, saveShadow, saveShadowImpl, spineCheckpointSource, Gate,
    packageLoadable, rewritePresetConfig, searchShadow]) assert.equal(typeof value, "function");
  assert.equal(BIG_GATE, DEFAULTS.bigGate);
  assert.equal(GATE_SERVICE, "liveCompactPresetGate");
  assert.equal(typeof PRESET_ENGINE_CONFIG, "object");
  assert.equal(saveShadow, saveShadowImpl);
});

test("the plugin icon resolves to the packaged square SVG", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  assert.equal(pkg.icon, "./icon.svg");
  assert.equal(pkg.exports["./icon"], pkg.icon);
  assert.ok(pkg.files.includes("icon.svg"));
  const asset = new URL(import.meta.resolve("dsh-live-compact/icon"));
  assert.equal(asset.href, new URL("../icon.svg", import.meta.url).href);
  const svg = readFileSync(asset, "utf8");
  assert.ok(Buffer.byteLength(svg) <= 4096);
  assert.match(svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*viewBox="0 0 24 24"[^>]*>[\s\S]*<path\b[\s\S]*<\/svg>\s*$/);
});

test("every public module imports, including the host client bundle", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  const previous = globalThis.window;
  const bundles = [];
  // No browser or UI: the client registers an inert factory with its host.
  globalThis.window = { __ModuleLoader__: { load: (bundle) => bundles.push(bundle) } };
  try {
    for (const subpath of Object.keys(pkg.exports)) {
      if (subpath === "./icon") continue; // Static asset resolved above.
      const specifier = pkg.name + (subpath === "." ? "" : subpath.slice(1));
      if (subpath.startsWith("./locale/")) continue; // Locale JSON resources are read via readPluginMeta, not code imports.
      if (subpath === "./package.json") await import(specifier, { with: { type: "json" } });
      else await import(specifier);
    }
    assert.equal(pkg.exports["./client"], "./client.js");
    assert.equal(bundles.length, 1);
    assert.equal(bundles[0].id, pkg.name);
    assert.equal(typeof bundles[0].factory, "function");
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test("the packed client includes the current composer dock in its single factory", () => {
  const source = readFileSync(new URL("../client/live-compact-dock.js", import.meta.url), "utf8");
  const bundle = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const expected = source.trimEnd().split(/\r?\n/).map(line => line ? "    " + line : "").join("\n");
  assert.ok(bundle.replace(/\r\n/g, "\n").includes(expected));
  assert.match(bundle, /const scope = ctx\.configForms\.get\(NS\);\s*registerLiveCompactPill\(ctx, require, scope\);/);
});
