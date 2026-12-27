// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { agentLoopMarkers } from "./adapter.js";
import { hybridSettings } from "./settings.js";
import { isBridgeCallId, MAX_FOLD_CHANGES, PenroSessionController } from "./penro-fold.js";
import { changeControls, controlStatus, paused } from "./penro-controls.js";
import { registerLiveCompactDock } from "./penro-dock.js";
import { offload } from "./penro-ingress.js";
import { captureLegacyKind } from "./penro-ingress-kind.js";

const registries = new WeakMap(),
  streams = new WeakMap();
const original = (value) => value?.[Symbol.for("cordis.original")] ?? value;
const string = { type: "string" },
  integer = { type: "integer" };
const parameters = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["read", "find", "fold", "replace"] },
    target: { type: "string", description: "Read fold:index for current checkpoints, then fold:<id>:catalog for direct stages and line ranges." },
    offset: integer,
    limit: integer,
    query: string,
    ignoreCase: { type: "boolean", description: "Optional literal query ignoring case. Requires queryDetails in plugin settings." },
    column: integer,
    queries: { type: "array", items: string },
    changes: {
      type: "array",
      minItems: 1,
      maxItems: MAX_FOLD_CHANGES,
      items: {
        type: "object",
        required: ["start_id", "text"],
        additionalProperties: false,
        properties: {
          start_id: { ...string, description: 'First group ID. For notice A..B pass {"start_id":"A","end_id":"B"}. For a single ID omit end_id.' },
          end_id: { ...string, description: 'Last group ID, inclusive. For A..B pass {"start_id":"A","end_id":"B"}. Omit end_id for a single entry.' },
          text: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
          correction: { type: "boolean", description: "Experimental only. Append a factual correction to one summary at the tail." },
          override: { type: "boolean", description: "Experimental only. Allow a non-shrinking in-place rewrite of a summary." },
        },
      },
    },
  },
};

// Cordis returns undefined both before the first binding and after unbinding.
// Remember either live identity across wrappers, without retaining a session
// or carrying its binding history into a new session with the same ID.
const previouslyBound = new WeakSet();

function activeCompaction(agent) {
  // In 0.3 the Agent's scope can see the global provider while its preset
  // owns a separate service. Follow the Agent's bound revision across HMR.
  const ctx = agent?.ctx;
  const active = typeof ctx?.get === "function"
    ? ctx.get("agentPresets")?.serviceFor?.(agent, "compaction") ?? ctx.get("compaction")
    : ctx?.compaction;
  if (active != null) {
    previouslyBound.add(original(agent));
    if (agent.session) previouslyBound.add(original(agent.session));
  }
  return active;
}

function ownsProvider(engine, agent, active) {
  const owner = original(engine);
  return !!agent?.session?.id && original(active) === owner && !owner.disposed && !owner.standDown();
}

export function ownsAutomatic(engine, agent, session = agent?.session) {
  if (agent && agent.session !== session) return false;
  const active = activeCompaction(agent);
  if (active === undefined) {
    return !previouslyBound.has(original(agent)) && !previouslyBound.has(original(session));
  }
  return ownsProvider(engine, agent, active);
}

export function owns(engine, agent) {
  return ownsProvider(engine, agent, activeCompaction(agent));
}

function register(tools, engines, pairing) {
  function owner(agent) {
    for (const engine of engines) if (owns(engine, agent)) return engine;
  }
  const unregister = tools.register({
    name: "live_compact_context",
    host: "independent",
    description:
      `Read exact archived lines from Live Compact shadow items (action='read', target='ingress:<id>'|'cut:<id>'|'fold:<id>'|'official:<id>'|'<toolCallId>', optional offset/limit/query), search completed context groups (action='find', queries=[...]), or fold completed multi-stage history ranges (action='fold' or 'replace', changes=[{start_id, end_id?, text}], 1–${MAX_FOLD_CHANGES} changes) ONLY when a <live_compact_notice> is present. Call alone. Use text:null to archive and delete a span. To merge non-adjacent summaries, delete the earlier summary and supply reconciled text for the later span in the same call. Only a single experimental append-only factual correction may proceed without a notice.`,
    parameters,
    isConcurrencySafe: () => false,
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, exec) {
      const engine = owner(exec.agent);
      if (!engine) throw Error("No active Live Compact session");
      const controller = sessionController(engine, exec.agent, pairing);
      return JSON.stringify(await controller.execute(args, exec));
    },
  });
  let stop, stopGuard, stopCapture;
  try {
    const denial = (exec) => {
      if (!exec.parent && (!exec.rootCallId || exec.rootCallId === exec.callId)) return;
      const engine = owner(exec.agent);
      if (engine?.sessionState.get(exec.agent.session.id)?.penro?.sealed(exec))
        return "Fold must be called alone";
    };
    // All supported hosts run monotonic guards after asynchronous pre-policy.
    // The fallback also protects hosts with only the waterfall extension.
    stopGuard = typeof tools.guard === "function" ? tools.guard(denial)
      : tools.ctx.on("tools/pre-execute", async (exec, next) => {
        const decision = await next();
        const reason = denial(exec);
        return reason && decision?.kind === "allow" ? { kind: "deny", reason } : decision;
      });
    if (typeof tools.get === "function") {
      stopCapture = tools.ctx.on("tools/pre-execute", (exec, next) => {
        if (!exec.definition && owner(exec.agent)) captureLegacyKind(tools, exec);
        return next();
      });
    }
    // Run downstream policy first. Never override a veto or safe replacement.
    stop = tools.ctx.on("tools/post-execute", async (exec, result, next) => {
      const decision = await next();
      const engine = owner(exec.agent);
      if (!engine) return decision;
      if (isBridgeCallId(exec?.callId)) {
        sessionController(engine, exec.agent, pairing).markBridge(exec.agent.session);
      }
      if (decision?.kind !== "accept" || "value" in decision || "content" in decision) return decision;
      try {
        const replacement = offload(
          engine,
          exec,
          result,
          sessionController(engine, exec.agent, pairing),
          hybridSettings(engine.liveConfig),
        );
        return replacement ? { ...decision, ...replacement } : decision;
      } catch (error) {
        engine.ctx.logger?.warn?.(
          "Live Compact ingress retained original output (" + (error.code || "archive unavailable") + ")",
        );
        return decision;
      }
    });
  } catch (error) {
    stopCapture?.();
    stopGuard?.();
    unregister?.();
    throw error;
  }
  return () => {
    stop?.();
    stopCapture?.();
    stopGuard?.();
    unregister?.();
  };
}

