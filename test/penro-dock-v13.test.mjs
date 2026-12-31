import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import vm from "node:vm";
import { registerLiveCompactDock } from "../penro-dock.js";
import { installControls, owns, ownsAutomatic } from "../penro-host.js";

const OWNER = { principal: { kind: "owner" } };
const API = "/api/live-compact/";
const snapshot = (sessionId = "session-a", extra = {}) => ({ sessionId, preset: "latest", frozen: false,
  sessionTotals: true,
  activeTokens: 42000, peakTokens: 96000, savedTokens: 54000, cacheHitRate: 0.75,
  cacheReadTokens: 90000, measuredPromptTokens: 120000, savedByLayer: { offloads: 30000, cuts: 8000, folds: 16000 },
  offloads: 7, cuts: 3, folds: 2, nativeCompactions: 1, tau: 10, offload_q: 0.125, window: 128000, ...extra });

function routesFor(controls = { getStatus: (id) => snapshot(id), action: ({ sessionId }) => snapshot(sessionId) },
  install = registerLiveCompactDock) {
  const routes = new Map();
  const host = { webServer: { register(route) {
    assert.equal(route.kind, "exact");
    assert.equal(route.auth, "required");
    assert.ok(!routes.has(route.path), "route names must be unique");
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } };
  const stop = install(host, controls);
  async function call(name, method, body, options = {}) {
    const bytes = body === undefined ? [] : [typeof body === "string" ? body : JSON.stringify(body)];
    const req = Object.assign(Readable.from(options.chunks ?? bytes), {
      method, url: options.url ?? API + name + "?sessionId=session-a",
      headers: options.headers ?? { "content-type": "application/json" },
    });
    const headers = {};
    const res = { statusCode: 0, setHeader(key, value) { headers[key] = value; }, end(value) { this.body = value; } };
    await routes.get(API + name).handler(req, res, Object.hasOwn(options, "peer") ? options.peer : OWNER);
    return { code: res.statusCode, headers, data: JSON.parse(res.body) };
  }
  return { routes, host, stop, call };
}

test("capacity is read-only and owner-only without a session", async () => {
  const { call, stop } = routesFor();
  assert.equal((await call("capacity", "GET", undefined, { peer: null })).code, 401);
  assert.equal((await call("capacity", "GET", undefined, { peer: { principal: { kind: "guest" } } })).code, 403);
  assert.equal((await call("capacity", "POST")).code, 405);
  const result = await call("capacity", "GET", undefined, { url: API + "capacity" });
  assert.equal(result.code, 200);
  assert.equal(result.data.defaultBytes, 268435456);
  assert.equal(result.headers["Cache-Control"], "no-store");
  stop();
});

test("dock routes are optional on old/headless hosts and their disposer is idempotent", () => {
  for (const host of [undefined, {}, { webServer: {} }, Object.defineProperty({}, "webServer", { get() { throw Error("unavailable"); } })]) {
    const stop = registerLiveCompactDock(host, {});
    assert.equal(typeof stop, "function");
    stop(); stop();
  }
  const { routes, stop } = routesFor();
  assert.deepEqual([...routes.keys()], [API + "capacity", API + "status", API + "action"]);
  stop(); stop();
  assert.equal(routes.size, 0);
});

test("route registration rolls back if a later route conflicts", () => {
  let live = 0;
  assert.throws(() => registerLiveCompactDock({ webServer: { register(route) {
    if (route.path.endsWith("action")) throw Error("occupied");
    live += 1;
    return () => { live -= 1; };
  } } }, { getStatus() {}, action() {} }), /occupied/);
  assert.equal(live, 0);
});

test("both routes require an authenticated owner before reaching session controls", async () => {
  let reads = 0, writes = 0;
  const { call } = routesFor({ getStatus() { reads++; }, action() { writes++; } });
  for (const peer of [undefined, {}, { principal: null }, { principal: { kind: "guest" } }, { principal: { kind: "member" } }]) {
    const code = peer?.principal ? 403 : 401;
    assert.equal((await call("status", "GET", undefined, { peer })).code, code);
    assert.equal((await call("action", "POST", { sessionId: "session-a", action: "freeze" }, { peer })).code, code);
  }
  assert.equal(reads, 0);
  assert.equal(writes, 0);
});

test("status returns the host snapshot with no-store and rejects invalid or unknown sessions", async () => {
  const { call } = routesFor({ getStatus: (id) => id === "session-a" ? snapshot() : null, action() {} });
  const result = await call("status", "GET");
  assert.equal(result.code, 200);
  assert.deepEqual(result.data, snapshot());
  assert.equal(result.headers["Cache-Control"], "no-store");
  assert.match(result.headers["Content-Type"], /application\/json/);
  for (const suffix of ["", "?sessionId=", "?sessionId=..", "?sessionId=../escape", "?sessionId=a%00b", "?sessionId=a%3Ab", "?sessionId=a&sessionId=b"]) {
    assert.equal((await call("status", "GET", undefined, { url: API + "status" + suffix })).code, 400);
  }
  assert.equal((await call("status", "GET", undefined, { url: API + "status?sessionId=unknown" })).code, 404);
  const wrongMethod = await call("status", "POST");
  assert.equal(wrongMethod.code, 405);
  assert.equal(wrongMethod.headers.Allow, "GET");
});

test("automatic ownership tolerates legacy mocks while controls require the bound engine", () => {
  const engine = { standDown: () => false };
  const other = {};
  const agent = { session: { id: "session-a" } };
  assert.equal(ownsAutomatic(engine, agent), true);
  assert.equal(owns(engine, agent), false);
  agent.ctx = { compaction: engine };
  assert.equal(ownsAutomatic(engine, agent), true);
  assert.equal(owns(engine, agent), true);
  agent.ctx.compaction = other;
  assert.equal(ownsAutomatic(engine, agent), false);
  assert.equal(owns(engine, agent), false);
  const proxy = { [Symbol.for("cordis.original")]: engine };
  agent.ctx = { get: name => name === "agentPresets"
    ? { serviceFor: (target, service) => {
      assert.equal(target, agent);
      assert.equal(service, "compaction");
      return proxy;
    } } : other };
  assert.equal(ownsAutomatic(engine, agent), true);
  assert.equal(owns(engine, agent), true);
  agent.ctx = { get: name => name === "agentPresets" ? { serviceFor: () => undefined } : engine };
  assert.equal(ownsAutomatic(proxy, agent), true);
  assert.equal(owns(engine, agent), true);
  agent.ctx = { get: () => undefined };
  assert.equal(ownsAutomatic(engine, agent), false);
  assert.equal(owns(engine, agent), false);
});

function residentRoutes({ agent, stat = async () => undefined } = {}) {
  let stateReads = 0, storageReads = 0, command;
  const engine = { liveConfig: {}, ctx: {}, sessionState: new Map(), standDown: () => false,
    stateFor() { stateReads++; throw Error("Unmanaged agents must not create Live Compact state"); } };
  const routes = routesFor(undefined, host => {
    engine.hostService = name => name === "webServer" ? host.webServer :
      name === "agents" ? { get: id => agent?.session?.id === id ? agent : undefined } :
      name === "sessionPersistence" ? { stat: id => { storageReads++; return stat(id); } } :
      name === "commands" ? { register(definition) { command = definition; return () => { command = undefined; }; } } : undefined;
    return installControls(engine, { liveAgent: () => undefined });
  });
  return { ...routes, engine, setAgent(value) { agent = value; },
    counts: () => ({ stateReads, storageReads }), slash: rawInput => command.handler({ agent, rawInput }) };
}

const unmanaged = sessionId => ({ sessionId, managed: false, showStatusPill: false, reason: "other-compaction-engine" });

test("#190 resident sessions owned by another engine return a hidden status and reject controls", async () => {
  const other = {};
  for (const ctx of [{ compaction: other }, { get: name => name === "compaction" ? other : undefined },
    { get: name => name === "agentPresets" ? { serviceFor: () => other } : undefined },
    { get: name => name === "compaction" ? { [Symbol.for("cordis.original")]: other } : undefined }]) {
    const sessionId = "session-a";
    const dock = residentRoutes({ agent: { session: { id: sessionId }, ctx } });
    const status = await dock.call("status", "GET");
    assert.equal(status.code, 200);
    assert.deepEqual(status.data, unmanaged(sessionId));
    assert.equal(status.headers["Cache-Control"], "no-store");
    for (const action of ["freeze", "disable", "preset"]) {
      assert.equal((await dock.call("action", "POST", { sessionId, action, preset: "latest" })).code, 404);
    }
    const slash = await dock.slash("status");
    assert.equal(slash.kind, "error");
    assert.match(slash.text, /managed by another compaction engine.*other-compaction-engine/);
    assert.equal((await dock.slash("freeze")).kind, "error");
    assert.deepEqual(dock.counts(), { stateReads: 0, storageReads: 0 });
    const missing = await dock.call("status", "GET", undefined, { url: API + "status?sessionId=missing" });
    assert.equal(missing.code, 404);
    assert.deepEqual(missing.data, { error: "Session not found" });
    assert.deepEqual(dock.counts(), { stateReads: 0, storageReads: 1 });
    dock.stop();
  }
});

test("#190 missing or unstable compaction bindings retain the prior unavailable response", async () => {
  for (const ctx of [undefined, { get: () => undefined }, { get: () => ({}) }]) {
    const dock = residentRoutes({ agent: { session: { id: "session-a" }, ctx } });
    const status = await dock.call("status", "GET");
    assert.equal(status.code, 404);
    assert.deepEqual(status.data, { error: "Session not found" });
    assert.deepEqual(dock.counts(), { stateReads: 0, storageReads: 0 });
    dock.stop();
  }
});

test("#190 a shared dock still finds a later managed engine before reporting an unmanaged session", async () => {
  const session = { id: "session-a", seq: 0 };
  const dock = residentRoutes({ agent: { session, ctx: { compaction: {} } } });
  const state = { key: session.id, statsPrefix: { session: new WeakRef(session), end: 0,
    cuts: { count: 0, saved: 0 }, native: 0 } };
  state.penro = { state, policy: { getReuseTau: () => 10, getOffloadPrior: () => 0.125 }, contextWindow: 128000 };
  const managed = { liveConfig: {}, ctx: { tokenMeter: { measure: () => ({ totalTokens: 1200 }) } },
    sessionState: new Map([[session.id, state]]), stateFor: () => state, standDown: () => false };
  const agent = { session, ctx: { compaction: managed } };
  managed.hostService = name => name === "agents" ? { get: () => agent } : dock.engine.hostService(name);
  const stop = installControls(managed, { liveAgent: () => undefined });
  const status = await dock.call("status", "GET");
  assert.equal(status.code, 200);
  assert.equal(status.data.sessionId, session.id);
  assert.equal(status.data.showStatusPill, true);
  assert.equal(status.data.sessionTotals, true);
  assert.equal(status.data.activeTokens, 1200);
  assert.equal(status.data.reason, undefined);
  assert.deepEqual(dock.counts(), { stateReads: 0, storageReads: 0 });
  stop();
  dock.stop();
});

test("#190 a resident binding to another engine wins a pending stored-session lookup", async () => {
  let finish;
  const sessionId = "session-a";
  const dock = residentRoutes({ stat: () => new Promise(resolve => { finish = resolve; }) });
  const pending = dock.call("status", "GET");
  dock.setAgent({ session: { id: sessionId }, ctx: { compaction: {} } });
  finish({ header: { id: sessionId, cwd: "." } });
  const status = await pending;
  assert.equal(status.code, 200);
  assert.deepEqual(status.data, unmanaged(sessionId));
  assert.deepEqual(dock.counts(), { stateReads: 0, storageReads: 1 });
  dock.stop();
});

test("actions switch all presets and freeze state for only the named session", async () => {
  const states = new Map(["session-a", "session-b"].map((id) => [id, snapshot(id)]));
  const commands = [];
  const { call } = routesFor({ getStatus: (id) => states.get(id) ?? null, action(command) {
    commands.push(command);
    const current = states.get(command.sessionId);
    if (!current) return null;
    if (command.action === "preset") current.preset = command.preset;
    else current.frozen = command.action === "freeze";
    return { ...current };
  } });
  for (const preset of ["latest", "paper-v1", "experimental"]) {
    const result = await call("action", "POST", { sessionId: "session-a", action: "preset", preset });
    assert.equal(result.code, 200);
    assert.equal(result.data.preset, preset);
  }
  for (const action of ["freeze", "unfreeze"]) {
    const result = await call("action", "POST", { sessionId: "session-a", action });
    assert.equal(result.code, 200);
    assert.equal(result.data.frozen, action === "freeze");
  }
  assert.deepEqual(states.get("session-b"), snapshot("session-b"));
  assert.equal(commands.length, 5);
  assert.equal((await call("action", "POST", { sessionId: "unknown", action: "freeze" })).code, 404);
  const wrongMethod = await call("action", "GET");
  assert.equal(wrongMethod.code, 405);
  assert.equal(wrongMethod.headers.Allow, "POST");
});

test("actions cap real bytes and validate JSON content, session, action and preset", async () => {
  let writes = 0;
  const { call } = routesFor({ getStatus() {}, action() { writes++; } });
  for (const body of ["{", "null", "[]", "true", "123", {}, { action: "freeze" },
    { sessionId: "..", action: "freeze" }, { sessionId: "session-a", action: "delete" },
    { sessionId: "session-a", action: "preset", preset: "unknown" }, { sessionId: "session-a", action: "preset" }]) {
    assert.equal((await call("action", "POST", body)).code, 400);
  }
  assert.equal((await call("action", "POST", " ".repeat(8193))).code, 413);
  assert.equal((await call("action", "POST", "\"" + "界".repeat(2800) + "\"")).code, 413);
  for (const headers of [{}, { "content-type": "text/plain" }]) {
    assert.equal((await call("action", "POST", { sessionId: "session-a", action: "freeze" }, { headers })).code, 415);
  }
  assert.equal(writes, 0);
});

test("request read failures and host errors return bounded messages", async () => {
  const { call } = routesFor({ getStatus() { throw Error("private implementation detail"); },
    action() { throw Error("private implementation detail"); } });
  for (const result of [await call("status", "GET"), await call("action", "POST", { sessionId: "session-a", action: "freeze" })]) {
    assert.equal(result.code, 500);
    assert.doesNotMatch(result.data.error, /private implementation detail/);
  }
  const chunks = (async function* () { throw Error("broken stream"); })();
  assert.equal((await call("action", "POST", undefined, { chunks })).code, 400);
});

const clientSource = readFileSync(new URL("../client/live-compact-dock.js", import.meta.url), "utf8");
const childrenOf = (node) => node && typeof node === "object" ? node.props?.children ?? [] : [];
const textOf = (node) => Array.isArray(node) ? node.map(textOf).join("") :
  node == null || typeof node === "boolean" ? "" : typeof node === "object" ? textOf(childrenOf(node)) : String(node);
const all = (node, match) => Array.isArray(node) ? node.flatMap((child) => all(child, match)) :
  !node || typeof node !== "object" ? [] : [...(match(node) ? [node] : []), ...all(childrenOf(node), match)];
const button = (tree, label) => all(tree, (node) => node.type === "button" && textOf(node) === label)[0];

// Small hook/DOM contract double: no browser, server, React package, or timers are started.
function clientHarness({ portal = true, width = 1000, language = "en", scope } = {}) {
  const hooks = [], effects = [], timers = new Map(), requests = [], listeners = { document: new Map(), window: new Map() };
  let cursor = 0, dirty = false, tree, props = {}, Component, definition, timerId = 0, stopped = false, focused = false;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const React = {
    // Render the selected slot's pill. The visibility transition has its own test.
    useSyncExternalStore: () => true, useLayoutEffect() {},
    createElement: (type, attributes, ...children) => ({ type, props: { ...attributes, children } }), memo: (fn) => fn,
    useState(initial) {
      const i = cursor++;
      if (!hooks[i]) hooks[i] = { value: initial };
      return [hooks[i].value, (next) => {
        const value = typeof next === "function" ? next(hooks[i].value) : next;
        if (!Object.is(value, hooks[i].value)) { hooks[i].value = value; dirty = true; }
      }];
    },
    useRef(initial) { const i = cursor++; return hooks[i] ??= { current: initial }; },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!same(hooks[i]?.deps, deps)) hooks[i] = { value: fn, deps };
      return hooks[i].value;
    },
    useEffect(effect, deps) {
      const i = cursor++;
      if (!same(hooks[i]?.deps, deps)) effects.push(() => {
        hooks[i]?.cleanup?.();
        hooks[i] = { deps, cleanup: effect() };
      });
    },
  };
  const target = (kind) => ({
    addEventListener(name, fn) { if (!listeners[kind].has(name)) listeners[kind].set(name, new Set()); listeners[kind].get(name).add(fn); },
    removeEventListener(name, fn) { listeners[kind].get(name)?.delete(fn); },
  });
  const document = { ...target("document"), hidden: false, body: {} };
  const window = { ...target("window"), innerWidth: width, innerHeight: 700 };
  const context = vm.createContext({ document, window, AbortController,
    setInterval(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; }, clearInterval(id) { timers.delete(id); },
    fetch(url, options) { return new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })); },
  });
  vm.runInContext(clientSource, context);
  const dicts = {};
  const ctx = { locale: { register(name, translations) {
    dicts[name] = translations;
    return () => { delete dicts[name]; };
  } }, slots: {
    inject(_name, install) { return install(); },
    register(entry, component) {
      if (entry.name === "conversation.composer.dock") { definition = entry; Component = component; }
      return () => { stopped = true; };
    },
  }, effect: (install) => install() };
  const stop = context.registerLiveCompactPill(ctx, (name) => {
    if (name === "react") return React;
    if (name === "react-dom" && portal) return { createPortal: (node) => ({ type: "portal", props: { children: [node] } }) };
    throw Error("Optional module unavailable: " + name);
  }, scope);
  function render(next = props) {
    props = next; cursor = 0; dirty = false;
    const slot = Component({ ...props, t: (key) => dicts[definition.locale][language][key] });
    const pill = typeof slot.type === "function" ? slot : slot.props.children[1];
    tree = pill.type(pill.props);
    for (const node of all(tree, (item) => item.props.ref)) {
      node.props.ref.current ??= { getBoundingClientRect: () => ({ left: 50, width: 120, top: 600, bottom: 620 }),
        contains(value) { return value === this; }, focus() { focused = true; document.activeElement = this; } };
    }
    while (effects.length) effects.shift()();
    return tree;
  }
  async function flush() { for (let i = 0; i < 12; i++) { await Promise.resolve(); if (dirty) render(); } }
  const emit = (kind, name, event = {}) => { for (const fn of listeners[kind].get(name) ?? []) fn(event); };
  return { render, flush, requests, timers, document, window, definition, stop,
    tree: () => tree, stopped: () => stopped, focused: () => focused,
    respond(index, data, status = 200) { requests[index].resolve({ ok: status >= 200 && status < 300, status, json: async () => data }); },
    tick() { for (const timer of timers.values()) timer.fn(); }, emit,
    unmount() { for (const hook of hooks) hook?.cleanup?.(); stop?.(); },
    listenerCount() { return [...listeners.document.values(), ...listeners.window.values()].reduce((sum, set) => sum + set.size, 0); },
  };
}

