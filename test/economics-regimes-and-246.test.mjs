import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MAINTENANCE_NAME } from "../shadow.js";
import { LlmAdapter, LlmRuntime, markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { effectiveCutSettings, hybridL2Start } from "../index.js";
import { changeControls } from "../penro-controls.js";
import { PenroSessionController, MAX_ECON_FOLD_CHANGES, MAX_FOLD_CHANGES } from "../penro-fold.js";
import {
  PolicyController, economicOccupancyFloor, minEconomicRelief, resolvePriceRates, computeFixedCompactionCost,
  computeReworkCost, computeBashIngressThreshold, resolveBillingRegime, resolveModelConservatism,
  isLocalEndpointUrl, isLocalProviderId, isZeroCostCard, LOCAL_COMPUTE_RATES, UNLISTED_CLOUD_RATES,
} from "../penro-policy.js";
import { cutSettings, hybridSettings, engineConfig } from "../settings.js";
import Entry from "../shell.js";
import { selectCutIndexes, cutLongReadRound } from "../plan.js";
import { setup, outerCall } from "./helpers/hybrid.mjs";

const work = (tokens, id = "r1") => ({ id, tokens, kind: "work", complete: true });
const user = { id: "u", tokens: 100, kind: "user", complete: true };
const summary = (tokens, i) => ({ id: "x" + i, tokens, kind: "summary", complete: true });
const history = [work(80000), user, work(1000, "r2")];
const cloud = { provider: "hosted", model: "unlisted", maxTokens: 16384 };
const defaults = { auto: true, thresholdRatio: 0.8, headroomTokens: 65536, retainTokens: 8192 };

// Exercise both host capabilities in the actual engine. Only the adapter's
// version probe changes, leaving the production pressure and policy code intact.
async function host(windowPressure) {
  const url = new URL("../index.js?pressure=" + windowPressure, import.meta.url);
  const adapter = new URL("../adapter.js", import.meta.url).href;
  const code = "export * from " + JSON.stringify(adapter) + "; export const usesWindowPressure = () => " + windowPressure;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url.href && specifier === "./adapter.js")
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      return next(specifier, context);
    },
  });
  try { return await import(url.href); } finally { hooks.deregister(); }
}

function firstRequest(Engine, config, options, liveConfig = {}) {
  const engine = Object.assign(Object.create(Engine.prototype), {
    config, liveConfig, engineFor: () => ({ engine: "cloud", source: "fixture" }),
    appendOnlyGuard: () => false, ctx: {},
  });
  const agent = { session: { requestHeader: () => ({ config: cloud }), requestContext: () => undefined } };
  const controller = new PenroSessionController(engine, {}, {});
  return { controller: controller.configure(agent, options), agent, engine };
}

for (const modern of [false, true]) {
  test("#246 implicit append-only adjustment cannot raise the large-reserve ceiling on DSH " +
    (modern ? "0.4" : "0.3"), async () => {
    const { default: Engine, resolveDshPressureLimit } = await host(modern);
    const config = { ...defaults, maxTokens: 65536, minSummaryTokens: 16384 };
    const options = { contextWindow: 262144, reserveTokens: 131072 };
    const { controller, agent, engine } = firstRequest(Engine, config, options);
    engine.appendOnlyGuard = () => true;
    for (const turn of [1, 2]) {
      agent.session.requestContext = () => turn === 1 ? undefined : { ...cloud, ...options };
      const native = resolveDshPressureLimit(agent, engine, cloud, options.contextWindow, options.reserveTokens);
      assert.ok(native > 65536, "exercise the host headroom adjustment");
      assert.equal(controller.configure(agent, options).policy.cfg.usableWindow, 65536);
    }
  });

  for (const [window, reserve, expected, cap] of [
    [68608, undefined, 3072],
    [68608, undefined, 3072, 4096],
    [131072, undefined, 65536],
    [131072, 16384, modern ? 65536 : 49152],
    [262144, 131072, 65536],
    [1048576, 16384, 838860],
  ]) {
    test(`#246 prepared turn 1 and settled turn 2, DSH ${modern ? "0.4" : "0.3"}, window ${window}, reserve ${reserve ?? "omitted"}, cap ${cap ?? "none"}`, async t => {
      const { default: Engine } = await host(modern);
      const x = await setup(t, cap ? { ...defaults, penroUsableWindow: cap } : defaults);
      x.engine.resolveDshPressureLimit = Engine.prototype.resolveDshPressureLimit;
      const adapter = new class extends LlmAdapter {
        async resolveModel(provider, id) {
          return { provider, id, name: id, context: { contextWindow: window }, defaultMaxTokens: reserve };
        }
      }();
      // Use the installed host's actual prepareCall and one-shot dispatch.
      // Only provider discovery and network transport are replaced.
      const runtime = Object.assign(Object.create(LlmRuntime.prototype), {
        registration: id => ({ provider: { id }, adapter }),
        streamWithRegistration: x.llm.streamWithRegistration.bind(x.llm),
      });
      for (const turn of [1, 2]) {
        x.begin();
        x.session.requestContext = () => turn === 1 ? undefined : { ...x.agent.options, contextWindow: window };
        const prepared = await runtime.prepareCall(x.agent.options);
        const request = Object.freeze(markAgentLoopRequest({
          ...prepared.config, sessionId: x.session.id, messages: Object.freeze([]),
        }));
        assert.equal(request.contextWindow, undefined);
        assert.equal(prepared.stream(request), request);
        const c = x.controller();
        assert.equal(c.contextWindow, window);
        assert.equal(c.policy.cfg.usableWindow, expected);
        assert.equal(c.configureOptions.maxTokens ?? 0, reserve ?? 0);
        const start = expected - c.brakingMargin;
        assert.ok(start >= 0 && start < expected);
        assert.equal(c.policy.decide(history, start - 1, { deferNotice: true }).urgent, false);
        assert.equal(c.policy.decide(history, start, { deferNotice: true }).urgent, true);
        x.end();
      }
    });
  }
}

test("#246 guard off keeps the native message-budget line with previous_response_id on both turns", async t => {
  const { default: Engine } = await host(false);
  const x = await setup(t, { auto: true, appendOnlyReasoningGuard: "off" });
  x.engine.resolveDshPressureLimit = Engine.prototype.resolveDshPressureLimit;
  Object.assign(x.agent.options, cloud);
  const contextWindow = 131072;
  for (const turn of [1, 2]) {
    x.begin();
    x.session.requestContext = () => turn === 1 ? undefined : { ...cloud, contextWindow };
    x.notice({ previous_response_id: "prior", contextWindow: turn === 1 ? contextWindow : undefined });
    const c = x.controller();
    assert.ok(x.engine.appendOnlyGuard(x.agent));
    assert.equal(c.state.guardReason, "continuation");
    assert.equal(c.policy.cfg.usableWindow, 49152, "turn " + turn);
    assert.equal(c.policy.cfg.usableWindow - c.brakingMargin, 37152);
    assert.equal(c.policy.decide(history, 37151, { deferNotice: true }).urgent, false);
    assert.equal(c.policy.decide(history, 37152, { deferNotice: true }).urgent, true);
    x.end();
  }
});

test("#246 large reserves and positive host caps survive without a minimum window", async () => {
  const { default: Engine } = await host(false);
  const large = firstRequest(Engine, defaults, { contextWindow: 262144, maxTokens: 131072 }).controller;
  assert.equal(large.policy.cfg.usableWindow, 65536);
  assert.ok(large.policy.decide(history, 65536 - large.brakingMargin).urgent);
  for (const limit of [3072, 900, 1]) {
    const config = { ...defaults, headroomTokens: 114688 - limit };
    const { controller: c } = firstRequest(Engine, config, { contextWindow: 131072 });
    assert.equal(c.policy.cfg.usableWindow, limit);
    const start = limit - c.brakingMargin;
    assert.ok(start >= 0 && start < limit);
    assert.ok(c.policy.decide(history, start).urgent);
    assert.equal(effectiveCutSettings(cutSettings({}, {}), limit, c.brakingMargin, true).pressureStart, start);
  }
});

