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
