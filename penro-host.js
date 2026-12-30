// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { agentLoopMarkers } from "./adapter.js";
import { compactPrefixMessages } from "./compact-prefix.js";
import { confirmedPrefix, leavePrefix, mayProject, stagePrefix } from "./penro-prefix-state.js";
import { continuation as continuing, opaquePrefixMessage, prefixRoute } from "./penro-route.js";
import { hybridSettings, routeSettings } from "./settings.js";
import { isBridgeCallId, MAX_FOLD_CHANGES, PenroSessionController } from "./penro-fold.js";
import { changeControls, controlStatus, paused } from "./penro-controls.js";
import { registerLiveCompactDock } from "./penro-dock.js";
import { priceNotice, revisionPlan } from "./penro-revisions.js";
import { prefixInspector } from "./penro-subagents.js";
import { pendingIngressMetrics, prepareOffload } from "./penro-ingress.js";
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

// Session IDs survive reopen. Check the objects without touching stateFor(),
// which is also the host's authoritative rebind operation.
export function attachedTo(state, session) {
  return (!state?.statsPrefix || state.statsPrefix.session.deref() === session) &&
    (!state?.penro?.session || state.penro.session.deref() === session);
}

export function currentAgent(engine, agent, pairing) {
  const session = agent?.session;
  if (!session?.id) return false;
  const state = engine.sessionState?.get(session.id);
  if (!attachedTo(state, session)) return false;
  const live = pairing.liveAgent(state);
  if (live && original(live) !== original(agent)) return false;
  const registered = engine.hostService?.("agents")?.get?.(session.id);
  return !registered || original(registered) === original(agent);
}

const otherEngine = "This session is managed by another compaction engine (other-compaction-engine)";
function externallyManaged(engines, agent) {
  const active = activeCompaction(agent);
  return active != null && original(active) === original(activeCompaction(agent)) &&
    ![...engines].some(candidate => original(active) === original(candidate));
}

function unavailable(engines, agent) {
  return externallyManaged(engines, agent) ? otherEngine : "No active Live Compact session";
}