for (const modern of [false, true]) test("#246 turn 1 and 81 window combinations on DSH " + (modern ? "0.4" : "0.3"), async () => {
  const { default: Engine, resolveDshPressureLimit } = await host(modern);
  const first = (window, config = defaults) => firstRequest(Engine, config, { contextWindow: window }).controller;
  assert.equal(first(131072).policy.cfg.usableWindow, modern ? 65536 : 49152);
  assert.equal(first(1048576).policy.cfg.usableWindow, 838860);
  assert.equal(first(131072, { ...defaults, auto: false }).policy.cfg.usableWindow, 114688);
  const modelPolicies = [{ ...cloud, thresholdRatio: 0.25 }];
  assert.equal(first(131072, { ...defaults, modelPolicies }).policy.cfg.usableWindow, 32768);
  let cases = 0;
  for (const thresholdRatio of [0.25, 0.5, 0.8]) for (const headroomTokens of [16384, 65536, 150000]) {
    let prior = 0;
    for (const window of [32768, 65536, 131072, 200000, 272000, 400000, 500000, 1048576, 2097152]) {
      const config = { ...defaults, thresholdRatio, headroomTokens };
      const { controller: c, engine, agent } = firstRequest(Engine, config, { contextWindow: window });
      const reserve = cloud.maxTokens;
      const physical = window - reserve;
      const line = Math.floor(Math.min(window * thresholdRatio, (modern ? window : physical) - headroomTokens));
      const hostLimit = resolveDshPressureLimit(agent, engine, cloud, window, reserve);
      assert.equal(hostLimit, Math.max(0, line));
      const usable = c.policy.cfg.usableWindow;
      assert.equal(usable, Math.min(physical, hostLimit || physical));
      // Unsupported host lines fall back to the physical budget. Compare
      // monotonicity within the domain where the host has an active line.
      if (hostLimit) {
        assert.ok(usable >= prior);
        prior = usable;
      }
      const start = usable - c.brakingMargin;
      const l2 = effectiveCutSettings(cutSettings({}, {}), usable, c.brakingMargin, true);
      assert.equal(l2.minTokens, hybridL2Start(usable, c.brakingMargin));
      assert.equal(l2.bigGate, usable);
      assert.ok(economicOccupancyFloor(usable) <= l2.minTokens && l2.minTokens <= start);
      assert.ok(start < usable && usable <= (hostLimit || physical));
      const nodes = [work(start - 100), user];
      assert.equal(c.policy.decide(nodes, start - 1).urgent, false);
      assert.equal(c.policy.decide(nodes, start, { postCompaction: true }).urgent, true);
      if (usable === 838860) for (const total of [650000, 700000, 838859])
        assert.ok(total >= l2.minTokens && total < l2.bigGate);
      cases++;
    }
  }
  assert.equal(cases, 81);
});

test("#246 user budget only lowers the host line, with urgent relief before 500K", async () => {
  const { default: Engine } = await host(true);
  const capped = cap => firstRequest(Engine, defaults, { contextWindow: 1048576 }, { penroUsableWindow: cap }).controller;
  const c = capped(500000);
  assert.equal(c.policy.cfg.usableWindow, 500000);
  assert.equal(c.policy.decide(history, 500000 - c.brakingMargin).urgent, true);
  assert.equal(capped(900000).policy.cfg.usableWindow, 838860);
});

test("both settings are volatile, plugin-only and preserve explicit config and env overrides", () => {
  const env = { SPINE_PENRO_USABLE_WINDOW: "60000", PENRO_USABLE_WINDOW: "70000", SPINE_BILLING_MODE: "flat",
    SPINE_MIN_TOKENS: "4321", SPINE_BIG_GATE: "80000" };
  const raw = Entry.Config({ penroUsableWindow: 500000, billingMode: "metered", minTokens: 20000, bigGate: 650000 });
  assert.equal(raw.penroUsableWindow.get(), 500000);
  assert.equal(raw.billingMode.get(), "metered");
  assert.equal(hybridSettings(raw, env).penroUsableWindow, 500000);
  assert.equal(hybridSettings(Entry.Config({}), env).billingMode, "flat");
  assert.equal(hybridSettings(Entry.Config({ penroUsableWindow: 0 }), env).penroUsableWindow, 0);
  assert.equal(hybridSettings({}, env).penroUsableWindow, 60000);
  assert.equal(hybridSettings({}, { PENRO_USABLE_WINDOW: "70000" }).penroUsableWindow, 70000);
  assert.equal(hybridSettings({ penroUsableWindow: 4095 }, {}).penroUsableWindow, 0);
  assert.equal(hybridSettings({}, {}).billingMode, "auto");
  assert.throws(() => Entry.Config({ billingMode: "invalid" }));
  assert.throws(() => Entry.Config({ penroUsableWindow: 4095 }));
  assert.equal("billingMode" in engineConfig(raw), false);
  assert.equal("penroUsableWindow" in engineConfig(raw), false);
  for (const config of [raw, {}]) {
    const settings = effectiveCutSettings(cutSettings(config, env), 838860, 12000, true);
    assert.equal(settings.minTokens, config === raw ? 20000 : 4321);
    assert.equal(settings.bigGate, config === raw ? 650000 : 80000);
    assert.ok(settings.minTokensExplicit && settings.bigGateExplicit);
  }
  const adaptive = effectiveCutSettings(cutSettings({}, {}), 838860, 12000, false);
  assert.equal(adaptive.minTokens, 125829);
  assert.equal(adaptive.bigGate, 838860);
});

test("local endpoints and provider IDs have exact boundaries", () => {
  for (const host of ["localhost", "127.255.255.255", "10.1.2.3", "172.16.0.1", "172.31.255.255",
    "192.168.20.1", "100.64.0.1", "100.127.255.255", "169.254.1.2", "[::1]", "[fe80::2]",
    "[febf::1]", "[fc00::2]", "[fdff::a]", "studio.local"])
    assert.ok(isLocalEndpointUrl("http://" + host + ":8080/v1"), host);
  for (const host of ["localhost.example.org", "172.15.255.255", "172.32.0.0", "100.63.255.255",
    "100.128.0.1", "169.255.0.1", "[fec0::2]", "[2001:db8::1]", "127.0.0.1@example.org"])
    assert.equal(isLocalEndpointUrl("https://" + host + "/localhost"), false, host);
  for (const url of ["unix:/tmp/llm.sock", "socket://model"]) assert.ok(isLocalEndpointUrl(url));
  assert.equal(isLocalEndpointUrl("invalid URL"), false);
  for (const provider of "ollama lmstudio lm-studio vllm llama.cpp llamacpp mlx sglang localai jan koboldcpp exo tabby strata local".split(" "))
    assert.ok(isLocalProviderId(provider.toUpperCase()), provider);
  assert.equal(isLocalProviderId("hosted-ollama"), false);
});

test("mapped IPv4 literals and exact local hostnames work with or without a URL scheme", () => {
  for (const address of ["127.0.0.1", "10.0.0.8", "192.168.9.1", "172.16.0.1", "172.31.255.255",
    "7f00:1", "a00:1", "c0a8:401", "ac1f:ffff"]) {
    for (const endpoint of [`::ffff:${address}`, `[::ffff:${address}]`, `http://[::ffff:${address}]:8000/v1`])
      assert.equal(isLocalEndpointUrl(endpoint), true, endpoint);
  }
  for (const host of ["ollama", "vllm", "LMStudio", "lm-studio", "llama.cpp", "sglang", "localai"]) {
    assert.equal(isLocalEndpointUrl(host), true);
    assert.equal(resolveBillingRegime({ ...cloud, url: "http://" + host + ":8080/v1" }), "local");
  }
  for (const endpoint of ["::ffff:172.15.1.2", "[::ffff:172.32.0.1]", "http://[::ffff:8.8.8.8]",
    "http://[::ffff:ac20:1]", "ollama.example.org", "https://vllm@example.org/ollama", "evil-lmstudio"])
    assert.equal(isLocalEndpointUrl(endpoint), false, endpoint);
});

test("#292 DeepSeek V4 aliases use the family card and incomplete host rates stay unlisted", () => {
  for (const [model, rates] of [
    ["deepseek-v4-flash-vision-exp", [0.15, 0.003, 0.6]],
    ["deepseek-v4-pro-vision-exp", [0.66, 0.022, 1.98]],
  ]) {
    assert.equal(resolveBillingRegime({ model }), "known_cloud");
    assert.deepEqual(resolvePriceRates(model), rates);
  }
  const cost = { input: 1, output: 5 };
  assert.equal(resolveBillingRegime({ model: "unlisted", cost }), "unlisted_cloud");
  assert.deepEqual(resolvePriceRates("unlisted", undefined, cost), UNLISTED_CLOUD_RATES);
});