const liveProps = (sessionId = "session-a", running = true) => ({ sessionId,
  useSession: (select) => select({ running }), useProjection: () => undefined });
async function readyClient(options) {
  const client = clientHarness(options);
  client.render(liveProps());
  client.respond(0, snapshot());
  await client.flush();
  return client;
}
async function openPanel(client) {
  all(client.tree(), (node) => node.props["aria-haspopup"] === "dialog")[0].props.onClick();
  await client.flush();
  return all(client.tree(), (node) => node.props["data-live-compact-popover"])[0];
}
async function confirmFreeze(client) {
  button(client.tree(), "Freeze").props.onClick();
  await client.flush();
  button(client.tree(), "Confirm freeze").props.onClick();
}

test("client source is a plain optional registration function with a separate slot namespace", () => {
  const context = vm.createContext({});
  vm.runInContext(clientSource, context);
  const noImport = () => { throw Error("headless registration must not import client packages"); };
  context.registerLiveCompactPill({}, noImport);
  context.registerLiveCompactPill(Object.defineProperty({}, "slots", { get() { throw Error("not available"); } }), noImport);
  context.registerLiveCompactPill({ slots: {} }, noImport);
  const client = clientHarness();
  assert.equal(client.definition.id, "dsh-live-compact-status");
  assert.equal(client.definition.name, "conversation.composer.dock");
  client.stop();
  assert.equal(client.stopped(), true);
});

