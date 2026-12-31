import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { agentLoopMarkers, entryOf, rootContext } from "../adapter.js";

const entryKey = Symbol.for("cordis.entry");
const rootKey = Symbol.for("cordis.root");
const deny = (fields) => new Proxy(fields, {
  get(target, key, receiver) {
    if (typeof key === "string" && !(key in target)) throw new Error(`unavailable Cordis string property ${key}`);
    return Reflect.get(target, key, receiver);
  },
});

test("entry lookup prefers the legacy location", () => {
  const legacy = {};
  assert.equal(entryOf({ entry: legacy, ctx: { [entryKey]: {} } }), legacy);
});

test("entry lookup uses the loader symbol when the string property throws", () => {
  const entry = {};
  const root = {};
  const ctx = deny({ [entryKey]: entry, [rootKey]: root });
  const fiber = deny({ ctx });
  assert.throws(() => fiber.entry, /unavailable Cordis/);
  assert.equal(entryOf(fiber), entry);
  assert.equal(entryOf(deny({ parent: ctx })), entry);
  assert.equal(rootContext(ctx), root);
});

test("entry lookup returns undefined when no loader entry can be identified", () => {
  assert.equal(entryOf(deny({ ctx: deny({}), parent: deny({}) })), undefined);
});

function writePackage(root, name, source, dual = false) {
  const directory = join(root, "node_modules", "@deepseek-ai", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({
    name: `@deepseek-ai/${name}`,
    type: "module",
    exports: { ".": dual ? { import: "./index.js", require: "./require.cjs" } : { import: "./index.js" } },
  }));
  writeFileSync(join(directory, "index.js"), source);
  if (dual) writeFileSync(join(directory, "require.cjs"), 'exports.source = "wrong-require-export";');
}

function desktopFixture(t, layout = "official") {
  const root = mkdtempSync(join(tmpdir(), "spine-desktop-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profiles", "desktop");
  const plugin = join(profile, "node_modules", "dsh-live-compact");
  const adapter = join(plugin, "adapter.mjs");
  const resources = join(root, "resources");
  const bundled = layout === "flat"
    ? join(resources, "app.asar")
    : layout === "unpacked-official"
      ? join(resources, "app", "dsh")
      : layout === "unpacked-flat"
        ? join(resources, "app")
        : join(resources, "app.asar", "dsh");
  mkdirSync(plugin, { recursive: true });
  copyFileSync(new URL("../adapter.js", import.meta.url), adapter);
  const names = ["dsh-compaction-basic", "dsh-compaction", "dsh-llm", "schemastery"];
  if (layout !== "empty") {
    for (const name of names) writePackage(bundled, name, `export const source = "host:${name}";`, name !== "dsh-compaction");
    writeFileSync(join(bundled, "package.json"), "{}");
  }
  const host = join(bundled, "host.mjs");
  if (layout !== "empty") {
    writeFileSync(host, `export const modules = await Promise.all(${JSON.stringify(names.map(name => "@deepseek-ai/" + name))}.map(name => import(name)));`);
  }
  function probe(source, electron = true) {
    const electronVersion = electron
      ? 'Object.defineProperty(process.versions, "electron", { value: "44.7.0" });'
      : "";
    const script = `
      ${electronVersion}
      process.resourcesPath = ${JSON.stringify(resources)};
      const adapter = await import(${JSON.stringify(pathToFileURL(adapter).href)});
      const host = () => import(${JSON.stringify(pathToFileURL(host).href)});
      process.stdout.write(JSON.stringify(await (async () => { ${source} })()));
    `;
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script],
      { cwd: root, encoding: "utf8" }));
  }
  return { root, resources, profile, bundled, probe };
}

