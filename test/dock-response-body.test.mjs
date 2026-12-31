import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const API = "/api/live-compact/";
const clientSource = readFileSync(new URL("../client/live-compact-dock.js", import.meta.url), "utf8");
const bundleText = readFileSync(new URL("../client.js", import.meta.url), "utf8");
const beginMarker = "    // BEGIN GENERATED DOCK — npm run build:client";
const endMarker = "    // END GENERATED DOCK";
const generatedDock = bundleText.slice(
  bundleText.indexOf(beginMarker) + beginMarker.length,
  bundleText.indexOf(endMarker),
);

const childrenOf = (node) => node && typeof node === "object" ? node.props?.children ?? [] : [];
const textOf = (node) => Array.isArray(node) ? node.map(textOf).join("") :
  node == null || typeof node === "boolean" ? "" : typeof node === "object" ? textOf(childrenOf(node)) : String(node);
const all = (node, match) => Array.isArray(node) ? node.flatMap((child) => all(child, match)) :
  !node || typeof node !== "object" ? [] : [...(match(node) ? [node] : []), ...all(childrenOf(node), match)];

function snapshot(sessionId = "session-a", extra = {}) {
  return { sessionId, preset: "latest", frozen: false, sessionTotals: true,
    activeTokens: 42000, peakTokens: 96000, savedTokens: 54000, cacheHitRate: 0.75,
    cacheReadTokens: 90000, measuredPromptTokens: 120000, savedByLayer: { offloads: 30000, cuts: 8000, folds: 16000 },
    offloads: 7, cuts: 3, folds: 2, nativeCompactions: 1, tau: 10, offload_q: 0.125, window: 128000, ...extra };
}

function trackedResponse(body, status = 200, headers = { "content-type": "application/json" }) {
  const response = new Response(body, { status, headers });
  const calls = { cancel: 0, text: 0, json: 0 };
  const originalCancel = response.body?.cancel?.bind(response.body);
  if (response.body) {
    response.body.cancel = (...args) => { calls.cancel += 1; return originalCancel(...args); };
  }
  const originalText = response.text.bind(response);
  response.text = (...args) => { calls.text += 1; return originalText(...args); };
  const originalJson = response.json.bind(response);
  response.json = (...args) => { calls.json += 1; return originalJson(...args); };
  return { response, calls };
}

function clientHarness(source = clientSource, { portal = true, fallback = false } = {}) {
  const hooks = [], effects = [], timers = new Map(), requests = [], listeners = { document: new Map(), window: new Map() };
  let cursor = 0, dirty = false, tree, props = {}, Component, definition, timerId = 0;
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
  const window = { ...target("window"), innerWidth: 1000, innerHeight: 700 };
  const context = vm.createContext({ document, window, AbortController,
    setInterval(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; }, clearInterval(id) { timers.delete(id); },
    fetch(url, options) { return new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })); },
  });
  vm.runInContext(source, context);
  const dicts = {};
  const ctx = { locale: { register(name, translations) {
    dicts[name] = translations;
    return () => { delete dicts[name]; };
  } }, slots: {
    inject(_name, install) { return install(); },
    register(entry, component) {
      if (entry.name === (fallback ? "conversation.input.dock" : "conversation.composer.dock")) {
        definition = entry;
        Component = component;
      }
      return () => {};
    },
  }, effect: (install) => install() };
  const stop = context.registerLiveCompactPill(ctx, (name) => {
    if (name === "react") return React;
    if (name === "react-dom" && portal) return { createPortal: (node) => ({ type: "portal", props: { children: [node] } }) };
    throw Error("Optional module unavailable: " + name);
  }, undefined);
  function render(next = props) {
    props = next; cursor = 0; dirty = false;
    const slot = Component({ ...props, t: (key) => dicts[definition.locale][props.lang ?? "en"][key] });
    const pill = typeof slot.type === "function" ? slot : slot.props.children[1];
    tree = pill.type(pill.props);
    for (const node of all(tree, (item) => item.props.ref)) {
      node.props.ref.current ??= { getBoundingClientRect: () => ({ left: 50, width: 120, top: 600, bottom: 620 }),
        contains(value) { return value === this; }, focus() {} };
    }
    while (effects.length) effects.shift()();
    return tree;
  }
  async function flush() {
    for (let i = 0; i < 24; i++) {
      await Promise.resolve();
      if (dirty) render();
    }
  }
  return { render, flush, requests, timers,
    tick() { for (const timer of [...timers.values()]) timer.fn(); },
    unmount() { for (const hook of hooks) hook?.cleanup?.(); stop?.(); },
    tree: () => tree,
  };
}

