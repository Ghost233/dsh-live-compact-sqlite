import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import vm from "node:vm";
import { registerLiveCompactDock } from "../penro-dock.js";

const OWNER = { principal: { kind: "owner" } };
const API = "/api/live-compact/";
const snapshot = (sessionId = "session-a", extra = {}) => ({ sessionId, preset: "latest", frozen: false,
  sessionTotals: true,
  activeTokens: 42000, peakTokens: 96000, savedTokens: 54000, cacheHitRate: 0.75,
  cacheReadTokens: 90000, measuredPromptTokens: 120000, savedByLayer: { offloads: 30000, cuts: 8000, folds: 16000 },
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
function clientHarness({ portal = true, width = 1000, language = "en" } = {}) {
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
  const dicts = {};
  const ctx = { locale: { register(name, translations) {
    dicts[name] = translations;
    return () => { delete dicts[name]; };
  } }, slots: {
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
    tree = Component({ ...props, t: (key) => dicts[definition.locale][language][key] });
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

test("#161 a hidden setting prevents slot installation and polling, including live config changes", () => {
  let visible = false, update, registered = 0, active = 0, requests = 0, timers = 0;
  const scope = {
    getSnapshot: () => ({ value: { showStatusPill: visible } }),
    subscribe(fn) { update = fn; return () => { update = null; }; },
  };
  const ctx = { slots: {
    inject(name, install) { assert.equal(name, "conversation.composer.dock"); return install(); },
    register() { registered++; active++; return () => { active--; }; },
  } };
  const context = vm.createContext({ fetch() { requests++; }, setInterval() { timers++; } });
  vm.runInContext(clientSource, context);
  const stop = context.registerLiveCompactPill(ctx, () => ({}), scope);
  assert.deepEqual([registered, active, requests, timers], [0, 0, 0, 0]);
  visible = true;
  update(); update();
  assert.equal(active, 1);
  visible = false;
  update();
  assert.deepEqual([registered, active, requests, timers], [1, 0, 0, 0]);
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

test("#161 per-session enable and disable in the panel leave freeze independent", async () => {
  const client = await readyClient();
  await openPanel(client);
  button(client.tree(), "Disable for session").props.onClick();
  assert.deepEqual(JSON.parse(client.requests[1].options.body), { sessionId: "session-a", action: "disable" });
  client.respond(1, snapshot("session-a", { enabled: false }));
  await client.flush();
  assert.ok(button(client.tree(), "Freeze"));
  button(client.tree(), "Enable for session").props.onClick();
  assert.equal(JSON.parse(client.requests[2].options.body).action, "enable");
  client.respond(2, snapshot("session-a", { enabled: true }));
  await client.flush();
  assert.ok(button(client.tree(), "Disable for session"));
  client.unmount();
});