test("billing precedence, zero price cards and nonzero output-free host rates", () => {
  const local = { ...cloud, baseUrl: "http://127.0.0.1:11434/v1" };
  const zero = { input: 0, output: 0 };
  assert.ok(isZeroCostCard(zero));
  assert.equal(isZeroCostCard({ ...zero, cacheRead: 1 }), false);
  assert.equal(resolveBillingRegime({ ...local, billingMode: "metered" }), "unlisted_cloud");
  assert.equal(resolveBillingRegime({ ...local, cost: { input: 1 } }), "unlisted_cloud");
  assert.equal(resolveBillingRegime({ ...local, cost: { input: 1, cacheRead: 0.05, output: 5 } }), "known_cloud");
  assert.equal(resolveBillingRegime({ ...local, cost: zero, explicitRates: [2, 1, 3] }), "local");
  assert.equal(resolveBillingRegime({ ...local, billingMode: "metered", cost: zero, explicitRates: [2, 1, 3] }), "known_cloud");
  assert.deepEqual(resolvePriceRates("gpt-5.4", [2, 1, 3], zero), LOCAL_COMPUTE_RATES);
  assert.equal(resolveBillingRegime({ ...cloud, cost: zero, billingMode: "metered" }), "unlisted_cloud");
  assert.equal(resolveBillingRegime({ ...cloud, explicitRates: [0, 0, 0] }), "local");
  for (const billingMode of ["flat", "subscription"]) assert.equal(resolveBillingRegime({ ...local, billingMode }), "flat");
  for (const billingMode of ["free", "local"])
    assert.equal(resolveBillingRegime({ ...cloud, billingMode, explicitRates: [1, 1, 3] }), "local");
  assert.ok(Object.isFrozen(LOCAL_COMPUTE_RATES) && Object.isFrozen(UNLISTED_CLOUD_RATES));
  assert.deepEqual(resolvePriceRates("gpt-5.4", [0, 0, 0]), [10, 1, 25]);
  assert.deepEqual(resolvePriceRates("gpt-5.4", undefined, zero), [10, 1, 25]);
  assert.deepEqual(resolvePriceRates("gpt-5.4", undefined, { input: 2, cacheRead: 0, output: 0 }), [2, 0.2, 0]);
  assert.deepEqual(resolvePriceRates("unlisted"), [1, 0.05, 5]);
  for (const p of [[1, 2, 5], [0, 0, 1], [-1, 1, 3], [1, NaN, 1], [1, 0.1, -1], [1, 1], Array(3)])
    assert.throws(() => resolvePriceRates("any", p), /Invalid priceRates/);
});

test("#288 auto billing distinguishes models behind the same loopback proxy", async t => {
  const baseURL = "http://127.0.0.1:3425/v1";
  const cost = { input: 2, cacheRead: 0.2, output: 5 };
  const route = { baseURL, billingMode: "auto", model: "Qwen4" };
  assert.equal(resolveBillingRegime(route), "local");
  assert.equal(resolveBillingRegime({ ...route, cost: { input: 0, output: 0 } }), "local");
  assert.equal(resolveBillingRegime({ ...route, model: "gpt-5.4" }), "local");
  for (const host of ["localhost", "192.168.1.8", "10.1.2.3"])
    assert.equal(resolveBillingRegime({ ...route, baseURL: "http://" + host, priceRates: [2, 0.2, 5] }), "known_cloud");
  for (const endpoint of ["unix:/tmp/llm.sock", "socket://model", "http://ollama", "http://vllm", "http://lmstudio"])
    assert.equal(resolveBillingRegime({ ...route, endpoint, cost }), "local");

  const x = await setup(t, { ...defaults, engineMode: "auto", billingMode: "auto", minTokens: 20000 });
  delete x.engine.engineFor;
  Object.assign(x.agent.options, { baseURL, model: "deepseek-v4.1-flash", cost, contextWindow: 200000 });
  x.begin();
  x.notice();
  const c = x.controller();
  assert.equal(c.regime, "known_cloud");
  c.refreshPreset(x.agent);
  assert.equal(c.regime, "known_cloud");
  assert.deepEqual(c.rates, [2, 0.2, 5]);
  x.round("proxy");
  x.end();
  const measure = x.meter.measure.bind(x.meter);
  t.mock.method(x.meter, "measure", (...args) => ({ ...measure(...args), totalTokens: 48000 }));
  const decisions = t.mock.method(x.engine, "recordDecision");
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  const row = decisions.mock.calls.map(call => call.arguments[1]).find(r => r.phase === "engine");
  assert.equal(row.source, "address");
  assert.equal(row.billingRegime, c.regime);
  assert.equal(row.cacheEconomicsActive, true);
});

const priced = { priceRates: [2, 0.2, 5], cost: { input: 2, cacheRead: 0.2, output: 5 } };
for (const [signal, route, billingMode = "auto", engineMode, profile] of [
  ["zero card", { ...priced, cost: { input: 0, cacheRead: 0, output: 0 } }],
  ["loopback", { baseURL: "http://127.0.0.1:11434/v1" }],
  ["private endpoint", { endpoint: "http://192.168.1.8/v1" }],
  ["configured baseURL", {}, "auto", "cloud", { baseURL: "http://127.0.0.1:11434/v1" }],
  ["configured baseUrl", {}, "auto", "cloud", { baseUrl: "http://192.168.1.8/v1" }],
  ["configured endpoint", {}, "auto", "cloud", { endpoint: "http://[::ffff:10.1.2.3]:8080" }],
  ["configured url", priced, "auto", "cloud", { url: "http://lmstudio:1234/v1" }],
  ["automatic configured hostname", priced, "auto", "auto", { endpoint: "http://ollama:11434/v1" }],
  ["automatic mapped loopback", {}, "auto", "auto", { baseUrl: "http://[::ffff:7f00:1]/v1" }],
  ["mapped request URL", { url: "http://[::ffff:127.0.0.1]/v1" }],
  ["local provider", { ...priced, provider: "ollama" }],
  ["local engine", { ...priced, transport: "cloud" }],
  ["explicit local", priced, "local"],
  ["flat rate", priced, "flat"],
]) test("48K preserves local KV with a catalog price plus " + signal, async t => {
  const x = await setup(t, { ...defaults, billingMode, engineMode });
  if (profile) {
    delete x.engine.engineFor;
    x.engine.providerLayers = () => [{ override: { providers: { fixture: profile } } }];
  }
  if (signal === "local engine") x.engine.engineFor = () => ({ engine: "local", source: "config" });
  Object.assign(x.agent.options, { contextWindow: 200000, maxTokens: 16384, ...route });
  const measure = x.meter.measure.bind(x.meter);
  t.mock.method(x.meter, "measure", (...args) => ({ ...measure(...args), totalTokens: 48000 }));
  const driver = t.mock.method(x.engine, "runDriverMaintenance");
  const maintenance = t.mock.method(x.agent, "runMaintenance");
  x.begin();
  x.notice();
  const c = x.controller();
  if (profile) {
    assert.equal(x.engine.providerRoute(x.agent).baseURL, Object.values(profile)[0]);
    if (engineMode === "cloud") assert.equal(x.engine.engineFor(x.agent).engine, "cloud");
    c.refreshPreset(x.agent);
  }
  assert.equal(c.regime, billingMode === "flat" ? "flat" : "local");
  assert.deepEqual(c.rates, [10, 1, 25]);
  assert.equal(c.policy.cfg.rentCost(), 0);
  assert.equal(c.policy.cfg.cliff, undefined);
  assert.ok(c.policy.cfg.usableWindow - c.brakingMargin > 48000);
  x.round("modeling");
  x.agent.status = "running";
  await x.engine.tryMidTurnCut({ agent: x.agent, signal: x.signal, turn: 1, step: 2, messages: [] }, x.session.seq);
  await x.engine.runTurnStoppingMaintenance(x.agent, x.signal, 1);
  x.agent.status = "idle";
  x.end();
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.equal(driver.mock.callCount(), 0);
  assert.equal(maintenance.mock.callCount(), 0);
  assert.equal(c.state.localCutCount ?? 0, 0);
  assert.ok(c.policy.decide(history, c.policy.cfg.usableWindow - c.brakingMargin).urgent);
});

