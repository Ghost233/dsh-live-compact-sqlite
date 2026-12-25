import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import vm from "node:vm";
import { registerLiveCompactDock } from "../penro-dock.js";

const OWNER = { principal: { kind: "owner" } };
const API = "/api/live-compact/";
const snapshot = (sessionId = "session-a", extra = {}) => ({ sessionId, preset: "latest", frozen: false,
  activeTokens: 42000, peakTokens: 96000, savedTokens: 54000, cacheHitRate: 0.75,
  offloads: 7, cuts: 3, folds: 2, nativeCompactions: 1, tau: 10, offload_q: 0.125, window: 128000, ...extra });

function routesFor(controls = { getStatus: (id) => snapshot(id), action: ({ sessionId }) => snapshot(sessionId) }) {
  const routes = new Map();
  const host = { webServer: { register(route) {
    assert.equal(route.kind, "exact");
    assert.equal(route.auth, "required");
    assert.ok(!routes.has(route.path), "route names must be unique");
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } };
  const stop = registerLiveCompactDock(host, controls);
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
function clientHarness({ portal = true, width = 1000 } = {}) {
  const hooks = [], effects = [], timers = new Map(), requests = [], listeners = { document: new Map(), window: new Map() };
  let cursor = 0, dirty = false, tree, props = {}, Component, definition, timerId = 0, stopped = false, focused = false;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const React = {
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
  const ctx = { slots: {
    inject(name, install) { assert.equal(name, "conversation.composer.dock"); return install(); },
    register(entry, component) { definition = entry; Component = component; return () => { stopped = true; }; },
  }, effect: (install) => install() };
  const stop = context.registerLiveCompactPill(ctx, (name) => {
    if (name === "react") return React;
    if (name === "react-dom" && portal) return { createPortal: (node) => ({ type: "portal", props: { children: [node] } }) };
    throw Error("Optional module unavailable: " + name);
  });
  function render(next = props) {
    props = next; cursor = 0; dirty = false;
    tree = Component(props);
    for (const node of all(tree, (item) => item.props.ref)) {
      node.props.ref.current ??= { getBoundingClientRect: () => ({ left: 50, width: 120, top: 600, bottom: 620 }),
        contains(value) { return value === this; }, focus() { focused = true; } };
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
  for (const label of ["Active / peak tokens", "Saved tokens", "KV cache hit", "L1 offloads", "L2 cuts", "L3 folds", "Native compactions", "τ / offload_q", "Context window"]) {
    assert.ok(textOf(panel).includes(label));
  }
  assert.ok(textOf(panel).includes("10 / 0.125"));
  for (const preset of ["latest", "paper-v1", "experimental"]) assert.ok(button(panel, preset));
  button(panel, "paper-v1").props.onClick();
  button(panel, "paper-v1").props.onClick();
  await client.flush();
  assert.equal(client.requests.length, 2, "a rapid duplicate click must not send two mutations");
  assert.deepEqual(JSON.parse(client.requests[1].options.body), { sessionId: "session-a", action: "preset", preset: "paper-v1" });
  assert.equal(client.requests[1].options.credentials, "same-origin");
  assert.equal(client.requests[1].options.headers["Content-Type"], "application/json");
  assert.equal(button(client.tree(), "Freeze").props.disabled, true);
  client.respond(1, snapshot("session-a", { preset: "paper-v1" }));
  await client.flush();
  assert.equal(button(client.tree(), "paper-v1").props["aria-pressed"], true);
  button(client.tree(), "Freeze").props.onClick();
  assert.equal(JSON.parse(client.requests[2].options.body).action, "freeze");
  client.respond(2, snapshot("session-a", { preset: "paper-v1", frozen: true }));
  await client.flush();
  assert.match(textOf(client.tree()), /frozen/);
  button(client.tree(), "Unfreeze").props.onClick();
  assert.equal(JSON.parse(client.requests[3].options.body).action, "unfreeze");
  client.respond(3, snapshot("session-a", { preset: "paper-v1" }));
  await client.flush();
  assert.ok(button(client.tree(), "Freeze"));
  client.unmount();
});

test("late polls cannot undo actions and polling pauses while an action is pending", async () => {
  const client = await readyClient();
  client.tick();
  const polling = client.requests[1];
  await openPanel(client);
  button(client.tree(), "experimental").props.onClick();
  assert.equal(polling.options.signal.aborted, true);
  client.tick();
  assert.equal(client.requests.length, 3);
  client.respond(2, snapshot("session-a", { preset: "experimental" }));
  await client.flush();
  client.respond(1, snapshot());
  await client.flush();
  assert.equal(button(client.tree(), "experimental").props["aria-pressed"], true);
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
  button(client.tree(), "Freeze").props.onClick();
  client.render(liveProps("session-c"));
  assert.equal(client.requests[2].options.signal.aborted, true);
  assert.equal(client.tree(), null);
  client.respond(2, snapshot("session-b", { frozen: true }));
  client.respond(3, snapshot("session-c", { activeTokens: 9000 }));
  await client.flush();
  assert.match(textOf(client.tree()), /9K \/ 96K/);
  assert.doesNotMatch(textOf(client.tree()), /frozen/);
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
  button(client.tree(), "Freeze").props.onClick();
  client.respond(1, { error: "Try the action again" }, 500);
  await client.flush();
  assert.equal(all(client.tree(), (node) => node.props.role === "alert").map(textOf).join(""), "Try the action again");
  assert.ok(button(client.tree(), "Freeze"));
  button(client.tree(), "Freeze").props.onClick();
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