const liveProps = (sessionId = "session-a", running = true) => ({ sessionId,
  useSession: (select) => select({ running }), useProjection: () => undefined });

function respondWithTracked(client, index, tracked) {
  client.requests[index].resolve(tracked.response);
}

async function openPanel(client) {
  all(client.tree(), (node) => node.props["aria-haspopup"] === "dialog")[0].props.onClick();
  await client.flush();
}

async function toggleChildren(client, open) {
  const details = all(client.tree(), (n) => n.props.className === "lc-children")[0];
  details.props.onToggle({ currentTarget: { open } });
  await client.flush();
}

for (const [label, source] of [["source", clientSource], ["generated bundle", generatedDock]]) {
  for (const fallback of [false, true]) test(`poll 404 bodies are cancelled across repeated cycles without breaking state (${label}, ${fallback ? "input" : "composer"})`, async () => {
    const client = clientHarness(source, { fallback });
    client.render(liveProps());
    assert.equal(client.requests.length, 1);
    for (let cycle = 0; cycle < 40; cycle += 1) {
      assert.ok(client.requests[cycle], `poll cycle ${cycle} issued a request`);
      const tracked = trackedResponse(JSON.stringify({ error: "Session not found" }), 404);
      respondWithTracked(client, cycle, tracked);
      await client.flush();
      assert.equal(tracked.calls.cancel, 1, `cycle ${cycle} cancelled its 404 body`);
      assert.equal(tracked.calls.json, 0, `cycle ${cycle} did not parse a 404 as JSON`);
      assert.equal(client.tree(), null, `cycle ${cycle} preserves the hidden/missing pill state`);
      client.tick();
      await client.flush();
    }
    assert.ok(client.requests.length >= 41);
    client.unmount();
  });

  test(`poll 401/403 and 5xx cancel bodies while keeping existing UI behavior (${label})`, async () => {
    for (const status of [401, 403, 500]) {
      const client = clientHarness(source);
      client.render(liveProps());
      const tracked = trackedResponse(JSON.stringify({ error: "denied" }), status);
      respondWithTracked(client, 0, tracked);
      await client.flush();
      assert.equal(tracked.calls.cancel, 1, `status ${status} body cancelled`);
      assert.equal(tracked.calls.json, 0);
      assert.equal(client.tree(), null, `status ${status} keeps existing pill visibility`);
      client.unmount();
    }
  });

  test(`poll 200 still parses JSON without cancelling an active body (${label})`, async () => {
    const client = clientHarness(source);
    client.render(liveProps());
    const tracked = trackedResponse(JSON.stringify(snapshot()));
    respondWithTracked(client, 0, tracked);
    await client.flush();
    assert.equal(tracked.calls.cancel, 0);
    assert.equal(tracked.calls.json, 1);
    assert.match(textOf(client.tree()), /42K/);
    client.unmount();
  });

  test(`inspection details non-2xx bodies are cancelled and match prior UI outcomes (${label})`, async () => {
    for (const status of [401, 403, 404, 500]) {
      const client = clientHarness(source);
      client.render(liveProps());
      respondWithTracked(client, 0, trackedResponse(JSON.stringify(snapshot("session-a", { firstStepPrefixEnabled: true, childCount: 1 }))));
      await client.flush();
      await openPanel(client);
      await toggleChildren(client, true);
      const detailsRequest = client.requests.findIndex((r) => r.url.endsWith("details=1"));
      assert.ok(detailsRequest > 0, "details=1 request issued");
      const tracked = trackedResponse(JSON.stringify({ error: "not ok" }), status);
      respondWithTracked(client, detailsRequest, tracked);
      await client.flush();
      assert.equal(tracked.calls.cancel, 1, `details ${status} body cancelled`);
      assert.equal(tracked.calls.json, 0, `details ${status} not parsed as JSON`);
      if (status === 401 || status === 403) assert.equal(client.tree(), null);
      else assert.ok(client.tree(), `details ${status} keeps panel mounted`);
      client.unmount();
    }
  });
}