test("unavailable or partial host markers never mix two identities", t => {
  const { profile, bundled } = desktopFixture(t, "empty");
  writePackage(bundled, "dsh-llm", "export const isAgentLoopRequest = () => true;");
  const manifestPath = join(bundled, "package.json");
  writeFileSync(manifestPath, "{}");
  const fallback = { isAgentLoopRequest: () => false, markAgentLoopRequest: request => request };
  const warnings = [];
  const logger = { warn: line => warnings.push(line) };
  const resolve = packages => agentLoopMarkers(packages, fallback, logger);
  assert.equal(resolve(undefined), fallback);
  assert.equal(resolve({ resolution: { profileDir: profile }, packageOf: () => undefined }), fallback);
  assert.equal(warnings.length, 0);
  assert.equal(resolve({ resolution: { profileDir: profile }, packageOf: () => ({ manifestPath }) }), fallback);
  assert.equal(resolve({ resolution: { profileDir: profile }, packageOf() { throw Error("lookup failed"); } }), fallback);
  assert.equal(warnings.length, 2);
});

test("Desktop can load the host's ESM packages when the profile has no peers", (t) => {
  const { probe } = desktopFixture(t);
  assert.deepEqual(probe(`
    const modules = await Promise.all([adapter.loadBase(), adapter.loadCompaction(), adapter.loadLlm(), adapter.loadSchema()]);
    const expected = (await host()).modules;
    return modules.map((module,index) => module === expected[index] && module.source);
  `), ["host:dsh-compaction-basic", "host:dsh-compaction", "host:dsh-llm", "host:schemastery"]);
});

test("Desktop retains host identity with profile peers present and surfaces host child errors", (t) => {
  const { profile, bundled, probe } = desktopFixture(t);
  writePackage(profile, "dsh-llm", 'export const source = "profile";');
  assert.ok(probe("return (await adapter.loadLlm()) === (await host()).modules[2];"));
  assert.equal(probe("return (await adapter.loadLlm()).source;", false), "profile");
  writePackage(profile, "dsh-compaction", 'export const source = "profile";');
  writePackage(bundled, "dsh-compaction", 'import "@deepseek-ai/spine-test-missing-child";');
  assert.match(probe(`
    try { await adapter.loadCompaction(); } catch (error) { return error.message; }
    return "";
  `), /spine-test-missing-child/);
  assert.equal(probe(`
    try { await adapter.loadBase(); } catch (error) { return error.code; }
    return "";
  `, false), "ERR_MODULE_NOT_FOUND");
});

test("Desktop falls back to flat app.asar root manifest when dsh/ is absent and stock engine is bundled (#83)", (t) => {
  const { resources, profile, probe } = desktopFixture(t, "flat");
  writePackage(profile, "dsh-llm", 'export const source = "profile";');
  assert.equal(probe("return adapter.desktopRuntimeManifest();"), join(resources, "app.asar", "package.json"));
  assert.deepEqual(probe(`
    const modules = await Promise.all([adapter.loadBase(), adapter.loadCompaction(), adapter.loadLlm(), adapter.loadSchema()]);
    const expected = (await host()).modules;
    return modules.map((module, index) => module === expected[index] && module.source);
  `), ["host:dsh-compaction-basic", "host:dsh-compaction", "host:dsh-llm", "host:schemastery"]);
});

test("pressure accounting follows the same desktop Basic peer as the engine", (t) => {
  const { bundled, profile, probe } = desktopFixture(t);
  const manifest = (root, version) => {
    const dir = join(root, "node_modules", "@deepseek-ai", "dsh-compaction-basic");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      type: "module", version, exports: { ".": "./index.js", "./package.json": "./package.json" },
    }));
  };
  manifest(profile, "0.4.0-alpha.1");
  manifest(bundled, "0.4.0-rc.1");
  const check = "return adapter.usesWindowPressure();";
  assert.equal(probe(check), true);
  assert.equal(probe(check, false), false);
  for (const version of ["0.4.0", "0.4.1-alpha.1", "0.4.1-alpha.2", "0.4.1", "0.4.2-alpha.1",
    "0.4.2", "0.4.10-beta.1", "0.4.12-rc.2+build.1"]) {
    manifest(bundled, version);
    assert.equal(probe(check), true, version);
  }
  for (const version of ["0.3.0", "0.4.0-rc.0", "0.5.0-alpha.1", "0.5.0"]) {
    manifest(bundled, version);
    assert.equal(probe(check), false, version);
  }
  manifest(profile, "0.4.0-rc.1");
  manifest(bundled, "0.4.0-alpha.1");
  assert.equal(probe(check), false);
  assert.equal(probe(check, false), true);
});