function register(tools, engines, pairing) {
  function owner(agent) {
    for (const engine of engines) if (currentAgent(engine, agent, pairing) && owns(engine, agent)) return engine;
  }
  const unregister = tools.register({
    name: "live_compact_context",
    host: "independent",
    description:
      `Read exact archived lines from Live Compact shadow items (action='read', target='ingress:<id>'|'cut:<id>'|'fold:<id>'|'official:<id>'|'<toolCallId>', optional offset/limit/query), search completed context groups (action='find', queries=[...]), or fold completed multi-stage history ranges (action='fold' or 'replace', changes=[{start_id, end_id?, text}], 1–${MAX_FOLD_CHANGES} changes, subject to the notice limit) ONLY when a <live_compact_notice> is present. Send queries only for find and changes only for fold or replace. Call alone. Use text:null to archive and delete a span. To merge non-adjacent summaries, delete the earlier summary and supply reconciled text for the later span in the same call. Only a single experimental append-only factual correction may proceed without a notice.`,
    parameters,
    isConcurrencySafe: () => false,
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, exec) {
      const engine = owner(exec.agent);
      if (!engine) throw Error(unavailable(engines, exec.agent));
      const session = exec.agent.session;
      // A deferred metrics receipt can wake this read while the next archive
      // is already writing. A synchronous recall log must not steal its lock.
      const action = Object.prototype.hasOwnProperty.call(args, "action") ? args.action ?? null : null;
      let pending;
      while ((pending = pendingIngressMetrics() ?? (action === "read" && engine.pendingIngressWrites?.()))) {
        await pending;
        exec.signal?.throwIfAborted();
        if (owner(exec.agent) !== engine || exec.agent.session !== session)
          throw Error(unavailable(engines, exec.agent));
      }
      const controller = sessionController(engine, exec.agent, pairing);
      return JSON.stringify(await controller.execute(args, exec, action));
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
        const { agent } = exec, { session } = agent;
        const controller = sessionController(engine, agent, pairing);
        const compute = (notice, read) => prepareOffload(engine, exec, result, controller, hybridSettings(engine.liveConfig), notice, read);
        // An intact table may fit the window but still need a dependency
        // warning. Price declared revisions with their fallback from the
        // start. Ordinary observations need no history scan until offload.
        const modern = controller.policy.settings.preset !== "paper-v1";
        const declared = modern && result.meta?.liveCompact?.table !== undefined;
        const initial = declared && revisionPlan(exec, result);
        let plan = compute(initial?.fallback && { text: initial.fallback, compared: false });
        if (!plan) return decision;
        const snapshot = session.seq;
        const revision = declared ? initial : modern && revisionPlan(exec, result);
        if (revision?.request) {
          let notice;
          try {
            notice = await engine.tableChange(agent, revision.request, plan.archive.body);
          } catch { /* Missing, stale or unreadable bases can only yield a snapshot. */ }
          if (agent.session !== session || session.seq !== snapshot || !plan.current() || owner(agent) !== engine) return decision;
          const hint = priceNotice(notice, controller.estimate, revision.fallback);
          if (hint && hint !== revision.fallback) plan = compute({ text: hint, compared: true }, plan.read);
          if (!plan) return decision;
        }
        const receipt = await engine.saveIngressAsync(exec.agent, plan.archive);
        const current = () => owner(exec.agent) === engine && hybridSettings(engine.liveConfig).ingressOffload &&
          (!revision || (agent.session === session && session.seq === snapshot)) &&
          plan.current() && receipt.current();
        if (!receipt || !current()) return decision;
        // Staging may yield. No pending trial, charge or worker write until
        // the final check, and no await between that check and publication.
        const commit = await receipt.record(plan.details);
        if (typeof commit !== "function" || !current()) return decision;
        const replacement = plan.publish(commit);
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

const liveStreams = new WeakMap();
const legacyScope = Object.freeze({ first: 0 });

// A native Responses compaction route owns its wire prefix, including the
// first request before it returns a signed item. Check the exact route only.
function nativeRoute(config, options) {
  const rows = config?.responsesCompactionRoutes;
  const list = typeof rows?.get === "function" ? rows.get() : rows;
  return Array.isArray(list) && list.some(row =>
    row?.provider === options.provider && row?.model === options.model);
}

function permitPrefix(engine, agent, state, options) {
  if (paused(state) || state.guardedRequest || !hybridSettings(engine.liveConfig).firstStepPrefix ||
      options.signal?.aborted || options.sessionId !== agent.session.id ||
      routeSettings(engine.liveConfig).appendOnlyReasoningGuard === "on" ||
      nativeRoute(engine.liveConfig, options) || continuing(options) || continuing(agent.options) ||
      continuing(agent.session.requestHeader?.()?.config) || continuing(agent.session.requestContext?.()) ||
      options.messages.some((m, i) => opaquePrefixMessage(m, options.messages, i, options))) return false;
  return prefixRoute(engine, agent, options);
}

function prefixRequest(engine, agent, state, options, request, markers, active, scope) {
  const { session } = agent;
  const checkpoint = options.messages[1];
  if (checkpoint?.source?.kind !== "compact-checkpoint" || !markers.markAgentLoopRequest) return request;
  // A suffix-only grant cannot move the head. Never recompute that decision
  // at a different point in the host's stream or issue an extra model call.
  const route = scope?.first === 0 && active(engine) && permitPrefix(engine, agent, state, options);
  if (!route) {
    leavePrefix(session, checkpoint, "guarded", original(engine));
    return request;
  }
  if (!mayProject(session, checkpoint, original(engine))) return request;
  const ordered = compactPrefixMessages(session, options.messages, stable =>
    stable.every(item => options.messages.some(message => message.id === item.id)));
  if (ordered === options.messages) {
    leavePrefix(session, checkpoint, "unchanged", original(engine));
    return request;
  }
  const stable = ordered.slice(1, ordered.indexOf(checkpoint));
  // Penro may already have appended a notice. Leave it, the original
  // request marker and the prepared registration in their own roles.
  const messages = request === options ? ordered : Object.freeze([...ordered, ...request.messages.slice(options.messages.length)]);
  let projected;
  try {
    projected = Object.freeze(markers.markAgentLoopRequest({ ...request, messages }));
  } catch { /* A host marker that cannot be copied must not alter dispatch. */ }
  if (projected?.messages !== messages || projected.sessionId !== session.id) {
    leavePrefix(session, checkpoint, "guarded", original(engine));
    return request;
  }
  if (!stagePrefix(session, checkpoint, stable, route, {
    owner: new WeakRef(original(engine)), active: new WeakRef(active), agent: new WeakRef(original(agent)),
    signal: options.signal && new WeakRef(options.signal),
  })) return request;
  return projected;
}

export function prefixSummary(engine, agent, session, selected, options) {
  try {
    const checkpoint = selected?.[1];
    if (checkpoint?.source?.kind !== "compact-checkpoint" || options.messages?.length !== selected.length + 1 ||
        agent.session !== session || !owns(engine, agent)) return options;
    // Manual compact commands arrive through a Cordis proxy. Ask the
    // registered engine for the real service before checking the stream slot.
    const llm = original(original(engine).hostService("llm"));
    const live = liveStreams.get(llm.streamWithRegistration ?? llm.stream);
    const state = engine.sessionState.get(session.id);
    if (!state || !live?.active(engine) || !currentAgent(engine, agent, live.pairing)) return options;
    const route = permitPrefix(engine, agent, state, options);
    if (!route) return options;
    const history = options.messages.slice(0, -1);
    if (!history.every((m, i) => m === selected[i])) return options;
    const ordered = compactPrefixMessages(session, history, stable =>
      confirmedPrefix(session, checkpoint, stable, route, original(engine), original(agent)));
    if (ordered === history || (engine.historyEditScope &&
        engine.historyEditScope(agent, undefined, "request")?.first !== 0)) return options;
    return { ...options, messages: [...ordered, options.messages.at(-1)] };
  } catch {
    return options;
  }
}

// A prepared dispatch owns this call's model capabilities before the session
// has a usage anchor. Do not add internal budget fields to the wire request.
function preparedOptions(options, prepared) {
  const { config, modelInfo } = prepared ?? {};
  if (!modelInfo || (config && (config.provider !== options.provider || config.model !== options.model))) return options;
  const contextWindow = modelInfo.context?.contextWindow ?? options.contextWindow;
  // Basic reserves zero when neither the prepared call nor the adapter
  // supplies a cap. Carry that zero through later header/context lookups.
  const maxTokens = config?.maxTokens ?? options.maxTokens ?? modelInfo.defaultMaxTokens ?? 0;
  return { ...options, contextWindow, maxTokens };
}

// Cordis waterfall next() takes *no* arguments. Changing the request inside a
// listener cannot change the final closure. Intercept the one instance dispatch
// immediately before the waterfall, preserving the host's prepared registration.
function wrap(llm, engines, pairing, brands) {
  const key = typeof llm.streamWithRegistration === "function" ? "streamWithRegistration" : "stream";
  const descriptor = Object.getOwnPropertyDescriptor(llm, key);
  const dispatch = llm[key];
  const active = (owner, agent) => llm[key] === wrapped &&
    (engines.has(owner) || Array.from(engines).some(e => original(e) === original(owner))) &&
    (!agent || (currentAgent(owner, agent, pairing) && owns(owner, agent)));
  function wrapped(options, ...rest) {
    let request = options;
    const markers = options?.sessionId && Array.isArray(options.messages) &&
      (brands.pairs ?? [brands]).find(pair => pair.isAgentLoopRequest?.(options));
    if (markers) {
      for (const engine of engines) {
        const state = engine.sessionState.get(options.sessionId);
        const agent = pairing.liveAgent(state);
        if (!currentAgent(engine, agent, pairing) || !owns(engine, agent)) continue;
        let controller;
        // The legacy guard records its decision on state.guardedRequest.
        // A scoped engine must supply its own grant inside this dispatch.
        const scope = engine.historyEditScope ? null : legacyScope;
        try {
          controller = sessionController(engine, agent, pairing);
          const policyOptions = preparedOptions(options, key === "streamWithRegistration" ? rest[0] : undefined);
          // A paused request can start a server-side continuation that survives resume.
          if (engine.appendOnlyGuard(agent, policyOptions) || paused(state) || !hybridSettings(engine.liveConfig).stageFold) {
            controller.invalidateGrant();
            controller.configure(agent, policyOptions);
            request = prefixRequest(engine, agent, state, options, request, markers, active, scope);
            break;
          }
          const text = controller.notice(agent, policyOptions);
          if (text) {
            const notice = pairing.createUserMessage({
              content: [{ type: "text", text }],
              source: { kind: "live-compact-notice" },
            });
            const messages = Object.freeze([...options.messages, notice]);
            request = Object.freeze(markers.markAgentLoopRequest({ ...options, messages }));
            controller.l3SinceAttach.notices++;
          }
          request = prefixRequest(engine, agent, state, options, request, markers, active, scope);
        } catch (error) {
          engine.ctx.logger?.warn?.("Live Compact notice unavailable: " + error.message);
        } finally {
          // configure() may have rebound the controller and reset its counters.
          if (controller) controller.l3SinceAttach.requests++;
        }
        break;
      }
    }
    return Reflect.apply(dispatch, this, [request, ...rest]);
  }
  Object.defineProperty(llm, key, { configurable: true, writable: true, value: wrapped });
  if (brands.isAgentLoopRequest && brands.markAgentLoopRequest) liveStreams.set(wrapped, { active, pairing });
  return () => {
    liveStreams.delete(wrapped);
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
  const inspect = prefixInspector(pairing.firstStepKind);
  const visible = engine => engines.has(engine) && !engine.disposed && !engine.standDown() &&
    hybridSettings(engine.liveConfig).showStatusPill;
  const isChild = (header, id) => header?.origin === "subagent" && header.id === id &&
    typeof header.parentSession === "string" && !!header.parentSession && header.parentSession !== id;
  function residentChild(engine, id) {
    const agent = engine.hostService("agents")?.get?.(id);
    const session = agent ? agent.session : engine.hostService("sessions")?.get?.(id);
    if (session?.id === id && isChild(session.header, id)) return session;
  }
  function writable(engine, agent, controller) {
    const { session } = agent;
    if (!controller?.state || controller.state.retired ||
        [controller, controller.state, session, agent].some(x => x.readOnly || x.writable === false)) return false;
    const { header, id } = session;
    const addresses = [agent.subagent?.address, session.subagent?.address].filter(Boolean);
    const modes = [agent.subagent?.mode, session.subagent?.mode, header?.subagentMode].filter(m => m != null);
    if (header?.origin !== "subagent" && !addresses.length && !modes.length) return true;
    if (!isChild(header, id)) return false;
    for (const address of addresses) {
      if (address.childSessionId !== id || address.parentSessionId !== header.parentSession) return false;
      modes.push(address.mode);
    }
    // A fork may inherit the parent's descriptor. Only the child's own
    // projected descriptor can authorize writes without a live address.
    try {
      const identity = engine.hostService("sessionProjections")?.getProjections?.(session, ["subagent"])?.values?.subagent;
      if (identity) {
        if (!Number.isSafeInteger(identity.seq) || session.isOwnSeq?.(identity.seq) !== true) return false;
        modes.push(identity.mode);
      }
    } catch { /* Older hosts may only expose a live address. */ }
    return modes.length > 0 && modes.every(mode => mode === "continuable");
  }
  function run(sessionId, request, invokingAgent, details = false) {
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
      if (invokingAgent && !currentAgent(engine, agent, pairing)) continue;
      if (!owns(engine, agent)) {
        if (externallyManaged(engines, agent)) unmanaged = true;
        continue;
      }
      const controller = sessionController(engine, agent, pairing);
      if (request) {
        if (!writable(engine, agent, controller)) return null;
        changeControls(controller.state, agent, request.action, request.preset);
      }
      const session = agent.session;
      const result = controlStatus(engine, agent, controller, { dock: !invokingAgent });
      if (details !== "1") return result;
      return result.then(async status => {
        if (!status?.childCount || status.showStatusPill === false) return status;
        const prefix = controller.state.statsPrefix;
        const catalog = prefix?.children;
        if (!catalog || prefix.session.deref() !== session) return null;
        const children = await inspect.children(engine, sessionId, catalog);
        if (!engines.has(engine) || agent.session !== session || controller.state.statsPrefix !== prefix ||
            (typeof registry?.get === "function" && registry.get(sessionId) !== agent) || !owns(engine, agent) ||
            engine.sessionState.get(sessionId) !== controller.state ||
            !hybridSettings(engine.liveConfig).showStatusPill) return null;
        return { ...status, childCount: children.length, children };
      });
    }
    if (unmanaged && !request && !invokingAgent) {
      return { sessionId, managed: false, showStatusPill: false, reason: "other-compaction-engine" };
    }
    return resident ? null : undefined;
  }
  return {
    async getStatus(id, details = false) {
      const currentStatus = () => run(id, null, null, details);
      const live = currentStatus();
      if (live || !id) return live;
      // A still-bound child can belong to a different preset revision. Its
      // event receipts are readable by the owner, but controls must stay with
      // the owning controller. No stateFor(), wake-up or parent substitution.
      for (const engine of engines) {
        if (!visible(engine)) continue;
        const session = residentChild(engine, id);
        if (!session) continue;
        const { parentSession, createdAt } = session.header;
        const card = { sessionId: id, storedChild: true, cold: true, inspectStored: true };
        if (!details) return card;
        const enabled = hybridSettings(engine.liveConfig).firstStepPrefix;
        const history = await inspect.resident(engine, session, enabled).catch(() => null);
        if (!visible(engine) || residentChild(engine, id) !== session ||
            session.header.parentSession !== parentSession || session.header.createdAt !== createdAt) return null;
        const active = currentStatus();
        if (active) return active;
        return history ? { ...card, ...history, readOnly: true } : { ...card, historyUnavailable: true };
      }
      if (live === null) return null;
      // Collapsed pills use metadata only. An explicit expansion can read a
      // bounded snapshot from the host, without ever activating a stored Agent.
      for (const engine of engines) {
        if (!visible(engine)) continue;
        const storage = engine.hostService("sessionPersistence");
        if (typeof storage?.stat !== "function") continue;
        const stored = await storage.stat(id);
        const current = currentStatus();
        if (current !== undefined) return current;
        const header = stored?.header;
        if (!visible(engine) || header?.id !== id || header.cwd === undefined ||
            stored.formatStatus === "migration-required") return null;
        const child = header.origin === "subagent";
        if (child && !isChild(header, id)) return null;
        const enabled = hybridSettings(engine.liveConfig).firstStepPrefix;
        const cold = { sessionId: id, cold: true, ...(child && { storedChild: true }) };
        if ((!child && !enabled) || typeof storage.open !== "function") return cold;
        cold.inspectStored = true;
        if (!details) return cold;
        const history = await inspect.history(engine, storage, stored, enabled, details === "1").catch(() => null);
        const active = currentStatus();
        if (active !== undefined) return active;
        if (!visible(engine)) return null;
        return history ? { ...cold, ...history, readOnly: true } : { ...cold, historyUnavailable: true };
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
          : { kind: "error", text: unavailable(engines, agent) };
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