test("a non-OK response arriving after unmount still has its body cancelled", async () => {
  const client = clientHarness();
  client.render(liveProps());
  client.unmount();
  const tracked = trackedResponse(JSON.stringify({ error: "Session not found" }), 404);
  respondWithTracked(client, 0, tracked);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  assert.equal(tracked.calls.cancel, 1);
  assert.equal(tracked.calls.json, 0);
});

test("discardBody falls back to text() when body is absent and ignores cancel failures", async () => {
  const client = clientHarness();
  client.render(liveProps());
  let textCalls = 0;
  client.requests[0].resolve({ ok: false, status: 404, body: null, text: async () => { textCalls += 1; return "missing"; } });
  await client.flush();
  assert.equal(textCalls, 1);
  assert.equal(client.tree(), null);

  client.tick();
  await client.flush();
  assert.equal(client.requests.length, 2, "a failed cancel must not wedge poll bookkeeping");
  client.requests[1].resolve({ ok: false, status: 404, body: { cancel: async () => { throw Error("locked"); } } });
  await client.flush();
  assert.equal(client.tree(), null);
  client.unmount();
});

test("#285 [data-composer-dock]{display:none!important} moves the only pill to the input dock", () => {
  const slots = new Map(), dock = {}, head = {}, observed = new Set();
  let layout, mutation, resize, display = "none";
  const context = vm.createContext({
    document: { head },
    getComputedStyle(node) { assert.equal(node, dock); return { display }; },
    MutationObserver: class {
      constructor(fn) { mutation = fn; }
      observe(node) { observed.add(node); }
      disconnect() { observed.clear(); }
    },
    window: {
      addEventListener(name, fn) { assert.equal(name, "resize"); resize = fn; },
      removeEventListener(name, fn) { assert.equal(fn, resize); resize = null; },
    },
  });
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: () => probe,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useLayoutEffect(fn) { layout = fn; },
  };
  const probe = { current: { parentElement: dock, closest(selector) {
    assert.equal(selector, "[data-composer-dock]");
    return dock;
  } } };
  vm.runInContext(clientSource, context);
  const stop = context.registerLiveCompactPill({ slots: {
    inject: (_name, fn) => fn(),
    register({ name, id, order }, render) {
      slots.set(name, { id, order, render });
      return () => slots.delete(name);
    },
  } }, () => React);
  const composer = slots.get("conversation.composer.dock"), input = slots.get("conversation.input.dock");
  assert.deepEqual([composer.id, composer.order], ["dsh-live-compact-status", 2]);
  assert.deepEqual([input.id, input.order], ["dsh-live-compact-status-fallback", 14]);
  const active = () => {
    const [span, primary] = composer.render({}).children;
    assert.ok(span.props.hidden && span.props.ref === probe);
    return [!!primary, !!input.render({})];
  };
  assert.deepEqual(active(), [false, false]);
  const cleanup = layout();
  assert.deepEqual(observed, new Set([head, dock]));
  assert.deepEqual(active(), [false, true]);
  display = "flex";
  mutation();
  assert.deepEqual(active(), [true, false]);
  display = "none";
  resize();
  assert.deepEqual(active(), [false, true]);
  cleanup();
  assert.equal(input.render({}), null);
  assert.equal(observed.size, 0);
  assert.equal(resize, null);
  stop();
  assert.equal(slots.size, 0);
});
