import test from "node:test";
import assert from "node:assert/strict";
import Engine from "../index.js";
import { guardedEngine } from "../penro-route.js";

function fixture() {
  const state = { reads: 0, enabled: true, api: "openai-completions" };
  const fix = {
    enabled: key => key === "compactRoutes" && state.enabled,
    providerInputs: engine => ({ get layers() { return engine.providerLayers(); } }),
  };
  const engine = Object.assign(Object.create(Engine.prototype), {
    hostService: key => key === "ghostPerformanceFix" ? fix : undefined,
    providerLayers() {
      state.reads++;
      return [{ override: { providers: { proxy: { api: state.api, baseURL: "https://example.org" } } } }];
    },
    listedProviders: () => [], configurableProviders: () => [], catalogProviders: () => [],
    profilePatchText: () => "", accountLaunchURL: () => "",
  });
  const config = { provider: "proxy", model: "gpt-6.3" };
  const agent = { session: { requestHeader: () => ({ config }) }, model: { current: () => config } };
  return { state, config, decide: () => guardedEngine(engine, agent) };
}

test("route guard shares one synchronous read and checks changed adapter on next decision", () => {
  const { state, decide } = fixture();
  const first = decide();
  assert.ok(first); assert.equal(state.reads, 1);
  state.enabled = false;
  assert.deepEqual(decide(), first); assert.equal(state.reads, 3);
  state.enabled = true; state.api = "magpie-responses";
  assert.equal(decide(), undefined); assert.equal(state.reads, 4);
});

test("known header URL and adapter bypass configuration without bypassing protection", () => {
  const { state, config, decide } = fixture();
  Object.assign(config, { api: "openai-completions", baseURL: "https://example.org" });
  assert.ok(decide()); config.api = "responses"; assert.equal(decide(), undefined);
  assert.equal(state.reads, 0);
});

test("compactRoutes uses the projected provider layers and falls back immediately", () => {
  let configurationReads = 0;
  let projectedReads = 0;
  let enabled = true;
  let fail = false;
  const original = [{
    entry: { options: { id: "proxy" } },
    override: { providers: { proxy: { api: "openai-completions", baseURL: "https://raw.example" } } },
    inherited: { baseURL: "https://ignored.example" },
  }];
  const projected = [{
    settingsNs: "proxy",
    override: { providers: { proxy: { api: "openai-completions", baseURL: "https://example.org" } } },
    inherited: {},
  }];
  const editor = { configuration() { configurationReads += 1; return original; } };
  const fix = {
    enabled: key => key === "compactRoutes" && enabled,
    readProviderLayers(seen) {
      projectedReads += 1;
      if (seen !== editor) throw new Error("wrong editor");
      if (fail) throw new Error("projection failed");
      return projected;
    },
  };
  const engine = Object.assign(Object.create(Engine.prototype), {
    hostService: key => key === "configEditor" ? editor : key === "ghostPerformanceFix" ? fix : undefined,
  });
  assert.deepEqual(engine.providerLayers(), projected);
  assert.equal(projectedReads, 1);
  assert.equal(configurationReads, 0);
  fail = true;
  assert.equal(engine.providerLayers()[0].settingsNs, "proxy");
  assert.equal(engine.providerLayers()[0].override.providers.proxy.baseURL, "https://raw.example");
  assert.equal(projectedReads, 3);
  assert.equal(configurationReads, 2);
  fail = false;
  enabled = false;
  assert.equal(engine.providerLayers()[0].override.providers.proxy.baseURL, "https://raw.example");
  assert.equal(projectedReads, 3);
  assert.equal(configurationReads, 3);
});

test("compactRoutes rejects malformed projections and enabled() failures", () => {
  let configurationReads = 0;
  const original = [{ entry: { options: { id: "proxy" } }, override: { providers: { proxy: { baseURL: "https://raw.example" } } }, inherited: {} }];
  const editor = { configuration() { configurationReads += 1; return original; } };
  let result = [null];
  let enabledThrows = false;
  const fix = {
    enabled() { if (enabledThrows) throw new Error("switch failed"); return true; },
    readProviderLayers: () => result,
  };
  const engine = Object.assign(Object.create(Engine.prototype), {
    hostService: key => key === "configEditor" ? editor : key === "ghostPerformanceFix" ? fix : undefined,
  });
  assert.equal(engine.providerLayers()[0].settingsNs, "proxy");
  result = [{ bad: true }];
  assert.equal(engine.providerLayers()[0].override.providers.proxy.baseURL, "https://raw.example");
  result = [{ settingsNs: "proxy", override: { providers: {} }, inherited: {} }];
  assert.deepEqual(engine.providerLayers()[0].override, { providers: {} });
  enabledThrows = true;
  assert.equal(engine.providerLayers()[0].override.providers.proxy.baseURL, "https://raw.example");
  assert.equal(configurationReads, 3);
});