for (const [name, route, penroPreset] of [
  ["zero card", { cost: { input: 0, cacheRead: 0, output: 0 } }, "latest"],
  ["loopback", { baseURL: "http://127.0.0.1:11434/v1" }, "paper-v1"],
  ["ollama", { provider: "ollama" }, "experimental"],
  ["flat", {}, "paper-v1"],
]) test("40-turn 3D modeling replay preserves local KV until urgent pressure: " + name, async t => {
  const x = await setup(t, { auto: true, thresholdRatio: 0.95, headroomTokens: 16384,
    penroPreset, billingMode: name === "flat" ? "flat" : "auto" });
  Object.assign(x.agent.options, { ...(name === "loopback" ? {} : priced), ...route, maxTokens: 16384, contextWindow: 262144 });
  const measure = x.meter.measure.bind(x.meter);
  let tokens = 0, notices = 0;
  // Deterministic prompt anchors include the host's growing scene and attachments.
  t.mock.method(x.meter, "measure", (...args) => ({ ...measure(...args), totalTokens: tokens }));
  const mid = t.mock.method(x.engine, "runDriverMaintenance");
  for (let turn = 1; turn <= 40; turn++) {
    tokens = turn * 5000;
    x.begin("Adjust mesh " + turn + " and preserve the preceding dimensions.");
    const req = x.notice();
    const c = x.controller();
    assert.equal(c.regime, name === "flat" ? "flat" : "local");
    assert.equal(c.policy.cfg.cliff, undefined);
    assert.ok(tokens < c.policy.cfg.usableWindow - c.brakingMargin);
    notices += req.messages.length;
    let output = "Vertices and bevels updated for the assembly.\n".repeat(70);
    if (turn === 1) {
      const dump = "INFO geometry: loaded mesh normals\n".repeat(5000);
      const exec = { agent: x.agent, name: "bash", arguments: { command: "inspect-mesh" }, callId: "mesh1", signal: x.signal };
      const result = { content: [{ type: "text", text: dump }], isError: false };
      const accepted = await x.tools.ctx.waterfall("tools/post-execute", exec, result, async () => ({ kind: "accept" }));
      output = accepted.content[0].text;
      assert.match(output, /shadow:ingress:mesh1/);
    }
    x.round("mesh" + turn, output, "bash");
    x.agent.status = "running";
    await x.engine.tryMidTurnCut({ agent: x.agent, signal: x.signal, turn, step: 2, messages: [] }, x.session.seq);
    x.agent.status = "idle";
    x.end();
    await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
    assert.equal(c.state.localCutCount ?? 0, 0);
    assert.equal(c.foldCallCount, 0);
    assert.equal(c.policy.rentDone + c.policy.rentActive + c.policy.rentSummary + c.policy.rentMixed, 0);
  }
  const c = x.controller();
  assert.equal(mid.mock.callCount(), 0);
  assert.equal(notices, 0);
  assert.ok(c.state.ingressOffloadCount > 0);
  tokens = c.policy.cfg.usableWindow - c.brakingMargin;
  assert.ok(tokens > 200000 && tokens < c.policy.cfg.usableWindow);
  x.begin("Continue with the tower roof.");
  assert.equal(x.notice().messages.length, 1);
  assert.equal(c.grant.decision.urgent, true);
  assert.equal(c.grant.maxChanges, MAX_FOLD_CHANGES);
  assert.equal(c.l3SinceAttach.notices, 1);
});

const rents = p => [p.rentDone, p.rentActive, p.rentSummary, p.rentMixed];
const pools = [summary(24000, 1), summary(24000, 2), work(65000), user,
  ...Array.from({ length: 30 }, (_, i) => work(3500, "a" + i))];

test("35,651 tokens at turn three never pays for routine L3 on a 1M route", () => {
  const host = resolvePriceRates(cloud.model, undefined, { input: 0.8, cacheRead: 0, output: 2.4 });
  assert.ok(Math.abs(host[1] - 0.04) < 1e-15);
  for (const rates of [[10, 1, 50], [0.2, 0.04, 1.15], host, resolvePriceRates(cloud.model)]) {
    const p = new PolicyController({ rates, usableWindow: 838860, preset: "latest" });
    for (const tokens of [12000, 24000, 35651]) {
      p.onUserTurn();
      for (let step = 0; step < 30; step++)
        assert.equal(p.decide([work(tokens - 100), user], tokens).shouldNotify, false);
    }
    const fees = [computeFixedCompactionCost(rates, 1, 35651, 1000, 5000),
      computeReworkCost(rates, 1, 35651, 500), computeBashIngressThreshold(rates, 1, 35651, 10, 650)];
    assert.ok(fees.every(n => Number.isFinite(n) && n > 0 && n < 1e7));
    const before = rents(p);
    for (let step = 0; step < 8; step++) {
      const decision = p.decide(pools, 220000, { postCompaction: true });
      assert.equal(decision.shouldNotify, false);
      assert.deepEqual(rents(p), before);
    }
    assert.equal(p.decide(pools, 220000, { quiet: true }).shouldNotify, false);
    assert.ok(rents(p).every((value, i) => value > before[i]));
  }
  assert.equal(computeFixedCompactionCost(UNLISTED_CLOUD_RATES, 1, 0, 1, 1), 119);
});

test("unreported cache reads keep pressure but do not change unlisted-route feedback", async () => {
  const { default: Engine } = await host(true);
  const { controller: c, agent } = firstRequest(Engine, defaults, { contextWindow: 1048576 });
  const observe = (usage, interrupted = false, source = cloud) => c.observe({ type: "assistant/message",
    data: { usage, message: { source, content: [] }, interrupted } }, agent.session);
  const prompt = { inputTokens: 59200, outputTokens: 100 };
  const status = () => [c.policy.settings.lambda, c.observedRequests, c.consecutiveUncachedRequests];
  for (const extra of [{}, { totalTokens: 63000 }, { totalTokens: 59301, cacheReadTokens: 0 }]) {
    observe({ ...prompt, ...extra });
    assert.deepEqual(status(), [2, 0, 0]);
    assert.equal(c.latest, 59200);
  }
  // A reconciling total may stand in for the omitted zero.
  observe({ ...prompt, totalTokens: 59300 });
  observe({ ...prompt, cacheWriteTokens: 50, totalTokens: 59350 });
  observe({ ...prompt, cacheReadTokens: 0 });
  assert.deepEqual(status(), [3, 3, 3]);
  for (const bad of [{ ...prompt, totalTokens: 59300, cacheReadTokens: 1 },
    { ...prompt, cacheReadTokens: 0.5 }, { ...prompt, cacheReadTokens: -1 },
    { ...prompt, cacheReadTokens: "1" }, { ...prompt, cacheReadTokens: 1, cacheWriteTokens: -1 },
    { inputTokens: Number.MAX_SAFE_INTEGER, cacheReadTokens: 1 },
    { ...prompt, totalTokens: Number.MAX_SAFE_INTEGER + 1 }, { totalTokens: 59200 }]) {
    observe(bad);
    assert.deepEqual(status(), [3, 3, 3]);
  }
  const hit = { ...prompt, cacheReadTokens: 2, totalTokens: 59302 };
  observe(hit, true);
  observe(hit, false, { ...cloud, model: "another" });
  assert.deepEqual(status(), [3, 3, 3]);
  observe(hit);
  assert.deepEqual(status(), [2, 4, 0]);
  assert.equal(c.observedCacheRead, 2);
});

test("uncached escalation counts only large prompts on the active unlisted route", async () => {
  const { default: Engine } = await host(true);
  const { controller: c, agent } = firstRequest(Engine, defaults, { contextWindow: 1048576 });
  const observe = (inputTokens, cacheReadTokens = 0) => c.observe({ type: "assistant/message",
    data: { usage: { inputTokens, cacheReadTokens }, message: { source: cloud, content: [] } } }, agent.session);
  assert.equal(c.regime, "unlisted_cloud");
  assert.equal(c.policy.settings.lambda, 2);
  observe(4095);
  observe(4096);
  observe(8000);
  assert.equal(c.observedRequests, 2);
  assert.equal(c.policy.settings.lambda, 2);
  observe(35651);
  assert.equal(c.uncachedObserved, true);
  assert.equal(c.policy.settings.lambda, 3);
  observe(2000, 4000);
  assert.equal(c.policy.settings.lambda, 2);
  assert.equal(c.uncachedObserved, false);
  for (const misses of [1, 2, 3, 4]) {
    observe(9000);
    assert.equal(c.consecutiveUncachedRequests, misses);
    assert.equal(c.policy.settings.lambda, misses < 3 ? 2 : 3);
  }
  observe(7000, 1);
  assert.equal(c.consecutiveUncachedRequests, 0);
  assert.equal(c.policy.settings.lambda, 2);
  for (let i = 0; i < 3; i++) observe(4096);
  assert.equal(c.policy.settings.lambda, 3);
  const qualified = c.observedRequests;
  observe(100, 1);
  assert.equal(c.consecutiveUncachedRequests, 0);
  assert.equal(c.uncachedObserved, false);
  assert.equal(c.policy.settings.lambda, 2);
  assert.equal(c.observedRequests, qualified);
  observe(4095);
  assert.equal(c.consecutiveUncachedRequests, 0);
  c.configure(agent, { provider: "other", model: "another" });
  assert.equal(c.consecutiveUncachedRequests, 0);
  assert.equal(c.observedRequests, 0);
  assert.equal(resolveModelConservatism("model", "standard", "latest", 4,
    { regime: "unlisted_cloud", uncachedObserved: true }).lambda, 1);
});

test("known price cards match explicit policy decisions and retain the 272K cliff", () => {
  for (const [model, rates] of [
    ["deepseek-v4.1-flash", [0.15, 0.003, 0.6]], ["claude-sonnet-4-6", [3, 0.3, 15]],
    ["gpt-5.4", [2.5, 0.25, 15]], ["gpt-6.3-astra", [8, 0.4, 40]], ["gemini-4-pro", [1.25, 0.125, 10]],
  ]) {
    assert.equal(resolveBillingRegime({ model }), "known_cloud");
    assert.deepEqual(resolvePriceRates("vendor/" + model), rates);
    const cfg = { usableWindow: 838860, rates, ...resolveModelConservatism(model) };
    const a = new PolicyController(cfg), b = new PolicyController({ ...cfg, explicitPriceRates: true });
    for (let step = 0; step < 40; step++) {
      assert.deepEqual(a.decide(pools, 220000), b.decide(pools, 220000));
      assert.deepEqual(rents(a), rents(b));
    }
  }
  for (const model of ["deepseek-v4-pro", "deepseek-v4-flash", "gemini-4-flash-preview", "gemini-pro-orchestrator-neon",
    "gemini-helium", "hy3", "tencent-hy4-flash", "glm-5.3-flash", "qwen3.8-flash", "step-3.7-flash"])
    assert.equal(resolveBillingRegime({ model }), "known_cloud");
  const p = new PolicyController({ usableWindow: 838860, rates: resolvePriceRates("gpt-5.4"), cliff: 272000 });
  assert.equal(p.decide(history, 271000).mode, "cliff");
});