test("Desktop prefers official app.asar/dsh/package.json when both layouts exist (#83)", (t) => {
  const { resources, probe } = desktopFixture(t, "official");
  const asar = join(resources, "app.asar");
  writeFileSync(join(asar, "package.json"), "{}");
  writePackage(asar, "dsh-compaction-basic", 'export const source = "flat:wrong";', true);
  assert.equal(probe("return adapter.desktopRuntimeManifest();"), join(asar, "dsh", "package.json"));
  assert.equal(probe("return (await adapter.loadBase()).source;"), "host:dsh-compaction-basic");
});

test("Desktop ignores flat app.asar without bundled stock engine and non-file manifests, falling back to profile (#83)", (t) => {
  const { resources, profile, probe } = desktopFixture(t, "empty");
  const asar = join(resources, "app.asar");
  mkdirSync(join(asar, "dsh", "package.json"), { recursive: true });
  writeFileSync(join(asar, "package.json"), "{}");
  writePackage(profile, "dsh-compaction-basic", 'export const source = "profile:fallback";', true);
  assert.equal(probe("return adapter.desktopRuntimeManifest() ?? null;"), null);
  assert.equal(probe("return (await adapter.loadBase()).source;"), "profile:fallback");
  rmSync(join(profile, "node_modules", "@deepseek-ai", "dsh-compaction-basic"), { recursive: true, force: true });
  assert.equal(probe(`
    try { await adapter.loadBase(); return ""; } catch (error) { return error.code; }
  `), "ERR_MODULE_NOT_FOUND");
});