function sessionController(engine, agent, pairing) {
  const state = engine.stateFor(agent);
  // Tool callbacks belong to the last priced request. Reconfiguring here
  // with empty options would discard its cache-write rate and window.
  return (state.penro ??= new PenroSessionController(engine, state, pairing).configure(agent));
}

// Cordis waterfall next() takes *no* arguments. Changing the request inside a
// listener cannot change the final closure. Intercept the one instance dispatch
// immediately before the waterfall, preserving the host's prepared registration.
function wrap(llm, engines, pairing, markers) {
  const key = typeof llm.streamWithRegistration === "function" ? "streamWithRegistration" : "stream";
  const descriptor = Object.getOwnPropertyDescriptor(llm, key);
  const dispatch = llm[key];
  function wrapped(options, ...rest) {
    let request = options;
    if (options?.sessionId && Array.isArray(options.messages) && markers.isAgentLoopRequest?.(options)) {
      for (const engine of engines) {
        const state = engine.sessionState.get(options.sessionId);
        const agent = pairing.liveAgent(state);
        if (!agent || !owns(engine, agent)) continue;
        try {
          const controller = sessionController(engine, agent, pairing);
          controller.l3SinceAttach.requests++;
          if (paused(state) || engine.appendOnlyGuard(agent, options) || !hybridSettings(engine.liveConfig).stageFold) {
            controller.invalidateGrant();
            controller.configure(agent, options);
            break;
          }
          const text = controller.notice(agent, options);
          if (text) {
            const notice = pairing.createUserMessage({
              content: [{ type: "text", text }],
              source: { kind: "live-compact-notice" },
            });
            const messages = Object.freeze([...options.messages, notice]);
            request = Object.freeze(markers.markAgentLoopRequest({ ...options, messages }));
            controller.l3SinceAttach.notices++;
          }
        } catch (error) {
          engine.ctx.logger?.warn?.("Live Compact notice unavailable: " + error.message);
        }
        break;
      }
    }
    return Reflect.apply(dispatch, this, [request, ...rest]);
  }
  Object.defineProperty(llm, key, { configurable: true, writable: true, value: wrapped });
  return () => {
    if (llm[key] !== wrapped) return;
    if (descriptor) Object.defineProperty(llm, key, descriptor);
    else delete llm[key];
  };
}

function join(table, service, engine, install) {
  const key = original(service);
  let hub = table.get(key);
  if (!hub) {
    const engines = new Set();
    hub = { engines, dispose: install(key, engines) };
    table.set(key, hub);
  }
  hub.engines.add(engine);
  return () => {
    if (!hub.engines.delete(engine) || hub.engines.size) return;
    table.delete(key);
    hub.dispose();
  };
}