test("automatic and explicit L3 rates share the barrier, paper retains its baseline", () => {
  const first = extra => {
    const p = new PolicyController({ usableWindow: 200000, rates: [1, 1, 1], ...extra });
    for (let step = 1; step <= 80; step++) if (p.decide(history, 90000).shouldNotify) return step;
    return Infinity;
  };
  for (const preset of ["latest", "experimental"]) {
    const baseline = first({ preset, rates: [1, 0.1, 5] });
    assert.ok(Number.isFinite(baseline));
    assert.equal(first({ preset }), baseline);
    assert.equal(first({ preset, explicitPriceRates: true }), baseline);
    assert.equal(first({ preset, explicitPriceRates: true, rates: [1, 0.1, 1] }), baseline);
  }
  assert.ok(first({ preset: "paper-v1" }) < first({}));
  assert.equal(first({ preset: "paper-v1" }), first({ preset: "paper-v1", explicitPriceRates: true }));
  for (const preset of ["paper-v1", "latest", "experimental"]) {
    const p = new PolicyController({ usableWindow: 400000, rates: LOCAL_COMPUTE_RATES, rentCost: () => 0, preset });
    for (let i = 0; i < 60; i++) assert.equal(p.decide(pools, 220000).shouldNotify, false);
    assert.deepEqual(rents(p), [0, 0, 0, 0]);
    assert.ok(p.decide(pools, 399999, { postCompaction: true, quiet: true }).urgent);
  }
});

test("zero cache pricing is scale invariant across ingress, rework and L3", () => {
  const costs = rates => {
    const p = new PolicyController({ usableWindow: 200000, rates, explicitPriceRates: true });
    return [
      computeFixedCompactionCost(rates, 1, 35651, 1000, 5000),
      computeReworkCost(rates, 1, 35651, 500),
      computeBashIngressThreshold(rates, 1, 35651, 10, 650),
      Array.from({ length: 24 }, () => p.decide(history, 90000)),
    ];
  };
  const baseline = costs([1, 0.05, 5]);
  assert.equal(baseline[0], 230651);
  for (const input of [1, 1e-8, 1e-9]) {
    const prices = [input, 0, 5 * input];
    assert.deepEqual(costs(prices), baseline);
    assert.deepEqual(costs(resolvePriceRates("unlisted", prices)), baseline);
    assert.deepEqual(costs(resolvePriceRates("unlisted", undefined,
      { input, cacheRead: 0, output: 5 * input })), baseline);
  }
});

test("positive ingress prices retain the exact carry factor below 1e-9 at any currency scale", () => {
  for (const scale of [1, 1e-15, 1e12]) {
    const rates = [scale, scale / 2, scale * 3];
    const threshold = computeBashIngressThreshold(rates, 1e-12, 10000, 0, 100, 1e-12, 100000);
    const cost = computeReworkCost(rates, 1e-12, 10000);
    assert.equal(threshold, Math.round(100 + cost / 2));
    assert.equal(computeBashIngressThreshold(rates, 0, 10000, 0, 100, 1, 12000), 12000);
    assert.equal(computeBashIngressThreshold(rates, 0, 10000, 0, 100, 0, 12000), 200);
  }
});

test("post-compaction rent stays frozen during unsuccessful and successful urgent offers", () => {
  for (const preset of ["latest", "experimental", "paper-v1"]) {
    const p = new PolicyController({ usableWindow: 200000, rates: UNLISTED_CLOUD_RATES, preset });
    p.onCompacted({ kind: "native" });
    for (let step = 0; step < 8; step++) {
      const offer = p.decide(history, 199999, { postCompaction: step > 0, minimumRelief: 100000 });
      assert.equal(offer.shouldNotify, false);
      assert.deepEqual(rents(p), [0, 0, 0, 0]);
    }
    assert.ok(p.decide(history, 199999, { postCompaction: true }).urgent);
    assert.deepEqual(rents(p), [0, 0, 0, 0]);
    p.decide(history, 90000, { quiet: true });
    assert.ok(p.rentDone > 0);
  }
});

test("minimum relief and occupancy apply only to routine notifications, including unlocked active work", () => {
  const cfg = { usableWindow: 200000, rates: UNLISTED_CLOUD_RATES, rentCost: () => 1e9 };
  const decide = (nodes, tokens) => new PolicyController(cfg).decide(nodes, tokens);
  assert.equal(economicOccupancyFloor(200000), 32000);
  assert.equal(minEconomicRelief(200000), 12000);
  assert.equal(decide([work(20000), user], 31999).mode, "none");
  assert.equal(decide([work(20000), user], 32000).mode, "done");
  assert.equal(decide([work(12000), user], 40000).mode, "none");
  assert.equal(decide([summary(5000, 1), summary(5000, 2), user], 40000).mode, "none");
  assert.equal(decide(Array.from({ length: 4 }, (_, i) => summary(2400, i)), 40000).mode, "fold");
  assert.equal(decide([work(1000), user], 199999).urgent, true);
  const p = new PolicyController(cfg);
  p.activeSplitUnlocked = true;
  assert.equal(p.decide(pools.slice(3), 30000).mode, "none");
});

// Use the same host services and session projections on legacy and V4 hosts.
async function drainFixture(t, config, kind, options) {
  const { fixture } = await import("./helpers/runtime.mjs");
  const x = await setup(t, config);
  const f = fixture({ ...options, session: x.session });
  x.engine.engineFor = () => ({ engine: kind, source: "fixture" });
  t.mock.method(x.meter, "measure", () => {
    const m = f.measure();
    return { ...m, surfaceTokens: m.totalTokens };
  });
  const model = t.mock.method(x.llm, "stream", () => assert.fail("unexpected model call"));
  t.after(() => assert.equal(model.mock.callCount(), 0));
  t.mock.method(x.meter, "estimateMessage", () => 200);
  const cuts = () => x.session.snapshotEvents().filter(e => e.type === "compaction/summary" || e.type === "compaction/prune");
  return { engine: x.engine, agent: x.agent, f, capture: x.capture, cuts };
}

test("a 700K cloud session commits below the 1M host line unless bigGate is explicit", async t => {
  for (const bigGate of [undefined, 650000]) {
    const { engine, agent, f, capture, cuts } = await drainFixture(t, { ...defaults, billingMode: "auto", bigGate },
      "cloud", { totalTokens: 700000 });
    f.session.requestHeader = () => ({ config: cloud });
    f.session.requestContext = () => ({ ...cloud, contextWindow: 1048576 });
    capture();
    assert.equal(f.measure().totalTokens, 700000);
    await engine.finishTurn(agent);
    assert.equal(cuts().length, bigGate ? 0 : 1);
    if (!bigGate) assert.deepEqual(cuts()[0].data.shadowedSeqs, f.longRound);
  }
});

test("cross-user selection preserves the last two turns below pressure and permits older work", () => {
  const items = [100, 4000, 100, 4000, 100, 30].map((tokens, i) => ({ tokens, type: i % 2 ? "tool" : "user" }));
  const opts = { engine: "cloud", drain: true, chunkMin: 1000, chunkMax: 5000, protectRecentTurns: true };
  assert.equal(selectCutIndexes(items, opts).end, 1);
  assert.equal(selectCutIndexes(items.slice(2), opts), null);
  assert.equal(selectCutIndexes(items, { ...opts, protectRecentTurns: false }).end, 3);
  const pointer = { ...opts, pointerMax: 3000 };
  assert.equal(cutLongReadRound(items, 3, 3, pointer), null);
  assert.equal(cutLongReadRound(items, 3, 3, { ...pointer, engine: "local" }), null);
  assert.equal(cutLongReadRound(items, 1, 1, pointer).end, 1);
  assert.equal(cutLongReadRound(items, 3, 3, { ...pointer, protectRecentTurns: false }).end, 3);
});