test("unknown or unserved dock slots always give the host effect a safe disposer", () => {
  const context = vm.createContext({});
  vm.runInContext(clientSource, context);
  for (const slots of [
    { inject() {}, register() {} },
    { inject() { throw Error("unknown slot"); }, register() {} },
    { inject(_name, install) { return install(); }, register() { throw Error("unknown slot"); } },
    { inject(_name, install) { return install(); }, register() {} },
  ]) {
    let cleanup;
    const stop = context.registerLiveCompactPill({ slots, effect(install) {
      cleanup = install();
      assert.equal(typeof cleanup, "function");
      return cleanup;
    } }, (name) => {
      if (name === "react") return { createElement() {} };
      throw Error("optional module unavailable");
    });
    assert.equal(typeof stop, "function");
    assert.doesNotThrow(() => { cleanup(); stop(); });
  }
});

test("pill polls the active session and displays live token and KV cache metrics", async () => {
  const client = clientHarness();
  assert.equal(client.render(liveProps()), null);
  assert.equal(client.requests[0].url, API + "status?sessionId=session-a");
  assert.equal(client.requests[0].options.credentials, "same-origin");
  assert.equal(client.requests[0].options.cache, "no-store");
  client.respond(0, snapshot());
  await client.flush();
  assert.match(textOf(client.tree()), /42K \/ 96K · −54K · KV 75%/);
  assert.deepEqual([...client.timers.values()].map((timer) => timer.ms), [2000]);
  const changedProps = { ...liveProps(), useProjection: (key) => key === "tokenUsage" ? { cacheReadTokens: 2000 } : undefined };
  client.render(changedProps);
  assert.equal(client.requests.length, 2);
  client.respond(1, snapshot("session-a", { activeTokens: 48000, cacheHitRate: null }));
  await client.flush();
  assert.match(textOf(client.tree()), /48K \/ 96K · −54K · KV —/);
  client.render(liveProps("session-a", false));
  assert.deepEqual([...client.timers.values()].map((timer) => timer.ms), [8000]);
  client.unmount();
});

test("popover shows all layers and performs preset, freeze and unfreeze actions", async () => {
  const client = await readyClient();
  const panel = await openPanel(client);
  for (const label of ["Context window", "Peak", "Estimated savings", "Cache reads / measured input90K / 120K",
    "Reuse interval (steps)", "Est. reread probability"]) assert.ok(textOf(panel).includes(label), label);
  assert.deepEqual(all(panel, (n) => n.type === "tr").slice(1).map(row => childrenOf(row).map(textOf)), [
    ["L1 Offloads", "7", "30K"], ["L2 Local cuts", "3", "8K"],
    ["L3 Stage folds", "2", "16K"], ["Native compactions", "1", "—"],
  ]);
  assert.ok(textOf(panel).includes("12.5%"));
  const details = all(panel, (n) => n.type === "details")[0];
  assert.ok(!details.props.open);
  for (const preset of ["Automatic", "Paper baseline", "Experimental"]) assert.ok(button(details, preset));
  assert.equal(client.requests.length, 1, "opening the panel must not pin the policy");
  button(details, "Paper baseline").props.onClick();
  button(details, "Paper baseline").props.onClick();
  await client.flush();
  assert.equal(client.requests.length, 2, "a rapid duplicate click must not send two mutations");
  assert.deepEqual(JSON.parse(client.requests[1].options.body), { sessionId: "session-a", action: "preset", preset: "paper-v1" });
  assert.equal(client.requests[1].options.credentials, "same-origin");
  assert.equal(client.requests[1].options.headers["Content-Type"], "application/json");
  assert.equal(button(client.tree(), "Freeze").props.disabled, true);
  client.respond(1, snapshot("session-a", { preset: "paper-v1" }));
  await client.flush();
  assert.equal(button(client.tree(), "Paper baseline").props["aria-pressed"], true);
  await confirmFreeze(client);
  assert.equal(JSON.parse(client.requests[2].options.body).action, "freeze");
  client.respond(2, snapshot("session-a", { preset: "paper-v1", frozen: true }));
  await client.flush();
  assert.match(textOf(all(client.tree(), (n) => n.props["aria-haspopup"] === "dialog")[0]), /frozen/);
  button(client.tree(), "Unfreeze").props.onClick();
  assert.equal(JSON.parse(client.requests[3].options.body).action, "unfreeze");
  client.respond(3, snapshot("session-a", { preset: "paper-v1" }));
  await client.flush();
  assert.ok(button(client.tree(), "Freeze"));
  client.unmount();
});

test("opening or dismissing the freeze prompt never sends a mutation", async () => {
  const client = await readyClient();
  await openPanel(client);
  for (const method of ["Cancel", "Escape", "outside"]) {
    button(client.tree(), "Freeze").props.onClick();
    await client.flush();
    assert.ok(button(client.tree(), "Confirm freeze"));
    if (method === "Cancel") button(client.tree(), "Cancel").props.onClick();
    else if (method === "Escape") client.emit("document", "keydown", { key: "Escape" });
    else client.emit("document", "pointerdown", { target: {} });
    await client.flush();
    if (method === "outside") await openPanel(client);
    assert.equal(button(client.tree(), "Confirm freeze"), undefined);
    assert.ok(button(client.tree(), "Freeze"));
    assert.equal(client.requests.length, 1);
  }
  button(client.tree(), "Freeze").props.onClick();
  await client.flush();
  client.render(liveProps("session-b"));
  client.respond(1, snapshot("session-b"));
  await client.flush();
  const panel = await openPanel(client);
  assert.equal(button(panel, "Confirm freeze"), undefined);
  assert.ok(client.requests.every(r => !r.options.body));
  client.unmount();
});

test("the dock can return a pinned policy to the configured default and tolerate older hosts", async () => {
  const client = await readyClient();
  const panel = await openPanel(client);
  assert.doesNotMatch(textOf(panel), /Using defaults|This session|Use defaults/);
  button(panel, "Paper baseline").props.onClick();
  client.respond(1, snapshot("session-a", { preset: "paper-v1", presetOverride: true, defaultPreset: "experimental" }));
  await client.flush();
  assert.match(textOf(client.tree()), /Paper baseline · This session/);
  button(client.tree(), "Use defaults · Experimental").props.onClick();
  assert.deepEqual(JSON.parse(client.requests[2].options.body), { sessionId: "session-a", action: "preset", preset: "inherit" });
  client.respond(2, snapshot("session-a", { preset: "experimental", presetOverride: false, defaultPreset: "experimental" }));
  await client.flush();
  assert.match(textOf(client.tree()), /Experimental · Using defaults/);
  assert.equal(button(client.tree(), "Use defaults · Experimental"), undefined);
  assert.equal(button(client.tree(), "Experimental").props["aria-pressed"], false);
  client.unmount();
});