export function installHybrid(engine, pairing) {
  const tools = engine.hostService("tools");
  if (!tools?.register || !tools.ctx?.on) return;
  // During 1.2.0 HMR the last old preset still owns the shared tool. Earlier
  // replacements and the new root must join once it releases the name. Wait
  // until the registration transaction finishes before inspecting the hub.
  const registry = original(tools);
  const lookup = registry.getRegistration ?? registry.registered ?? registry.get;
  const occupied = () => !registries.has(registry) && lookup?.call(registry, "live_compact_context");
  if (occupied()) {
    let pending, remove;
    const stop = registry.ctx.on("tools/change", () => {
      if (pending) return;
      pending = setImmediate(() => {
        pending = undefined;
        try {
          if (engine.disposed || occupied()) return;
          stop();
          remove = installHybrid(engine, pairing);
        } catch (error) {
          engine.ctx.logger?.warn?.("Live Compact tools unavailable: " + error.message);
        }
      });
    });
    return () => {
      stop();
      clearImmediate(pending);
      remove?.();
    };
  }
  const remove = join(registries, tools, engine, (t, set) => register(t, set, pairing));
  let unwrap;
  try {
    const llm = engine.hostService("llm");
    if (typeof llm?.stream === "function") unwrap = join(streams, llm, engine, (service, set) => {
      const markers = agentLoopMarkers(engine.hostService("pluginPackages"), pairing, engine.ctx.logger);
      return wrap(service, set, pairing, markers);
    });
  } catch (error) {
    remove();
    throw error;
  }
  return () => {
    unwrap?.();
    remove();
  };
}

const commandHubs = new WeakMap(), webHubs = new WeakMap();
const hint = "status | preset latest|paper-v1|experimental|inherit | freeze | unfreeze | disable | enable";

// A service can be shared by multiple preset revisions. Never use the first
// engine's config, or accept a web session ID as an archive directory.
function controlsFor(engines, pairing) {
  function run(sessionId, request, invokingAgent) {
    if (!sessionId) return null;
    let resident = false, unmanaged = false;
    for (const engine of engines) {
      const registry = invokingAgent ? null : engine.hostService("agents");
      // A weak reference can outlive the agent that owned this ID.
      const agent = invokingAgent ?? (typeof registry?.get === "function"
        ? registry.get(sessionId) : pairing.liveAgent(engine.sessionState.get(sessionId)));
      if (!agent) continue;
      resident = true;
      if (agent.session?.id !== sessionId) continue;
      if (!owns(engine, agent)) {
        const active = activeCompaction(agent);
        // Missing or unstable lookups cannot establish a competing owner.
        if (active != null && original(active) === original(activeCompaction(agent)) &&
            ![...engines].some(candidate => original(active) === original(candidate))) unmanaged = true;
        continue;
      }
      const controller = sessionController(engine, agent, pairing);
      if (request) changeControls(controller.state, agent, request.action, request.preset);
      return controlStatus(engine, agent, controller, { dock: !invokingAgent });
    }
    if (unmanaged && !request && !invokingAgent) {
      return { sessionId, managed: false, showStatusPill: false, reason: "other-compaction-engine" };
    }
    return resident ? null : undefined;
  }
  return {
    async getStatus(id) {
      const live = run(id);
      if (live !== undefined) return live;
      // DSH can show a stored conversation without mounting its Agent. Do not
      // resume it, open an event reader or derive an archive path from a web ID.
      for (const engine of engines) {
        if (engine.disposed || engine.standDown() || !hybridSettings(engine.liveConfig).showStatusPill) continue;
        const storage = engine.hostService("sessionPersistence");
        if (typeof storage?.stat !== "function") continue;
        const stored = await storage.stat(id);
        const current = run(id);
        if (current !== undefined) return current;
        const header = stored?.header;
        if (!engines.has(engine) || engine.disposed || engine.standDown() ||
            !hybridSettings(engine.liveConfig).showStatusPill || header?.id !== id || header.cwd === undefined ||
            header.origin === "subagent" || stored.formatStatus === "migration-required") return null;
        return { sessionId: id, cold: true };
      }
      return null;
    },
    action: body => run(body.sessionId, body),
    async handler({ agent, rawInput }) {
      const [action, preset, extra] = (String(rawInput ?? "").trim() || "status").split(/\s+/);
      if (extra || (action === "preset"
        ? !["latest", "vnext", "experimental", "paper-v1", "inherit"].includes(preset)
        : preset || !["status", "freeze", "unfreeze", "disable", "enable"].includes(action)))
        return { kind: "error", text: "Usage: /live-compact " + hint };
      try {
        const status = await run(agent?.session?.id, action === "status" ? null : { action, preset }, agent);
        return status
          ? { kind: "success", text: "Live Compact " + JSON.stringify(status, null, 2) }
          : { kind: "error", text: "No active Live Compact session" };
      } catch {
        return { kind: "error", text: "Live Compact could not access session controls" };
      }
    },
  };
}

export function installControls(engine, pairing) {
  const cleanup = [];
  function bind(name, table, install) {
    try {
      const service = engine.hostService(name);
      if (typeof service?.register !== "function") return;
      cleanup.push(join(table, service, engine, (host, engines) =>
        install(host, controlsFor(engines, pairing)) ?? (() => {})));
    } catch {
      engine.ctx.logger?.warn?.("Live Compact controls unavailable for " + name);
    }
  }
  bind("commands", commandHubs, (commands, controls) => commands.register({
    name: "live-compact", description: "Live Compact session status, preset, freeze and enable controls",
    input: { hint }, handler: controls.handler,
  }));
  bind("webServer", webHubs, (webServer, controls) => registerLiveCompactDock({ webServer }, controls));
  return () => { for (const dispose of cleanup) dispose(); };
}