for (const tokens of [9000, 40000]) {
  for (const pressure of [false, true]) {
    test("historical local drain, " + tokens + " tokens, pressure " + pressure, async t => {
      const { engine, agent, f, capture, cuts } = await drainFixture(t, { billingMode: "metered", minTokens: 20000 },
        "local", { totalTokens: 64000, long: { name: "shell", tokens } });
      const complete = turn => f.add("turn/end", { turn, reason: { kind: "completed" } }, 0, {});
      complete(1);
      f.add("turn/start", { turn: 2 }, 0, {});
      const previous = f.user("Keep this entire preceding turn.");
      const prior = f.round("prior", { tokens, turn: 2, text: "INFO previous task\n".repeat(300) });
      complete(2);
      f.add("turn/start", { turn: 3 }, 0, {});
      const latest = f.user("Keep this entire current turn.");
      for (let i = 0; i < 3; i++) f.round("tail-" + i, { turn: 3 });
      complete(3);
      const total = f.measure().totalTokens;
      f.session.requestHeader = () => ({ config: cloud });
      f.session.requestContext = () => ({ ...cloud, contextWindow: total + 16384 + (pressure ? 3000 : 120000) });
      capture();
      await engine.finishTurn(agent, f.session.snapshotEvents(), { skipCapture: true });
      const removed = cuts().flatMap(e => e.data.shadowedSeqs);
      const expected = pressure ? prior : f.longRound;
      assert.ok(expected.every(seq => removed.includes(seq)), JSON.stringify(removed));
      assert.ok([previous, latest].every(seq => f.session.surface.nodes.includes(seq)));
      if (!pressure) assert.ok(prior.every(seq => f.session.surface.nodes.includes(seq)));
    });
  }
}

for (const mode of ["available", "paused", "disabled", "guarded", "unfoldable"]) {
  test("local pressure-band L2 fallback with L3 " + mode, async t => {
    const x = await setup(t, { billingMode: "local", stageFold: mode !== "disabled",
      appendOnlyReasoningGuard: mode === "guarded" ? "on" : "off" });
    x.begin("Preserve the geometry and trim only at pressure.");
    for (let i = 0; i < 14; i++) x.round("block" + i);
    x.end();
    x.capture();
    const total = x.meter.measure(x.session).totalTokens;
    x.engine.liveConfig = { ...x.engine.liveConfig, penroUsableWindow: total + 3000 };
    x.notice({ contextWindow: 262144 });
    const c = x.controller();
    if (mode === "paused") { c.recordFoldRejection("bad ID"); c.recordFoldRejection("bad ID"); }
    if (mode === "unfoldable") {
      c.invalidateGrant();
      t.mock.method(c, "hasFoldableSpan", () => false);
    }
    if (mode === "available") assert.ok(c.grant?.decision.urgent);
    const before = c.deadlineStep;
    await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
    const fallback = mode !== "available" && mode !== "guarded";
    assert.equal(c.state.localCutCount ?? 0, fallback ? 1 : 0, mode);
    if (fallback) {
      assert.equal(c.postFoldUntil, before + 4);
      // Move past the previous warning rather than replaying the same headroom.
      assert.equal(c.policy.decide(history, c.policy.cfg.usableWindow - 1, { postCompaction: true }).urgent, true);
    }
  });
}

for (const [name, extra] of Object.entries({
  previous_response_id: "prior", previousResponseId: "prior", conversation: { id: "prior" },
  conversation_id: "prior", conversationId: "prior", continuationId: "prior", continuation_id: "prior", store: true,
})) test("stateful " + name + " blocks local pressure fallback without signed replay", async t => {
  const x = await setup(t, { billingMode: "flat", stageFold: false });
  if (name === "previous_response_id")
    Object.assign(x.agent.options, { provider: "openai", model: "gpt-6.3-astra", api: "responses" });
  x.begin();
  const unrelated = x.round("block0");
  for (let i = 1; i < 14; i++) x.round("block" + i);
  x.end();
  x.capture();
  const total = x.meter.measure(x.session).totalTokens;
  x.engine.liveConfig = { ...x.engine.liveConfig, penroUsableWindow: total + 3000 };
  t.mock.method(x.engine, "recordDecision", () => false);
  x.notice({ [name]: extra, contextWindow: 262144 });
  assert.ok(x.engine.appendOnlyGuard(x.agent));
  const generation = x.session.surface.contentGeneration;
  const seq = unrelated.seq;
  x.append("tool/result", { ...unrelated.data, message: { ...unrelated.data.message,
    content: [{ type: "text", text: "INFO updated response\n".repeat(800) }] } }, {
    surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
  });
  assert.notEqual(x.session.surface.contentGeneration, generation);
  assert.ok(x.engine.appendOnlyGuard(x.agent));
  assert.equal(x.controller().state.guardReason, "continuation");
  x.notice({ contextWindow: 262144 });
  assert.equal(x.controller().state.guardReason, "continuation");
  const before = x.session.seq;
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), false);
  assert.equal(x.session.seq, before);
  assert.equal(x.controller().state.localCutCount ?? 0, 0);
});

for (const [pause, resume] of [["freeze", "unfreeze"], ["disable", "enable"]]) {
  test("request-only previous_response_id blocks pressure fallback after " + resume, async t => {
    const x = await setup(t, { billingMode: "flat", stageFold: false });
    Object.assign(x.agent.options, { provider: "openai", model: "gpt-6.3-astra", api: "responses" });
    x.begin();
    for (let i = 0; i < 14; i++) x.round("block" + i);
    x.end();
    x.capture();
    const total = x.meter.measure(x.session).totalTokens;
    x.engine.liveConfig = { ...x.engine.liveConfig, penroUsableWindow: total + 3000 };
    const state = x.engine.stateFor(x.agent);
    changeControls(state, x.agent, pause);
    x.notice({ previous_response_id: "prior", contextWindow: 262144 });
    changeControls(state, x.agent, resume);
    const commit = t.mock.method(x.engine, "commitSelectedSpan", async () => false);
    await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(state.guardReason, "continuation");
    assert.equal(state.localCutCount ?? 0, 0);
  });

  for (const source of ["options", "header", "context", "response"]) {
    test(source + "-only previous_response_id survives " + resume + " and an ordinary request", async t => {
      const x = await setup(t, { billingMode: "flat", stageFold: false });
      Object.assign(x.agent.options, { provider: "openai", model: "gpt-6.3-astra", api: "responses" });
      x.begin();
      for (let i = 0; i < 14; i++) x.round("block" + i);
      x.end();
      x.capture();
      const total = x.meter.measure(x.session).totalTokens;
      x.engine.liveConfig = { ...x.engine.liveConfig, penroUsableWindow: total + 3000 };
      const state = x.engine.stateFor(x.agent);
      const plain = { ...x.agent.options, contextWindow: 262144 };
      const chained = { ...plain, previous_response_id: "prior" };
      function send(location) {
        const config = location === "header" ? chained : plain;
        x.append("request/header", { header: { config }, reason: "change" });
        x.append("request/context", location === "context" ? chained : plain);
        if (location === "response") {
          const model = { ...x.agent.options, kind: "model", replayState: { response: { previous_response_id: "prior" } } };
          x.notice({ ...plain, messages: [{ role: "assistant", source: model, content: [{ type: "text", text: "ok" }] }] });
        } else x.notice(location === "options" ? chained : plain);
      }
      changeControls(state, x.agent, pause);
      send(source);
      assert.equal(state.guardReason, "continuation");
      changeControls(state, x.agent, resume);
      send();
      const before = x.session.seq;
      const commit = t.mock.method(x.engine, "commitSelectedSpan");
      await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(x.session.seq, before);
      assert.equal(state.guardReason, "continuation");
      assert.equal(state.localCutCount ?? 0, 0);
    });
  }
}

test("a guarded local route cannot rewrite protected replay even without diagnostics", async t => {
  const x = await setup(t, { billingMode: "flat", appendOnlyReasoningGuard: "on" });
  x.begin();
  for (let i = 0; i < 14; i++) x.round("block" + i);
  x.end();
  x.capture();
  const total = x.meter.measure(x.session).totalTokens;
  x.engine.liveConfig = { ...x.engine.liveConfig, penroUsableWindow: total + 3000 };
  t.mock.method(x.engine, "recordDecision", () => false);
  assert.ok(x.engine.appendOnlyGuard(x.agent, { ...x.agent.options,
    messages: [{ role: "assistant", content: [{ type: "thinking", signature: "signed" }] }] }));
  const before = x.session.seq;
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  assert.equal(x.session.seq, before);
  assert.equal(x.engine.stateFor(x.agent).localCutCount ?? 0, 0);
});

test("cloud maintenance defers an active L3 grant and the four-step gap before a real cut", async t => {
  const x = await setup(t, { billingMode: "metered", minTokens: 20000 });
  x.begin();
  for (let i = 0; i < 18; i++) x.round("work" + i, "progress and observations\n".repeat(520));
  x.end();
  x.capture();
  x.notice({ contextWindow: 220000 });
  const c = x.controller();
  const total = x.meter.measure(x.session).totalTokens;
  assert.ok(total > 48000 && total < c.policy.cfg.usableWindow - c.brakingMargin);
  const finish = () => x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  c.grant = { end: x.session.seq };
  await finish();
  assert.equal(c.state.localCutCount ?? 0, 0);
  c.invalidateGrant();
  c.postL3Until = c.deadlineStep + 4;
  for (let i = 0; i < 4; i++) {
    await finish();
    assert.equal(c.state.localCutCount ?? 0, 0);
    c.steps++;
  }
  await finish();
  assert.ok(c.state.localCutCount > 0);
  assert.equal(c.postFoldUntil, c.deadlineStep + 4);
});