test("Chinese dock labels keep the reading inline and send the original preset identifiers", async () => {
  const client = await readyClient({ width: 350, language: "zh" });
  const trigger = all(client.tree(), (n) => n.props["aria-haspopup"] === "dialog")[0];
  assert.equal(textOf(trigger), "42K / 96K · −54K · 命中 75%");
  assert.match(trigger.props.title, /当前用量 42K · 峰值 96K · 上下文窗口 128K/);
  assert.equal(all(trigger, (n) => n.type === "svg" && n.props["aria-hidden"]).length, 1);
  const panel = await openPanel(client);
  assert.equal(panel.props["aria-label"], "会话压缩");
  assert.equal(panel.props.tabIndex, -1);
  assert.ok(textOf(panel).includes("处理次数13"));
  assert.ok(textOf(panel).includes("本会话累计"));
  for (const key of ["上下文窗口", "峰值", "预计节省", "缓存读取 / 统计输入", "L1 入站归档", "L2 本地小切", "L3 阶段折叠",
    "原生压缩", "压缩策略", "自动调节", "高级设置", "复用间隔", "预计回读概率", "暂停压缩"]) assert.ok(textOf(panel).includes(key), key);
  const details = all(panel, n => n.type === "details")[0];
  assert.ok(!details.props.open);
  const disable = button(details, "禁用本会话动态压缩");
  assert.ok(disable);
  assert.equal(all(details, n => n.props.id === disable.props["aria-describedby"]).length, 1);
  assert.equal(button(panel, "禁用本会话"), undefined);
  const actions = all(panel, n => n.props.className === "lc-actions")[0];
  assert.equal(textOf(actions), "暂停压缩");
  assert.equal(button(details, "暂停压缩"), undefined);
  assert.doesNotMatch(textOf(panel), /offload_q|Freeze|paper-v1|latest|experimental/);
  const bars = all(panel, (n) => n.props.className === "lc-track");
  assert.deepEqual(bars.map((n) => n.props.children[0].props.style.width), ["32.8125%"]);
  button(panel, "论文基准").props.onClick();
  await client.flush();
  assert.equal(JSON.parse(client.requests[1].options.body).preset, "paper-v1");
  client.respond(1, { error: "Forbidden" }, 403);
  await client.flush();
  assert.match(textOf(client.tree()), /仅会话所有者可更改设置/);
  button(client.tree(), "暂停压缩").props.onClick();
  await client.flush();
  assert.equal(client.requests.length, 2);
  button(client.tree(), "确认暂停").props.onClick();
  assert.equal(JSON.parse(client.requests[2].options.body).action, "freeze");
  client.respond(2, snapshot("session-a", { frozen: true }));
  await client.flush();
  assert.ok(button(client.tree(), "恢复压缩"));
  assert.match(textOf(client.tree()), /已暂停/);
  client.unmount();
});

test("missing usage does not imply a zero hit rate or a full window", async () => {
  const client = clientHarness();
  client.render(liveProps());
  client.respond(0, snapshot("session-a", { window: null, cacheHitRate: null,
    sessionTotals: undefined,
    cacheReadTokens: undefined, measuredPromptTokens: undefined, savedByLayer: undefined,
    offloads: 0, cuts: 0, folds: 0, nativeCompactions: 0 }));
  await client.flush();
  const panel = await openPanel(client);
  assert.equal(all(panel, (n) => n.props.className?.includes("lc-track")).length, 0);
  assert.ok(textOf(panel).includes("Cache reads / measured input—"));
  assert.ok(textOf(panel).includes("Since takeover"));
  assert.deepEqual(all(panel, (n) => n.type === "td").map(textOf), ["0", "—", "0", "—", "0", "—", "0", "—"]);
  client.tick();
  client.respond(1, snapshot("session-a", { window: 20000, cacheHitRate: 0, cacheReadTokens: 0 }));
  await client.flush();
  const bars = all(client.tree(), (n) => n.props.className === "lc-track");
  assert.deepEqual(bars.map((n) => n.props.children[0].props.style.width), ["100%"]);
  assert.ok(textOf(client.tree()).includes("Cache reads / measured input0 / 120K"));
  client.unmount();
});

const prefixDetails = tree => all(tree, n => n.type === "details" && n.props.className === "lc-prefix-cache")[0];
async function refreshPrefix(client, firstStepPrefix, extra = {}) {
  client.tick();
  client.respond(client.requests.length - 1, snapshot("session-a", { firstStepPrefix, ...extra }));
  await client.flush();
  return prefixDetails(client.tree());
}

async function toggleChildren(client, open) {
  const details = all(client.tree(), n => n.props.className === "lc-children")[0];
  details.props.onToggle({ currentTarget: { open } });
  await client.flush();
}

test("the child list weights measured input, keeps misses and cannot leak into another session", async () => {
  const client = clientHarness({ language: "zh" });
  const receipt = (name, cacheReadTokens, measuredPromptTokens) => ({ name, state: "observed",
    skills: true, instructions: false, cacheReadTokens, measuredPromptTokens });
  const children = [receipt("small", 0, 100), receipt("big", 810, 900), receipt("no-data", null, null),
    receipt("invalid", 11, 10), { state: "inherited" }, { state: "pending" }, { state: "unavailable" },
    { ...receipt("absent", 900, 900), state: "absent" }];
  const root = snapshot("session-a", { childCount: children.length, firstStepPrefix: receipt("root", 0, 10) });
  client.render(liveProps());
  client.respond(0, root);
  await client.flush();
  assert.equal(client.requests.length, 1);
  await openPanel(client);
  assert.equal(client.requests.length, 1);
  await toggleChildren(client, true);
  assert.equal(client.requests[1].url, API + "status?sessionId=session-a&details=1");
  client.respond(1, { ...root, children });
  await client.flush();
  const tree = client.tree();
  assert.match(textOf(prefixDetails(tree)), /首步命中 0%/);
  const childText = textOf(all(tree, n => n.props.className === "lc-children")[0]);
  assert.match(childText, /子代理首轮缓存 · 8合计命中 81.0%/);
  assert.match(childText, /small0 \/ 1000%.*big810 \/ 90090.0%.*未上报.*继承历史.*等待首步.*无法读取.*未前置/);
  assert.match(childText, /已统计 2 \/ 8810 \/ 1,000/);
  assert.match(textOf(tree), /90K \/ 120K/);
  client.tick();
  client.render(liveProps("session-b"));
  assert.ok(client.requests[2].options.signal.aborted);
  client.respond(2, { ...root, children });
  client.respond(3, snapshot("session-b"));
  await client.flush();
  assert.doesNotMatch(textOf(await openPanel(client)), /small|big|子代理首轮缓存|51.2%/);
  client.unmount();
});

test("inspecting stored subagent statistics is opt-in, read-only and collapses back to a cheap poll", async () => {
  const client = clientHarness({ language: "zh" });
  const header = { sessionId: "session-a", cold: true, inspectStored: true, storedChild: true };
  client.render(liveProps());
  client.respond(0, header);
  await client.flush();
  await openPanel(client);
  assert.match(client.requests[1].url, /&details=history$/);
  client.respond(1, { ...header, historyUnavailable: true });
  await client.flush();
  assert.match(textOf(client.tree()), /暂时无法读取/);
  button(client.tree(), "刷新").props.onClick();
  await client.flush();
  client.respond(2, { ...header, readOnly: true, partial: true,
    firstStepPrefix: { state: "observed", skills: true, cacheReadTokens: 73, measuredPromptTokens: 100 } });
  await client.flush();
  assert.match(textOf(client.tree()), /首步命中 73.0%.*未恢复分层/);
  assert.doesNotMatch(textOf(client.tree()), /处理次数|暂停压缩|高级设置|预计节省/);
  client.emit("document", "keydown", { key: "Escape" });
  await client.flush();
  assert.equal(client.requests.length, 3);
  client.tick();
  assert.equal(client.requests[3].url, API + "status?sessionId=session-a");
  assert.ok(client.requests.every(r => r.options.method !== "POST"));
  client.unmount();
});


test("an unmanaged detail retires old reads but keeps the ownership probe for this session", async () => {
  for (const history of [false, true]) {
    const client = clientHarness();
    const id = "session-a";
    client.render(liveProps());
    client.respond(0, history
      ? { sessionId: id, storedChild: true, cold: true, inspectStored: true }
      : snapshot(id, { childCount: 1, firstStepPrefixEnabled: true }));
    await client.flush();
    client.tick();
    await openPanel(client);
    if (!history) await toggleChildren(client, true);
    assert.ok(client.requests[2].url.endsWith(history ? "details=history" : "details=1"));
    client.respond(2, unmanaged(id));
    await client.flush();
    assert.equal(client.tree(), null);
    assert.equal(client.requests[1].options.signal.aborted, true);
    client.respond(1, snapshot(id));
    await client.flush();
    assert.equal(client.tree(), null);
    assert.deepEqual([...client.timers.values()].map(timer => timer.ms), [8000]);
    client.tick();
    assert.equal(client.requests[3].url, API + "status?sessionId=" + id);
    client.respond(3, snapshot(id, { activeTokens: 8000 }));
    await client.flush();
    assert.match(textOf(client.tree()), /8K \/ 96K/);
    assert.equal(all(client.tree(), n => n.props.role === "dialog").length, 0);
    assert.equal(client.requests.length, 4);
    client.unmount();
  }
});