test("a failed engine import is visible before the loader constructs the shell", () => {
  const shell = new URL("../shell.js", import.meta.url);
  const source = `const result = await import(${JSON.stringify(shell.href)}); console.log(typeof result.default)`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8",
    env: { ...process.env, SPINE_ENGINE_FAIL: "import" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function");
  assert.match(result.stderr, /spine: 引擎模块加载失败。.*engine import refused/);
});

test("Desktop supports unpacked resources/app layouts when app.asar is absent (#85)", (t) => {
  for (const layout of ["unpacked-official", "unpacked-flat"]) {
    const { bundled, profile, probe } = desktopFixture(t, layout);
    writePackage(profile, "dsh-llm", 'export const source = "profile:wrong";');
    assert.equal(probe("return adapter.desktopRuntimeManifest();"), join(bundled, "package.json"));
    assert.deepEqual(probe(`
      const modules = await Promise.all([adapter.loadBase(), adapter.loadCompaction(), adapter.loadLlm(), adapter.loadSchema()]);
      const expected = (await host()).modules;
      return modules.map((module, index) => module === expected[index] && module.source);
    `), ["host:dsh-compaction-basic", "host:dsh-compaction", "host:dsh-llm", "host:schemastery"]);
  }
});

test("Desktop resolves standalone runtime from process.argv[1] when unpacked shell omits dsh/ (#85)", (t) => {
  const { root, resources, profile } = desktopFixture(t, "empty");
  mkdirSync(join(resources, "app"), { recursive: true });
  writeFileSync(join(resources, "app", "package.json"), "{}");
  const standalone = join(root, "versions", "0.2.2-rc.1");
  const names = ["dsh-compaction-basic", "dsh-compaction", "dsh-llm", "schemastery"];
  for (const name of names) writePackage(standalone, name, `export const source = "standalone:${name}";`, name !== "dsh-compaction");
  const binDir = join(standalone, "node_modules", "@deepseek-ai", "dsh", "lib");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(standalone, "node_modules", "@deepseek-ai", "dsh", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", type: "module" }));
  const bin = join(binDir, "bin.js");
  const adapter = join(profile, "node_modules", "dsh-live-compact", "adapter.mjs");
  writePackage(profile, "schemastery", 'export const source = "profile:split";');
  writeFileSync(bin, `
    Object.defineProperty(process.versions, "electron", { value: "44.7.0" });
    process.resourcesPath = ${JSON.stringify(resources)};
    const hostMods = await Promise.all(${JSON.stringify(names.map((name) => "@deepseek-ai/" + name))}.map((name) => import(name)));
    const adapter = await import(${JSON.stringify(pathToFileURL(adapter).href)});
    const loaded = await Promise.all([adapter.loadBase(), adapter.loadCompaction(), adapter.loadLlm(), adapter.loadSchema()]);
    process.stdout.write(JSON.stringify({
      manifest: adapter.desktopRuntimeManifest() ?? null,
      matched: loaded.map((mod, index) => mod === hostMods[index] && mod.source),
    }));
  `);
  const out = JSON.parse(execFileSync(process.execPath, [bin], { cwd: root, encoding: "utf8" }));
  assert.equal(out.manifest, null);
  assert.deepEqual(out.matched, [
    "standalone:dsh-compaction-basic",
    "standalone:dsh-compaction",
    "standalone:dsh-llm",
    "standalone:schemastery",
  ]);
});

test("Desktop standalone argv[1] beats stale app.asar and rejects browser-main / non-JS / non-Electron (#85)", (t) => {
  const { root, resources, profile } = desktopFixture(t, "official");
  const standalone = join(root, "versions", "0.2.3");
  const names = ["dsh-compaction-basic", "dsh-compaction", "dsh-llm", "schemastery"];
  for (const name of names) writePackage(standalone, name, `export const source = "standalone:${name}";`, true);
  const binDir = join(standalone, "node_modules", "@deepseek-ai", "dsh", "lib");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(standalone, "node_modules", "@deepseek-ai", "dsh", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", type: "module" }));
  const bin = join(binDir, "bin.js");
  const noteFile = join(binDir, "README.md");
  writeFileSync(noteFile, "not js");
  const adapter = join(profile, "node_modules", "dsh-live-compact", "adapter.mjs");
  writePackage(profile, "dsh-compaction-basic", 'export const source = "profile:node";', true);
  writeFileSync(bin, `
    const mode = process.env.TEST_MODE;
    if (mode !== "node") Object.defineProperty(process.versions, "electron", { value: "44.7.0" });
    if (mode === "browser-gui") Object.defineProperty(process, "type", { value: "browser" });
    process.resourcesPath = ${JSON.stringify(resources)};
    const adapter = await import(${JSON.stringify(pathToFileURL(adapter).href)});
    process.stdout.write(JSON.stringify({
      source: (await adapter.loadBase()).source,
      dirRoot: adapter.entryRuntimeRoot(${JSON.stringify(binDir)}) ?? null,
      mdRoot: adapter.entryRuntimeRoot(${JSON.stringify(noteFile)}) ?? null,
    }));
  `);
  const run = (mode) => JSON.parse(execFileSync(process.execPath, [bin], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, TEST_MODE: mode, ELECTRON_RUN_AS_NODE: "" },
  }));
  const utility = run("electron-node");
  assert.equal(utility.source, "standalone:dsh-compaction-basic");
  assert.equal(utility.dirRoot, null);
  assert.equal(utility.mdRoot, null);
  assert.equal(run("browser-gui").source, "host:dsh-compaction-basic");
  assert.equal(run("node").source, "profile:node");
});