async function batchFixture(t, urgent = false) {
  const x = await setup(t);
  for (let i = 0; i < 6; i++) {
    x.begin("Complete phase " + i);
    x.round("stage" + i, "information\n".repeat(1800));
    x.end();
  }
  x.begin("Reconcile previous work.");
  const opts = { priceRates: [1, 1, 1], contextWindow: urgent ? 30000 : 200000 };
  for (let i = 0; i < 25 && !x.notice(opts).messages.length; i++) x.round("carry" + i, "ok");
  const c = x.controller();
  assert.ok(c.grant);
  const changes = [...c.grant.spans.keys()].map(start_id => ({ start_id, text: "Complete " + start_id }));
  return { x, c, changes };
}

// Keep the host's actual pairing, table classifier and notice generation.
// Pin the meter prices so the boundaries do not depend on tokenizer versions.
function priceRounds(t, x, prices, totalTokens = 48000, floor = 12000) {
  const measured = x.meter.measure(x.session);
  const nodes = measured.nodes.map(n => ({ ...n, tokens: prices.has(n.seq) ? prices.get(n.seq) - 10 : 10 }));
  t.mock.method(x.controller(), "measure", () => ({ ...measured, nodes, totalTokens }));
  assert.equal(minEconomicRelief(x.controller().policy.cfg.usableWindow), floor);
}

for (const penroPreset of ["latest", "experimental"]) {
  test(penroPreset + " cannot use a protected 21K active table to authorize 2170 tokens", async t => {
    const x = await setup(t, { penroPreset });
    const opts = { priceRates: [1, 1, 1], contextWindow: 200000 };
    x.begin();
    x.notice(opts);
    const c = x.controller();
    const small = x.round("small", "ordinary work");
    const table = x.round("table", "[[1,2],[3,4]]");
    for (let i = 0; i < 15; i++) x.round("tail" + i, "ok");
    priceRounds(t, x, new Map([[small.seq, 2170], [table.seq, 21000]]));
    c.policy.rentActive = 1e9;
    const decide = t.mock.method(c.policy, "decide");
    const request = x.notice(opts);
    const d = decide.mock.calls.at(-1).result;
    const protectedGroup = d.inventory.activeWorkNodes.find(g => g.seqs.includes(table.seq));
    assert.equal(protectedGroup.tokens, 21000);
    assert.equal(protectedGroup.foldable, false);
    assert.equal(request.messages.length, 0, c.grant?.notice);
    assert.equal(c.grant, null);
    assert.equal(d.shouldNotify, false);
    assert.ok(d.activeOlderTokens <= 2170);
    assert.ok(!d.authorizedIds.includes(protectedGroup.id));
  });

  for (const [prices, start, fit = MAX_ECON_FOLD_CHANGES] of [
    // Four small blocks cannot borrow the fifth one's relief. It must be
    // explicitly listed instead, displacing the first one from the grant.
    [[2170, 2170, 2170, 2170, 21000], 1],
    [Array(7).fill(2170), null],
    [[80000, 4000, 4000, 4000, 4000], 0],
    [[4000, 4000, 4000, 4000, 20000], 0],
    // Trimming to fit must still clear the floor. A single oversized notice cannot be sent.
    [[5000, 5000, 5000, 5000], 0, 3],
    [[17000], null, 0],
    // Both four-range totals give 12K net when priced as one checkpoint.
    // Separate rounding leaves 11,999 in the first case and 12,000 in the second.
    [[3258, 3258, 3258, 3270], null],
    [[3261, 3261, 3261, 3261], 0],
  ]) test(penroPreset + " prices the final routine ranges individually " + prices.join("/"), async t => {
    const x = await setup(t, { penroPreset });
    const opts = { priceRates: [1, 1, 1], contextWindow: 200000 };
    const costs = new Map();
    for (const [i, tokens] of prices.entries()) {
      x.begin("phase " + i);
      if (i === 0) x.notice(opts);
      costs.set(x.round("work" + i, "result").seq, tokens);
      x.end();
    }
    x.begin("continue");
    const c = x.controller();
    priceRounds(t, x, costs, Math.max(48000, prices.reduce((n, v) => n + v, 2600)));
    if (fit < MAX_ECON_FOLD_CHANGES)
      t.mock.method(c, "estimate", text => (text.match(/ tokens, work/g) ?? []).length > fit ? 801 : 800);
    c.policy.rentDone = 1e9;
    const decide = t.mock.method(c.policy, "decide");
    const request = x.notice(opts);
    assert.equal(decide.mock.callCount(), 1);
    const d = decide.mock.calls[0].result;
    assert.equal(d.mode, "done");
    assert.equal(request.messages.length, start === null ? 0 : 1);
    if (start === null) {
      assert.equal(c.grant, null);
      assert.ok(c.policy.rentDone >= 1e9);
      return;
    }
    const expected = d.candidateIds.slice(start, start + fit);
    assert.equal(expected.length, fit);
    assert.deepEqual([...c.grant.spans.keys()], expected);
    assert.deepEqual(c.grant.decision.authorizedIds, expected);
    assert.deepEqual(c.grant.decision.authorizedWorkIds, expected);
    for (const id of d.candidateIds) assert.equal(c.grant.notice.includes(id), expected.includes(id));
    assert.ok(c.estimate(c.grant.notice) <= 800);
    assert.equal(c.policy.rentDone, 0);
  });
}

test("DeepSeek-V4.1-Flash offers the oldest four completed ranges after 70 turns", async t => {
  const x = await setup(t, { penroUsableWindow: 800000 });
  const priceRates = [0.15, 0.003, 0.6];
  Object.assign(x.agent.options, { model: "deepseek-v4.1-flash", contextWindow: 1000000, priceRates });
  const costs = new Map();
  // Average ~7.5K per turn, with enough relief in the oldest four to clear 32K.
  for (let i = 0; i < 70; i++) {
    x.begin("phase " + i);
    if (!i) x.notice();
    costs.set(x.round("work" + i, "result").seq, i < 4 ? 10000 : 7350);
    x.end();
  }
  x.begin("continue");
  const c = x.controller();
  priceRounds(t, x, costs, 525810, 32000);
  assert.equal(c.policy.cfg.usableWindow, 800000);
  assert.deepEqual(c.policy.cfg.rates, priceRates);
  assert.equal(c.policy.settings.lambda, 2);
  const decide = t.mock.method(c.policy, "decide");
  for (let i = 0; i < 20; i++) {
    const request = x.notice();
    const d = decide.mock.calls.at(-1).result;
    if (d.mode === "done") {
      assert.equal(d.shouldNotify, true);
      assert.equal(d.urgent, false);
      assert.equal(d.inventory.completedNodes.length, 70);
      assert.equal(request.messages.length, 1);
      assert.match(c.grant.notice, /^<live_compact_notice>/);
      assert.ok(c.estimate(c.grant.notice) <= 800);
      assert.deepEqual([...c.grant.spans.keys()], d.inventory.completedNodes.slice(0, 4).map(g => g.id));
      return;
    }
    x.round("carry" + i, "ok");
  }
  assert.fail("expected a routine done decision");
});

test("a shifted routine window skips a tiny prefix and retries only the listed ranges", async t => {
  const x = await setup(t);
  const opts = { priceRates: [1, 0.1, 5], contextWindow: 200000 };
  const costs = new Map();
  for (const [i, tokens] of [2170, 2170, 2170, 2170, 21000].entries()) {
    x.begin("phase " + i);
    if (!i) x.notice(opts);
    costs.set(x.round("work" + i, "facts\n".repeat(1300)).seq, tokens);
    x.end();
  }
  x.begin("continue");
  costs.set(x.round("latest", "retained").seq, 2350);
  const c = x.controller();
  priceRounds(t, x, costs);
  for (let i = 0; i < 20 && !x.notice(opts).messages.length; i++) x.round("extra" + i, "ok");
  const original = c.grant;
  assert.ok(original);
  const [hidden, ...listed] = original.decision.inventory.completedNodes.map(g => g.id);
  assert.deepEqual([...original.allowed], listed);
  const outer = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [{ start_id: hidden, text: "skip" }] }, outer.exec),
    /Protected or stale range/);
  outer.finish();
  assert.equal(x.notice(opts).messages.length, 1);
  assert.ok(c.grant.retry);
  assert.deepEqual([...c.grant.allowed], listed);
  assert.deepEqual(c.grant.spans, original.spans);
});