test("a details veto invalidates an older poll and ends refreshes only for this view", async () => {
  for (const code of [200, 401, 403]) {
    const client = clientHarness();
    const header = { sessionId: "session-a", cold: true, inspectStored: true, storedChild: true };
    client.render(liveProps());
    client.respond(0, header);
    await client.flush();
    client.tick();
    await openPanel(client);
    assert.match(client.requests[2].url, /details=history$/);
    client.respond(2, { sessionId: "session-a", showStatusPill: false }, code);
    await client.flush();
    assert.equal(client.tree(), null);
    client.respond(1, snapshot("session-a"));
    await client.flush();
    assert.equal(client.tree() === null, true, "an old header must not redisplay a denied panel");
    assert.equal(client.requests[1].options.signal.aborted, true);
    client.tick();
    client.emit("document", "visibilitychange");
    assert.equal(client.requests.length, 3);
    client.render(liveProps("session-b"));
    await client.flush();
    assert.match(client.requests[3].url, /sessionId=session-b/);
    client.respond(3, snapshot("session-b"));
    await client.flush();
    assert.ok(client.tree());
    client.unmount();
  }
});

test("a list veto also retires a pending action response without touching another session", async () => {
  const client = clientHarness();
  const root = snapshot("session-a", { firstStepPrefixEnabled: true, childCount: 1 });
  client.render(liveProps());
  client.respond(0, root);
  await client.flush();
  await openPanel(client);
  await toggleChildren(client, true);
  await confirmFreeze(client);
  assert.match(client.requests[1].url, /details=1$/);
  assert.equal(client.requests[2].options.method, "POST");
  client.respond(1, {}, 403);
  await client.flush();
  assert.equal(client.tree(), null);
  assert.equal(client.requests[2].options.signal.aborted, true);
  client.respond(2, { ...root, frozen: true });
  await client.flush();
  assert.equal(client.tree() === null, true);
  client.tick();
  assert.equal(client.requests.length, 3);
  client.unmount();
});

test("a collapsed list does no work and a failed details request never triggers a header loop", async () => {
  for (const status of [401, 403, 404, 500]) {
    const client = clientHarness({ language: "zh" });
    const root = snapshot("session-a", { firstStepPrefixEnabled: true, childCount: 1 });
    client.render(liveProps());
    client.respond(0, root);
    await client.flush();
    await openPanel(client);
    client.tick();
    assert.equal(client.requests[1].url, API + "status?sessionId=session-a");
    client.respond(1, root);
    await client.flush();
    await toggleChildren(client, true);
    client.respond(2, {}, status);
    await client.flush();
    assert.equal(client.requests.length, 3);
    if (status === 401 || status === 403) assert.equal(client.tree(), null);
    else {
      assert.match(textOf(client.tree()), /暂时无法读取/);
      client.tick();
      assert.equal(client.requests[3].url, API + "status?sessionId=session-a");
      client.respond(3, root);
      await client.flush();
      assert.equal(client.requests.length, 4);
      button(client.tree(), "刷新").props.onClick();
      await client.flush();
      assert.match(client.requests[4].url, /details=1$/);
      await toggleChildren(client, false);
      assert.ok(client.requests[4].options.signal.aborted);
      client.respond(4, { ...root, children: [{ name: "stale-row", state: "pending" }] });
      await client.flush();
      assert.doesNotMatch(textOf(client.tree()), /stale-row/);
    }
    client.unmount();
  }
});

test("a long stored session keeps labeled DSH totals with prefix disabled and never promises missing readings", async () => {
  const client = clientHarness({ language: "zh", scope: { getSnapshot: () => ({ value: { firstStepPrefix: false } }) } });
  const header = { sessionId: "session-a", cold: true, inspectStored: true, storedChild: true };
  client.render({ ...liveProps(), useProjection: key => key === "tokenUsage"
    ? { uncachedInputTokens: 600, cacheReadTokens: 8800, cacheWriteTokens: 600 } : undefined });
  client.respond(0, header);
  await client.flush();
  await openPanel(client);
  client.respond(1, { ...header, readOnly: true, partial: true, firstStepPrefixEnabled: false });
  await client.flush();
  const panel = all(client.tree(), n => n.props["data-live-compact-popover"])[0];
  assert.match(textOf(panel), /DSH 累计读取.*8.8K.*10K.*历史较长/);
  assert.doesNotMatch(textOf(panel), /首步|首轮|高级设置|暂停压缩|预计节省|处理次数/);
  client.unmount();
});

test("saved prefix opt-in reveals stale services and inactive presets without borrowing session totals", async () => {
  const listeners = new Set();
  const settings = { value: { firstStepPrefix: false }, base: { firstStepPrefix: true } };
  const scope = { getSnapshot: () => settings, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const client = await readyClient({ language: "zh", scope });
  assert.equal(prefixDetails(await openPanel(client)), undefined);
  settings.value.firstStepPrefix = true;
  for (const fn of listeners) fn();
  await client.flush();
  const missing = textOf(prefixDetails(client.tree()));
  assert.match(missing, /未收到统计.*完全退出 DSH/);
  assert.doesNotMatch(missing, /%/);
  const off = { firstStepPrefixEnabled: false };
  assert.match(textOf(await refreshPrefix(client, undefined, off)), /当前预设未启用/);
  const observed = { state: "observed", instructions: true, skills: true, cacheReadTokens: 0, measuredPromptTokens: 12157 };
  const restored = await refreshPrefix(client, observed, { ...off, cacheReadTokens: 61706, measuredPromptTokens: 74286 });
  assert.match(textOf(restored), /首步命中 0%.*0 \/ 12,157.*当前预设未开启/);
  settings.value.firstStepPrefix = false;
  for (const fn of listeners) fn();
  await client.flush();
  assert.equal(prefixDetails(client.tree()), undefined);
  assert.match(textOf(await refreshPrefix(client, observed, { firstStepPrefixEnabled: true })), /首步命中 0%/);
  client.unmount();
  assert.equal(listeners.size, 0);
});

test("first-step cache appears below session reads without changing the pill, layer totals or controls", async () => {
  const client = await readyClient({ language: "zh", width: 240, portal: false });
  assert.equal(prefixDetails(await openPanel(client)), undefined);
  const details = await refreshPrefix(client, { state: "observed", instructions: true, skills: true,
    cacheReadTokens: 9543, measuredPromptTokens: 10000 });
  assert.ok(!details.props.open);
  const [summary] = childrenOf(details);
  assert.equal(summary.type, "summary");
  assert.deepEqual(childrenOf(summary).map(textOf), ["首轮前缀缓存", "首步命中 95.4%"]);
  assert.match(textOf(details), /任务前的内容工作区指令、技能目录.*首步缓存读取 \/ 输入9,543 \/ 10,000/);
  assert.match(textOf(details), /整次请求.*无法单独衡量/);
  const panel = all(client.tree(), n => n.props.role === "dialog")[0];
  assert.match(textOf(panel), /缓存读取 \/ 统计输入90K \/ 120K首轮前缀缓存.*处理次数13/);
  assert.equal(all(panel, n => n.type === "tr").length, 5);
  assert.equal(textOf(all(client.tree(), n => n.props["aria-haspopup"] === "dialog")[0]), "42K / 96K · −54K · 命中 75%");
  assert.ok(button(panel, "暂停压缩"));
  assert.equal(await refreshPrefix(client, undefined), undefined);
  assert.equal(client.requests.length, 3);
  client.unmount();
});

test("first-step details stay open as a live child becomes read-only, scoped to one panel", async () => {
  const client = await readyClient();
  await openPanel(client);
  const pending = await refreshPrefix(client, { state: "pending" });
  assert.ok(!pending.props.open);
  pending.props.onToggle({ currentTarget: { open: true } });
  await client.flush();
  const id = "session-a";
  const header = { sessionId: id, cold: true, storedChild: true, inspectStored: true };
  client.tick();
  client.respond(client.requests.length - 1, header);
  await client.flush();
  assert.equal(prefixDetails(client.tree()), undefined);
  assert.match(client.requests.at(-1).url, /details=history$/);
  const firstStepPrefix = { state: "observed", skills: true, cacheReadTokens: 896, measuredPromptTokens: 14445 };
  client.respond(client.requests.length - 1, { ...header, readOnly: true, firstStepPrefix });
  await client.flush();
  const saved = prefixDetails(client.tree());
  assert.equal(saved.props.open, true);
  assert.match(textOf(saved), /896 \/ 14,445/);
  const live = await refreshPrefix(client, firstStepPrefix);
  assert.equal(live.props.open, true);
  live.props.onToggle({ currentTarget: { open: false } });
  await client.flush();
  assert.equal((await refreshPrefix(client, firstStepPrefix)).props.open, false);
  live.props.onToggle({ currentTarget: { open: true } });
  await client.flush();
  client.emit("document", "keydown", { key: "Escape" });
  await client.flush();
  assert.equal(prefixDetails(await openPanel(client)).props.open, false);
  prefixDetails(client.tree()).props.onToggle({ currentTarget: { open: true } });
  await client.flush();
  client.render(liveProps("session-b"));
  client.respond(client.requests.length - 1, snapshot("session-b", { firstStepPrefix }));
  await client.flush();
  assert.equal(prefixDetails(await openPanel(client)).props.open, false);
  client.unmount();
});

test("a withdrawn first-step section must not reopen when telemetry returns", async () => {
  const client = await readyClient();
  await openPanel(client);
  const first = { state: "pending" };
  const section = await refreshPrefix(client, first);
  section.props.onToggle({ currentTarget: { open: true } });
  await client.flush();
  assert.equal(prefixDetails(client.tree()).props.open, true);
  assert.equal(await refreshPrefix(client, undefined), undefined);
  assert.equal((await refreshPrefix(client, first)).props.open, false);
  client.unmount();
});

test("first-step hits distinguish absent telemetry, exact endpoints and rounded percentages", async () => {
  const client = await readyClient();
  await openPanel(client);
  for (const [read, input, hit] of [
    [0, 10000, "0%"], [1, 10000, "<0.1%"], [1, 3, "33.3%"], [9999, 10000, ">99.9%"], [10000, 10000, "100%"],
    [null, null], [undefined, 100], [0, 0], [2, 1], [-1, 100], [1.5, 10], ["1", 100],
  ]) {
    const details = await refreshPrefix(client, { state: "observed", instructions: true,
      cacheReadTokens: read, measuredPromptTokens: input });
    assert.deepEqual(childrenOf(childrenOf(details)[0]).map(textOf),
      ["First-step prefix cache", hit ? "Hit rate " + hit : "Not reported"]);
    assert.match(textOf(details), /Before the taskWorkspace instructions/);
    assert.doesNotMatch(textOf(details), /skill catalog|NaN|undefined/i);
    if (!hit) assert.match(textOf(details), /First-step cache reads \/ input—/);
    if (read === 9999) assert.match(textOf(details), /9,999 \/ 10,000/);
  }
  client.unmount();
});

test("unconfirmed first steps, previews and session changes never borrow another reading", async () => {
  const client = await readyClient();
  await openPanel(client);
  const sample = { skills: true, cacheReadTokens: 2, measuredPromptTokens: 3 };
  for (const [state, label] of [["pending", "Pending"], ["absent", "Not observed"], ["unavailable", "Unknown"]]) {
    const details = await refreshPrefix(client, { state, ...sample });
    assert.equal(textOf(childrenOf(details)[0]), "First-step prefix cache" + label);
    assert.doesNotMatch(textOf(details), /%|2 \/ 3/);
  }
  const observed = { state: "observed", ...sample };
  assert.equal(await refreshPrefix(client, observed, { cold: true }), undefined);
  assert.equal(await refreshPrefix(client, observed, { restoring: true }), undefined);
  const details = await refreshPrefix(client, observed);
  assert.match(textOf(details), /Hit rate 66.7%.*Before the taskSkill catalog.*entire completed request/);
  client.render(liveProps("session-b"));
  assert.equal(prefixDetails(client.tree()), undefined);
  client.respond(client.requests.length - 1, snapshot("session-b"));
  await client.flush();
  assert.equal(prefixDetails(await openPanel(client)), undefined);
  client.unmount();
});

test("late polls cannot undo actions and polling pauses while an action is pending", async () => {
  const client = await readyClient();
  client.tick();
  const polling = client.requests[1];
  await openPanel(client);
  button(client.tree(), "Experimental").props.onClick();
  assert.equal(polling.options.signal.aborted, true);
  client.tick();
  assert.equal(client.requests.length, 3);
  client.respond(2, snapshot("session-a", { preset: "experimental" }));
  await client.flush();
  client.respond(1, snapshot());
  await client.flush();
  assert.equal(button(client.tree(), "Experimental").props["aria-pressed"], true);
  client.unmount();
});

test("session changes abort pending reads and mutations and reject their late responses", async () => {
  const client = clientHarness();
  client.render(liveProps());
  client.render(liveProps("session-b"));
  assert.equal(client.requests[0].options.signal.aborted, true);
  client.respond(1, snapshot("session-b", { activeTokens: 8000 }));
  await client.flush();
  client.respond(0, snapshot());
  await client.flush();
  assert.match(textOf(client.tree()), /8K \/ 96K/);
  await openPanel(client);
  await confirmFreeze(client);
  client.render(liveProps("session-c"));
  assert.equal(client.requests[2].options.signal.aborted, true);
  assert.equal(client.tree(), null);
  client.respond(2, snapshot("session-b", { frozen: true }));
  client.respond(3, snapshot("session-c", { activeTokens: 9000 }));
  await client.flush();
  assert.match(textOf(client.tree()), /9K \/ 96K/);
  assert.doesNotMatch(textOf(all(client.tree(), (n) => n.props["aria-haspopup"] === "dialog")[0]), /frozen/);
  client.unmount();
});

test("the cold dock uses host pressure, stays read-only and switches to live counts in place", async () => {
  const client = clientHarness({ language: "zh" });
  const id = "session-a";
  const props = { ...liveProps(id, false), useProjection: key => key === "contextPressure"
    ? { projectedTokens: 12500, contextWindow: 128000 } : undefined };
  client.render(props);
  client.respond(0, { sessionId: id, cold: true });
  await client.flush();
  assert.match(textOf(client.tree()), /12.5K/);
  const panel = await openPanel(client);
  assert.match(textOf(panel), /发送消息/);
  assert.match(textOf(panel), /128K/);
  assert.doesNotMatch(textOf(panel), /本会话累计|暂停压缩|禁用本会话|自动调节/);
  client.render({ ...props, ...liveProps(id, true) });
  client.respond(1, { sessionId: id, restoring: true });
  await client.flush();
  assert.match(textOf(client.tree()), /正在恢复/);
  assert.doesNotMatch(textOf(client.tree()), /缓存命中率|本会话累计|NaN|undefined/);
  client.tick();
  client.respond(2, snapshot(id, { sessionTotals: true }));
  await client.flush();
  assert.match(textOf(client.tree()), /本会话累计/);
  assert.ok(button(client.tree(), "暂停压缩"));
  client.unmount();
});

test("a missing ownership probe cannot show a fallback pill for an unmanaged child", async () => {
  const client = clientHarness();
  const id = "child-a";
  const props = { sessionId: id, useSession: select => select({ sessionId: id, running: true,
    subagent: { address: { childSessionId: id, parentSessionId: "parent", mode: "continuable" } } }),
    useProjection: name => name === "contextPressure" ? { projectedTokens: 12345, contextWindow: 512000 } : undefined };
  client.render(props);
  client.respond(0, unmanaged(id));
  await client.flush();
  assert.equal(client.tree(), null);
  for (const code of [404, 500]) {
    client.tick();
    client.respond(client.requests.length - 1, {}, code);
    await client.flush();
    assert.equal(client.tree(), null);
    assert.deepEqual([...client.timers.values()].map(timer => timer.ms), [8000]);
  }
  client.tick();
  client.respond(3, snapshot(id, { activeTokens: 8000 }));
  await client.flush();
  assert.ok(client.tree());
  assert.equal(all(client.tree(), n => n.props.role === "dialog").length, 0);
  client.unmount();
});

test("a confirmed child keeps a projection-only pill on missing status but never invents compression totals", async () => {
  const client = clientHarness({ language: "zh" });
  const id = "child-a";
  const props = { sessionId: id, useSession: select => select({ sessionId: id, running: false, subagent: {
    address: { childSessionId: id, parentSessionId: "root", mode: "continuable" } } }),
    useProjection: key => key === "contextPressure" ? { projectedTokens: 14123, contextWindow: 512000 } :
      key === "tokenUsage" ? { uncachedInputTokens: 600, cacheReadTokens: 8800, cacheWriteTokens: 600 } : undefined };
  client.render(props);
  client.respond(0, { error: "Session not found" }, 404);
  await client.flush();
  assert.match(textOf(client.tree()), /子代理统计/);
  const preview = await openPanel(client);
  assert.match(textOf(preview), /14.1K.*512K/);
  assert.match(textOf(preview), /8.8K.*10K/);
  assert.match(textOf(preview), /88%/);
  assert.doesNotMatch(textOf(preview), /首步命中|处理次数|暂停压缩|高级设置|预计节省/);
  client.tick();
  client.respond(1, snapshot(id));
  await client.flush();
  assert.match(textOf(client.tree()), /处理次数/);
  assert.ok(button(client.tree(), "暂停压缩"));
  client.tick();
  client.respond(2, {}, 403);
  await client.flush();
  assert.equal(client.tree(), null);
  client.tick();
  client.respond(3, {}, 500);
  await client.flush();
  assert.equal(client.tree(), null);
  client.tick();
  client.respond(4, { sessionId: id, showStatusPill: false });
  await client.flush();
  assert.equal(client.tree(), null);
  assert.ok(client.requests.every(r => !r.options.method && r.url.includes("sessionId=" + id)));
  client.unmount();
});

test("child navigation rejects stale identities and projection errors do not spin or fabricate a hit", async () => {
  const client = clientHarness({ language: "zh" });
  const id = "child-a";
  const props = (childSessionId = id, mode = "continuable") => ({ sessionId: id,
    useSession: select => select({ sessionId: id, subagent: { address: { childSessionId, parentSessionId: "parent", mode } } }),
    useProjection: name => name === "tokenUsage" ? { uncachedInputTokens: 50, cacheReadTokens: 0 } : undefined });
  client.render(props("parent"));
  assert.equal(client.requests.length, 0);
  client.render(props());
  client.respond(0, {}, 500);
  await client.flush();
  await openPanel(client);
  assert.match(textOf(client.tree()), /DSH 累计用量/);
  const hostPanel = all(client.tree(), node => node.props["data-live-compact-popover"])[0];
  assert.doesNotMatch(textOf(hostPanel), /0%|处理次数|暂停压缩|高级设置/);
  client.tick();
  const last = client.requests.at(-1);
  client.render(props("other"));
  assert.equal(last.options.signal.aborted, true);
  client.respond(1, snapshot(id));
  await client.flush();
  assert.equal(client.tree(), null);
  client.unmount();
});

test("a projected one-shot child remains read-only even with a writable controller", async () => {
  const client = clientHarness({ language: "zh", portal: false });
  client.render({ ...liveProps(), useProjection: name => name === "subagent" ? { mode: "one-shot" } : undefined });
  client.respond(0, snapshot());
  await client.flush();
  const panel = await openPanel(client);
  assert.match(textOf(panel), /子代理统计.*单次任务/);
  assert.doesNotMatch(textOf(panel), /暂停压缩|高级设置/);
  client.unmount();
});

test("hidden documents pause polling and unavailable sessions hide the pill", async () => {
  const client = await readyClient();
  client.document.hidden = true;
  client.tick();
  assert.equal(client.requests.length, 1);
  client.document.hidden = false;
  client.emit("document", "visibilitychange");
  assert.equal(client.requests.length, 2);
  client.respond(1, { error: "Session not found" }, 404);
  await client.flush();
  assert.equal(client.tree(), null);
  client.tick();
  client.unmount();
  assert.equal(client.requests[2].options.signal.aborted, true);
  assert.equal(client.timers.size, 0);
  assert.equal(client.listenerCount(), 0);
});

test("failed actions leave the last status visible and expose a recoverable error", async () => {
  const client = await readyClient();
  await openPanel(client);
  await confirmFreeze(client);
  client.respond(1, { error: "Try the action again" }, 500);
  await client.flush();
  assert.equal(all(client.tree(), (node) => node.props.role === "alert").map(textOf).join(""), "Update failed. Try again.");
  assert.ok(button(client.tree(), "Freeze"));
  await confirmFreeze(client);
  client.respond(2, snapshot("session-a", { frozen: true }));
  await client.flush();
  assert.equal(all(client.tree(), (node) => node.props.role === "alert").length, 0);
  assert.ok(button(client.tree(), "Unfreeze"));
  client.unmount();
});

test("popover fits a narrow viewport, works without portals and closes on outside or Escape", async () => {
  const client = await readyClient({ width: 240, portal: false });
  let panel = await openPanel(client);
  assert.ok(panel.props.style.left >= 0);
  assert.ok(panel.props.style.left + panel.props.style.width <= 240);
  assert.ok(panel.props.style.maxHeight + panel.props.style.bottom <= 700);
  client.emit("document", "pointerdown", { target: {} });
  await client.flush();
  assert.equal(all(client.tree(), (node) => node.props.role === "dialog").length, 0);
  panel = await openPanel(client);
  client.emit("document", "pointerdown", { target: panel.props.ref.current });
  await client.flush();
  assert.equal(all(client.tree(), (node) => node.props.role === "dialog").length, 1);
  client.emit("document", "keydown", { key: "Escape" });
  await client.flush();
  assert.equal(all(client.tree(), (node) => node.props.role === "dialog").length, 0);
  assert.equal(client.focused(), true);
  client.unmount();
  assert.equal(client.listenerCount(), 0);
});

test("dock panel reuses the host menu surface without a custom close button", async () => {
  const client = await readyClient();
  const panel = await openPanel(client);
  assert.equal(all(panel, (node) => node.type === "button" && node.props["aria-label"]).length, 0);
  assert.equal(all(panel, (node) => node.props.className === "lc-row" && textOf(node) === "Live Compact").length, 0);
  assert.equal(all(panel, (node) => node.props.className === "lc-section lc-section-first").length, 1);
  const styles = all(client.tree(), (node) => node.type === "style").map(textOf).join("");
  assert.match(styles, /\.lc-dock-panel\s*\{[^}]*background:\s*var\(--dsw-specific-menu\)/);
  assert.match(styles, /\.lc-dock-panel\s*\{[^}]*backdrop-filter:\s*var\(--dsw-menu-backdrop-filter\)/);
  assert.doesNotMatch(styles, /background-color:\s*var\(--dsw-alias-bg-layer-2/);
  assert.match(styles, /\.lc-dock-panel \.lc-section-first \{[^}]*margin-top: 0;/);
  client.unmount();
});

test("#161 a hidden setting prevents slot installation and polling, including live config changes", () => {
  let visible = false, update, registered = 0, active = 0, requests = 0, timers = 0;
  const scope = {
    getSnapshot: () => ({ value: { showStatusPill: visible } }),
    subscribe(fn) { update = fn; return () => { update = null; }; },
  };
  const ctx = { slots: {
    inject(_name, install) { return install(); },
    register() { registered++; active++; return () => { active--; }; },
  } };
  const context = vm.createContext({ fetch() { requests++; }, setInterval() { timers++; } });
  vm.runInContext(clientSource, context);
  const stop = context.registerLiveCompactPill(ctx, () => ({}), scope);
  assert.deepEqual([registered, active, requests, timers], [0, 0, 0, 0]);
  visible = true;
  update(); update();
  assert.equal(active, 2);
  visible = false;
  update();
  assert.deepEqual([registered, active, requests, timers], [2, 0, 0, 0]);
  stop();
  assert.equal(update, null);
});

test("#161 a host visibility veto unmounts the UI and stops every refresh trigger", async () => {
  const client = clientHarness();
  client.render(liveProps());
  client.respond(0, snapshot("session-a", { showStatusPill: false }));
  await client.flush();
  assert.equal(client.tree(), null);
  assert.equal(client.timers.size, 0);
  client.tick();
  client.emit("document", "visibilitychange");
  client.render(liveProps("session-a", false));
  assert.equal(client.requests.length, 1);
  client.unmount();
});

test("#190 an unmanaged client probes slowly and restores the same mounted session", async () => {
  const client = await readyClient();
  await openPanel(client);
  assert.equal(client.timers.size, 1);
  assert.equal([...client.timers.values()][0].ms, 2000);
  client.tick();
  client.respond(1, unmanaged("session-a"));
  await client.flush();
  assert.equal(client.tree(), null);
  assert.deepEqual([...client.timers.values()].map(timer => timer.ms), [8000]);
  assert.equal(client.listenerCount(), 1, "only the visibility recovery listener remains");
  for (let inputTokens = 100; inputTokens <= 300; inputTokens += 100) {
    client.render({ ...liveProps("session-a", false), useProjection: () => ({ inputTokens }) });
  }
  await client.flush();
  assert.equal(client.requests.length, 2, "projection changes must not create an unmanaged polling loop");
  client.document.hidden = true;
  client.tick();
  assert.equal(client.requests.length, 2);
  client.document.hidden = false;
  client.emit("document", "visibilitychange");
  client.tick();
  assert.equal(client.requests.length, 3, "only one recovery request may be in flight");
  client.respond(2, unmanaged("session-a"));
  await client.flush();
  assert.equal(client.requests.length, 3);
  assert.deepEqual([...client.timers.values()].map(timer => timer.ms), [8000]);
  client.tick();
  client.respond(3, snapshot("session-a", { activeTokens: 8000 }));
  await client.flush();
  assert.match(textOf(client.tree()), /8K \/ 96K/);
  assert.equal(all(client.tree(), node => node.props.role === "dialog").length, 0);
  assert.equal(client.requests.length, 4, "recovery must not trigger a redundant refresh loop");
  client.render(liveProps());
  assert.equal(client.requests.length, 5, "managed running-state updates resume immediate refreshes");
  assert.deepEqual([...client.timers.values()].map(timer => timer.ms), [2000]);
  client.unmount();
  assert.equal(client.requests[4].options.signal.aborted, true);
  assert.equal(client.timers.size, 0);
  assert.equal(client.listenerCount(), 0);
});

test("#190 a client session change cancels recovery and ignores its late response", async () => {
  const client = clientHarness();
  client.render(liveProps());
  client.respond(0, unmanaged("session-a"));
  await client.flush();
  client.tick();
  assert.equal(client.requests.length, 2);
  client.render(liveProps("session-b", false));
  assert.equal(client.requests[1].options.signal.aborted, true);
  assert.equal(client.requests.length, 3);
  client.respond(2, snapshot("session-b", { activeTokens: 9000 }));
  await client.flush();
  client.respond(1, snapshot("session-a"));
  await client.flush();
  assert.match(textOf(client.tree()), /9K \/ 96K/);
  assert.deepEqual([...client.timers.values()].map(timer => timer.ms), [8000]);
  client.unmount();
  assert.equal(client.timers.size, 0);
  assert.equal(client.listenerCount(), 0);
});

test("#190 a client unmount cancels an unmanaged recovery request and its triggers", async () => {
  const client = clientHarness();
  client.render(liveProps());
  client.respond(0, unmanaged("session-a"));
  await client.flush();
  client.tick();
  assert.equal(client.requests.length, 2);
  client.unmount();
  assert.equal(client.requests[1].options.signal.aborted, true);
  assert.equal(client.timers.size, 0);
  assert.equal(client.listenerCount(), 0);
  client.tick();
  client.emit("document", "visibilitychange");
  assert.equal(client.requests.length, 2);
});

test("#161 per-session enable and disable in the panel leave freeze independent", async () => {
  const client = await readyClient();
  const panel = await openPanel(client);
  const details = all(panel, n => n.type === "details")[0];
  assert.ok(!details.props.open);
  assert.equal(button(all(panel, n => n.props.className === "lc-actions")[0], "Disable dynamic compaction for this session"), undefined);
  const disable = button(details, "Disable dynamic compaction for this session");
  assert.ok(disable);
  disable.props.onClick();
  assert.deepEqual(JSON.parse(client.requests[1].options.body), { sessionId: "session-a", action: "disable" });
  client.respond(1, snapshot("session-a", { enabled: false }));
  await client.flush();
  assert.ok(button(client.tree(), "Freeze"));
  assert.equal(button(client.tree(), "Disable dynamic compaction for this session"), undefined);
  const actions = all(client.tree(), n => n.props.className === "lc-actions")[0];
  const enable = button(actions, "Enable for session");
  assert.equal(client.document.activeElement, enable.props.ref.current);
  client.document.activeElement = client.document.body;
  enable.props.onClick();
  assert.equal(JSON.parse(client.requests[2].options.body).action, "enable");
  client.respond(2, snapshot("session-a", { enabled: true }));
  await client.flush();
  assert.ok(button(all(client.tree(), n => n.type === "details")[0], "Disable dynamic compaction for this session"));
  assert.equal(button(client.tree(), "Enable for session"), undefined);
  assert.equal(client.document.activeElement, all(client.tree(), n => n.type === "summary")[0].props.ref.current);
  client.unmount();
});

test("session disable reports failure inside advanced settings and lets the user retry", async () => {
  const client = await readyClient({ language: "zh", width: 350 });
  await openPanel(client);
  button(client.tree(), "禁用本会话动态压缩").props.onClick();
  client.respond(1, {}, 500);
  await client.flush();
  const details = all(client.tree(), n => n.type === "details")[0];
  assert.equal(all(client.tree(), n => n.props.role === "alert").length, 1);
  assert.match(textOf(details), /更新失败/);
  button(details, "禁用本会话动态压缩").props.onClick();
  const elsewhere = client.document.activeElement = {};
  client.respond(2, snapshot("session-a", { enabled: false }));
  await client.flush();
  assert.ok(button(client.tree(), "启用本会话"));
  assert.equal(all(client.tree(), n => n.props.role === "alert").length, 0);
  assert.equal(client.document.activeElement, elsewhere);
  client.unmount();
});

test("the after-compaction reading is separate from cumulative cache and responds to new receipts", async () => {
  const client = clientHarness({ language: "zh" });
  const reply = afterCompact => client.respond(client.requests.length - 1, snapshot("session-a", { afterCompact }));
  client.render(liveProps());
  reply({ state: "pending" });
  await client.flush();
  const panel = await openPanel(client);
  assert.match(textOf(panel), /最近压缩后首步.*等待回复/);
  for (const [read, expected] of [[90, "90.0%"], [0, "0%"], [100, "100%"], [null, "未上报"], [101, "未上报"]]) {
    client.tick();
    reply({ state: "observed", cacheReadTokens: read, measuredPromptTokens: 100 });
    await client.flush();
    const section = all(client.tree(), n => n.props.className === "lc-after-compact")[0];
    assert.ok(textOf(section).includes(expected));
    assert.ok(textOf(client.tree()).includes("75%"));
  }
});

test("one prefix panel separates an older first step, the latest native step and current order", async () => {
  const client = await readyClient({ language: "zh", width: 280, portal: false });
  await openPanel(client);
  const usage = { cacheReadTokens: 0, measuredPromptTokens: 12157 };
  const change = async (state, afterCompact, extra = {}) => textOf(await refreshPrefix(client,
    { state: "absent" }, { firstStepPrefixEnabled: true, prefixOptimization: {
      state, firstUsage: usage, instructions: true, skills: true }, afterCompact, ...extra }));
  const original = await change("initial");
  assert.match(original, /前缀缓存优化.*等待大压缩.*创建会话时.*未前置.*会话首步.*0%.*0 \/ 12,157/);
  assert.doesNotMatch(original, /已接管/);
  const pending = await change("pending", { state: "pending" });
  assert.match(pending, /待下次请求.*最近大压缩后首步.*等待回复/);
  const recent = { state: "observed", cacheReadTokens: 12544, measuredPromptTokens: 13244 };
  const adopted = await change("adopted", recent);
  assert.match(adopted, /压缩后已接管.*未前置.*当前前置内容.*工作区指令、技能目录.*0 \/ 12,157.*12,544 \/ 13,244/);
  assert.equal(textOf(client.tree()).split("12,544 / 13,244").length, 2);
  for (const [state, label] of [["waiting", "等待大压缩"], ["unchanged", "未找到稳定内容"], ["guarded", "保留原序"], ["paused","已暂停"]]) {
    const current = await change(state, recent);
    assert.ok(current.includes(label));
    assert.doesNotMatch(current, /已接管|当前前置内容/);
    assert.match(current, /12,544 \/ 13,244/);
  }
  const history = await change("adopted", recent, { readOnly: true });
  assert.match(history, /历史记录/);
  assert.doesNotMatch(history, /已接管/);
  client.unmount();
});

test("the combined prefix display distinguishes missing data from zero, even with a high session rate", async () => {
  const client = await readyClient({ language: "zh" });
  await openPanel(client);
  for (const missing of [{}, {cacheReadTokens: 7, measuredPromptTokens: 0}, {cacheReadTokens: 9, measuredPromptTokens: 8}]) {
    const panel = await refreshPrefix(client, { state: "absent" }, {
      firstStepPrefixEnabled: true, prefixOptimization: { state: "initial", firstUsage: missing },
      afterCompact: { state: "observed", ...missing }, cacheReadTokens: 9840, measuredPromptTokens: 10000 });
    assert.match(textOf(panel), /会话首步.*未上报.*最近大压缩后首步.*未上报/);
    assert.doesNotMatch(textOf(panel), /%|9,840/);
  }
  const panel = await refreshPrefix(client, { state: "observed", skills: true, cacheReadTokens: 0, measuredPromptTokens: 500 },
    { firstStepPrefixEnabled: true, prefixOptimization: {state: "initial"} });
  assert.match(textOf(panel), /首轮已前置.*技能目录.*0%.*0 \/ 500/);
  client.unmount();
});

test("a protected future route cannot overwrite observed first-step order before a native checkpoint", async () => {
  for (const [language, first, protectedLabel] of [["zh", "首轮已前置", "保留原序"], ["en", "First step reordered", "Order protected"]]) {
    const client = await readyClient({ language, width: 280, portal: false });
    await openPanel(client);
    const render = async extra => textOf(await refreshPrefix(client,
      { state: "observed", instructions: true, cacheReadTokens: 11650, measuredPromptTokens: 12157 },
      { firstStepPrefixEnabled: true, prefixOptimization: { state: "guarded" }, nativeCompactions: 0, afterCompact: undefined, ...extra }));
    const initial = await render({});
    assert.ok(initial.includes(first) && !initial.includes(protectedLabel));
    assert.ok(initial.includes("11,650 / 12,157"));
    const after = await render({ nativeCompactions: 1, afterCompact: { state: "observed" } });
    assert.ok(after.includes(protectedLabel) && !after.includes(first));
    assert.ok(after.includes("11,650 / 12,157"));
    const replay = { state: "guarded", lastReordered: true, instructions: true, skills: true };
    const reordered = await render({ nativeCompactions: 1, prefixOptimization: replay });
    assert.match(reordered, language === "zh" ? /本次已前置.*本次前置内容.*后续请求将保留原序/ :
      /Reordered.*Last prefix.*later requests will keep the original order/);
    assert.doesNotMatch(reordered, /未移动大压缩后的内容|已接管|Order protected|This request requires/);
    const frozen = await render({ frozen: true, prefixOptimization: replay });
    assert.doesNotMatch(frozen, /本次已前置|Last prefix/);
    client.unmount();
  }
});