test("hidden ranges cannot pay the minimum relief of a truncated economic offer", async t => {
  const x = await setup(t);
  for (let i = 0; i < 12; i++) {
    x.begin("Review design " + i);
    x.round("mesh" + i, "mesh point: 1 2 3\n".repeat(420));
    x.end();
  }
  x.begin("Keep current specifications.\n".repeat(1800));
  const opts = { priceRates: [1, 1, 1], contextWindow: 200000 };
  x.notice(opts);
  const c = x.controller();
  const decide = t.mock.method(c.policy, "decide");
  for (let i = 0; i < 12; i++) {
    x.round("more" + i, "ok");
    assert.equal(x.notice(opts).messages.length, 0);
  }
  assert.ok(decide.mock.calls.some(call => call.result.mode === "done" && call.result.candidateIds.length >= 12));
  assert.equal(c.grant, null);
});

test("routine and urgent grants cap visible and executable changes separately", async t => {
  const { x, c, changes } = await batchFixture(t);
  assert.equal(c.grant.decision.urgent, false);
  assert.equal(c.grant.maxChanges, MAX_ECON_FOLD_CHANGES);
  assert.equal(changes.length, 4);
  assert.match(c.grant.notice, /1–4 changes/);
  assert.equal(c.defersLocalCut, true);
  const outer = outerCall(x);
  await assert.rejects(x.context({ action: "fold", changes: [...changes, changes[0]] }, outer.exec), /Expected 1–4/);
  assert.equal(c.foldCallCount, 0);
  outer.finish();
  const urgent = await batchFixture(t, true);
  assert.ok(urgent.c.grant.decision.urgent);
  assert.equal(urgent.c.grant.maxChanges, 8);
  assert.ok(urgent.changes.length > 4);
});

test("a multi-range commit snapshots own fields once and counts one call across history restore", async t => {
  const { x, c, changes } = await batchFixture(t);
  const { bindStats, restoreStats } = await import("../penro-history.js");
  const { readCutStats, shadowDirectory } = await import("../shadow.js");
  let arrays = 0, fields = 0;
  const own = Object.create({ override: true });
  Object.defineProperties(own, {
    start_id: { get() { fields++; return changes[0].start_id; } },
    text: { get() { fields++; return "First group done"; } },
  });
  const outer = outerCall(x);
  const result = await x.context({ action: "fold", get changes() { arrays++; return [own, changes[1]]; } }, outer.exec);
  outer.finish();
  assert.deepEqual([arrays, fields], [1, 2]);
  assert.equal(result.folded.length, 2);
  assert.deepEqual([c.foldCallCount, c.stageFoldCount], [1, 2]);
  assert.equal(readCutStats(shadowDirectory()).foldCallCount, 1);
  const restored = { key: x.session.id };
  bindStats(restored, x.session);
  assert.ok(await restoreStats(restored, x.session, x.meter));
  assert.deepEqual([restored.foldCallCount, restored.stageFoldCount], [1, 2]);
  const base = c.deadlineStep;
  assert.equal(c.postFoldUntil, base + 8);
  const before = rents(c.policy);
  for (let i = 0; i < 8; i++) {
    x.notice({ priceRates: [1, 1, 1], contextWindow: 200000 });
    assert.equal(c.defersLocalCut, i < 4);
    assert.deepEqual(rents(c.policy), before);
    x.round("next" + i, "ok");
  }
  x.notice({ priceRates: [1, 1, 1], contextWindow: 200000 });
  assert.ok(c.policy.rentDone > before[0]);
});

for (const action of ["fold", "replace"]) test(action + " rejects mixed directions without writing", async t => {
  const { x, c, changes } = await batchFixture(t);
  const outer = outerCall(x), seq = x.session.seq;
  await assert.rejects(x.context({ action, queries: ["record"], changes }, outer.exec), /Remove queries and retry/);
  assert.equal(x.session.seq, seq);
  assert.equal(c.foldCallCount, 0);
});

test("find snapshots own queries and array entries once and rejects inherited queries", async t => {
  const x = await setup(t);
  x.begin();
  x.round("evidence", "known needle");
  x.end();
  x.begin();
  x.notice();
  let reads = 0, entries = 0;
  const values = [];
  Object.defineProperty(values, 0, { get() { entries++; return "needle"; } });
  const result = await x.context({ action: "find", get queries() { reads++; return values; } });
  assert.equal(result.matches.length, 1);
  assert.deepEqual([reads, entries], [1, 1]);
  const inherited = Object.create({ get queries() { throw Error("must not read prototype"); } });
  inherited.action = "find";
  await assert.rejects(x.context(inherited), /Expected 1–8 literal queries/);
  await assert.rejects(x.context({ action: "find", queries: ["needle"], changes: [] }), /Remove changes/);
});

for (const action of ["fold", "replace"]) test(action + " refuses empty queries and read-only fields", async t => {
  for (const extra of [{ queries: [] }, { query: "" }, { target: "fold:index" }, { offset: 0 }, { limit: 1 }, { column: 0 }]) {
    const { x, changes } = await batchFixture(t);
    const outer = outerCall(x), seq = x.session.seq;
    await assert.rejects(x.context({ action, changes, ...extra }, outer.exec), /send changes only/);
    assert.equal(x.session.seq, seq);
  }
});

test("source, tests and documentation contain no private model identifiers", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  // test/ci.py also exercises a source copy with no .git directory.
  const forbidden = /step[\s\-\u2010-\u2015\u2212_]*[5]|26[1]223/iu;
  const removed = /benchmark-dsh-(?:frontend-summary-1\.2\.0|summary-1\.1\.(?:17|19|23)|v130-paper-swe-longds)\.png/i;
  const clean = text => !forbidden.test(text.normalize("NFKC")) && !removed.test(text);
  function scan(dir) {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (file.name === ".git" || file.name === "node_modules") continue;
      assert.ok(clean(file.name), "restricted filename");
      const path = join(dir, file.name);
      if (file.isDirectory()) scan(path);
      if (!file.isFile()) continue;
      const bytes = readFileSync(path);
      if (!bytes.includes(0)) assert.ok(clean(bytes.toString("utf8")), path);
    }
  }
  scan(root);
});

test("#298 an endpoint-free hosted route keeps cloud economics before cache evidence", async t => {
  const route = { engine: "local", source: "unknown", provider: "hosted", model: "unlisted", baseURL: "" };
  assert.equal(resolveBillingRegime(route), "unlisted_cloud");
  for (const source of ["address", "provider", "config", "env"])
    assert.equal(resolveBillingRegime({ ...route, source }), "local");
  const x = await setup(t, { ...defaults, engineMode: "auto", billingMode: "auto", minTokens: 20000 });
  delete x.engine.engineFor;
  Object.assign(x.agent.options, { ...cloud, baseURL: "", contextWindow: 200000 });
  x.begin();
  x.round("hosted");
  x.end();
  const measure = x.meter.measure.bind(x.meter);
  t.mock.method(x.meter, "measure", (...args) => ({ ...measure(...args), totalTokens: 48000 }));
  const decisions = t.mock.method(x.engine, "recordDecision");
  await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  const row = decisions.mock.calls.map(call => call.arguments[1]).find(r => r.phase === "engine");
  assert.equal(row.source, "unknown");
  assert.equal(row.billingRegime, "unlisted_cloud");
  assert.equal(row.cacheEconomicsActive, true);
});

for (const changed of [false, true]) {
  test(`#298 stopping meter error ${changed ? "retries after new content" : "is logged once for the same tail"}`, async t => {
    const x = await setup(t, { localCut: true, billingMode: "auto" });
    const { engine, agent, session } = x;
    delete engine.engineFor;
    Object.assign(agent.options, cloud);
    x.begin();
    agent.status = "running";
    engine.scheduleCaptureCatchup = () => ({ finished: true, progressed: false, retryRequested: false });
    const failure = new TypeError("Invalid URL");
    const meter = t.mock.method(x.meter, "measure", () => { throw failure; });
    await engine.runTurnStoppingMaintenance(agent, x.signal, 1);
    agent.status = "idle";
    if (changed) x.round("additional", "new content");
    x.end();
    const end = session.seq - 1;
    engine.scheduleTurnEndMaintenance(agent, end, session.eventAt(end));
    await new Promise(resolve => setImmediate(resolve));
    await engine.stateFor(agent).maintenanceJob;
    assert.equal(engine.stateFor(agent).lastMaintenanceTurnEndSeq, end);
    const rows = readFileSync(join(x.root, "shadow", MAINTENANCE_NAME), "utf8").trim().split("\n").map(JSON.parse);
    const failures = rows.filter(row => row.result === "failed");
    assert.equal(failures.length, changed ? 2 : 1, JSON.stringify(rows));
    assert.equal(meter.mock.callCount(), failures.length);
    for (const row of failures) assert.equal(row.reason, "token-meter (hosted, no baseURL): Invalid URL");
    assert.throws(() => engine.measureSession(agent, { provider: "hosted", baseURL: "https://example.org" }),
      error => error.spineMeterError && error.cause === failure && error.message === "token-meter (hosted): Invalid URL");
  });
}
