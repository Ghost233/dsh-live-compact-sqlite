// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { recordHybridStats, shadowDirectory } from "./shadow.js";
import { randomUUID } from "node:crypto";
import { archiveBatch, loadArchive, readArchive } from "./penro-vault.js";
import { inheritedSource } from "./penro-inheritance.js";
import { linkedEvidence } from "./penro-evidence.js";
import { retainedTables } from "./penro-tables.js";
import { archiveTarget, validArchiveId } from "./penro-ids.js";
import { fidelityContract, resolvePreset } from "./penro-presets.js";
import { collectReadTargets, failedCalls, ptcDispatches, readTargets } from "./penro-read-targets.js";
import { readable } from "./penro-structure-view.js";
import { isCheckpointKind } from "./plan.js";
import { paused } from "./penro-controls.js";
import { hybridSettings } from "./settings.js";
import {
  PolicyController,
  resolveModelConservatism,
  minEconomicRelief,
  resolveBillingRegime,
  localTransport,
  POLICY_PRIORS,
  resolvePriceRates,
  resolvePricingCliff,
  inventoryContext,
  isUserTurnBoundary,
  deletionBoundaryError,
} from "./penro-policy.js";

export const MAX_FOLD_CHANGES = 8;
export const MAX_ECON_FOLD_CHANGES = 4;
const MUTUAL_GAP = 4;
const zeroRent = () => 0;
const ownsField = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const readFields = ["target", "query", "offset", "limit", "column", "ignoreCase"];

function snapshotArray(input, max, count) {
  if (!Array.isArray(input)) return;
  const length = count ?? input.length;
  if (!Number.isSafeInteger(length) || length < 0 || length > max) return;
  return Array.from({ length }, (_, i) => ownsField(input, i) ? input[i] : undefined);
}
const URGENT_GAP = 4;
const POST_FOLD_GAP = 8;
const MIN_URGENT_RELIEF = 256;
const MAX_TURN_FOLD_REJECTIONS = 2;
const FOLD_REJECTION_COOLDOWN_STRIKES = 3;

function foldRetryTrailer(willRetry) {
  return willRetry
    ? " (1 retry left on next step; a second rejection pauses stage fold for this turn.)"
    : " (0 retries left; stage fold is now paused for this turn—continue the task normally.)";
}

const rangeName = (start, end) => start === end ? start : start + ".." + end;

const minimumSaving = (tokens) => Math.max(256, Math.ceil(tokens * 0.01));
const routeKeyOf = (provider, model) => JSON.stringify([provider, model]);

function foldCheckpoint(pairing, compactionId, text, directory) {
  if (text === null) return pairing.createUserMessage({
    content: [{ type: "text", text: `<live_compact_deleted/> [shadow:fold:${compactionId}]` }],
    source: { kind: "spine-fold", compactionId, foldId: compactionId, isDeleted: true },
  });
  const summary = [{ type: "text", text: text + "\n[shadow:fold:" + compactionId + "]\n" + directory }];
  return pairing.checkpoint(summary, { kind: "spine-fold", compactionId, foldId: compactionId });
}

const cue = (s) => s.replace(/\s+/g, " ").replace(/[<>]/g, "").trim().slice(0, 95);
const checkpoint = (m) => isCheckpointKind(m?.source?.kind);
const calls = (m) => m?.content?.filter((b) => b.type === "tool-call") ?? [];
const content = (m) =>
  m?.content
    ?.map((b) =>
      b.type === "text" ? b.text : b.type === "tool-call" ? b.name + " " + b.arguments : "[" + b.type + "]",
    )
    .join("\n") ?? "";
const groupId = (kind, seq) => (kind === "summary" ? "x" : "r") + String(seq).padStart(6, "0");

// The suffix boundary keeps js/json/jsonl and c/cpp distinct.
// Preserve drive letters and 8.3 components so vault checks see the full path.
const FILE_REF_RE = /(?<![\p{L}\p{M}\p{N}_./~-])(?:[A-Za-z]:)?[\p{L}\p{M}\p{N}_./~-]+\.(?:js|jsx|ts|tsx|mjs|cjs|py|c|cc|cpp|h|hpp|rs|go|java|json|jsonl|yml|yaml|toml|md|csv|txt|sh|html|css)\b/gu;

function inputOf(call) {
  try {
    return typeof call.arguments === "string" ? JSON.parse(call.arguments) : call.arguments;
  } catch {
    return undefined;
  }
}

function stepFiles(message) {
  const paths = new Set();
  const root = shadowDirectory().replace(/\\+/g, "/").toLowerCase();
  const isVault = (path) => path.toLowerCase().includes(root) || /compaction-spine|spine-shadow/i.test(path);
  const add = (value) => {
    if (typeof value !== "string" || !value || value.length > 4096) return;
    const path = value.replace(/\\+/g, "/");
    if (!isVault(path)) paths.add(path);
  };
  // Mask the whole root before tokenizing; a space in an unquoted temp
  // directory must not leave a path suffix that looks like a new file.
  const vaultRoot = new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const scan = (raw, shell = false) => {
    const normalized = raw.replace(/\\+/g, "/").replace(vaultRoot, "spine-shadow");
    const rest = !shell ? normalized : normalized.replace(/"([^"\r\n]+)"|'([^'\r\n]+)'/g, (whole, double, single) => {
      const path = double ?? single;
      if (!/\.[^./\s]+$/.test(path)) return whole;
      add(path);
      return " ";
    });
    for (const path of rest.match(FILE_REF_RE) ?? []) add(path);
  };
  for (const call of calls(message)) {
    if (call.name === "live_compact_context") continue;
    const input = inputOf(call);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      scan(typeof call.arguments === "string" ? call.arguments : JSON.stringify(input ?? {}));
      continue;
    }
    // Never run the heuristic over a path field a second time.
    const { path, file_path, filePath, command, ...other } = input;
    for (const direct of [path, file_path, filePath]) add(direct);
    if (typeof command === "string") scan(command, true);
    else if (command != null) scan(JSON.stringify(command));
    if (Object.keys(other).length) scan(JSON.stringify(other));
  }
  return paths;
}

function rangeTitle(group) {
  const message = group.messages[0];
  const call = calls(message)[0];
  if (!call) {
    // DSH checkpoints prepend a fixed warning block before the summary.
    const text = checkpoint(message) ? message.content?.[1]?.text : undefined;
    return cue((text ?? content(message)).slice(0, 150)).slice(0, 48);
  }
  const input = inputOf(call);
  const hint = input?.path ?? input?.file_path ?? input?.command ?? "";
  return cue(call.name + " " + (typeof hint === "string" ? hint : "")).slice(0, 48);
}

function groupsOf(controller, session, measurement = controller.measure(session)) {
  const { engine, pairing } = controller;
  const result = [];
  const nodes = session.surface.nodes;
  const meter = engine.ctx.tokenMeter;
  const prices = new Map(measurement.nodes.map((n) => [n.seq, n.tokens]));
  const updates = pairing.visibleTodoUpdates(session, nodes);
  const lastTodo = updates[0]?.open ? nodes[updates[0].index] : undefined;
  // A system update separates ranges. Earlier settled groups still have
  // their own intact tool pairs and can be priced and folded independently.
  let barrierBefore = false;
  for (let i = 0; i < nodes.length; ) {
    const start = nodes[i];
    const e = session.eventAt(start);
    if (!["assistant/message", "tool/result", "user/message"].includes(e.type)) {
      barrierBefore = true;
      i++;
      continue;
    }
    const message = session.deriveEventMessage(e);
    const kind = checkpoint(message) ? "summary" : e.type === "user/message" ? "user" : "work";
    const seqs = [start];
    let settled = true;
    while (!pairing.after(session, nodes[i])) {
      if (i + 1 >= nodes.length || session.eventAt(nodes[i + 1]).type !== "tool/result") {
        settled = false;
        break;
      }
      seqs.push(nodes[++i]);
    }
    const messages = seqs.map((seq) => session.deriveEventMessage(session.eventAt(seq)));
    const tokens = seqs.reduce((n, seq, j) => n + (prices.get(seq) ?? meter.estimateMessage(messages[j])), 0);
    const group = {
      start,
      barrierBefore,
      end: nodes[i++],
      id: groupId(kind, start),
      kind,
      settled,
      complete: settled && pairing.before(session, start),
      tokens,
      seqs,
      messages,
      tool: calls(message).length > 0,
    };
    if (kind === "user") group.genuineUser = pairing.genuineUser ? pairing.genuineUser(session, start) : true;
    if (seqs.includes(lastTodo)) group.complete = false;
    barrierBefore = false;
    result.push(group);
  }
  return result;
}

// Only adjacent groups of the same kind can share a checkpoint.
function foldRanges(groups, include) {
  const ranges = [];
  let range;
  for (const g of groups) {
    if (!g.complete || g.foldable === false || g.kind === "user" || !include(g)) {
      range = undefined;
    } else if (!g.barrierBefore && range?.last.kind === g.kind) {
      range.groups.push(g);
      range.last = g;
      range.tokens += g.tokens;
    } else {
      range = { first: g, last: g, tokens: g.tokens, groups: [g] };
      ranges.push(range);
    }
  }
  return ranges;
}

// Host notices still separate ranges, but do not replace the user who received the grant.
function activeUserSeq(groups) {
  return groups.findLast(isUserTurnBoundary)?.start;
}

// Inspect the completed program, including dispatches after the find and
// failures caught by run_code. Older hosts only expose the outer result.
function successfulSearch(session, work, innerId) {
  const [outer] = calls(work.messages[0]);
  if (!outer || failedCalls(work.messages).has(outer.id)) return false;
  if (outer.name !== "run_code") return outer.name === "live_compact_context" && outer.id === innerId;
  const events = ptcDispatches(session, outer.id);
  if (!events.length) return true;
  const settled = new Set();
  for (const { type, data } of events) {
    if (data.name !== "live_compact_context" || inputOf(data)?.action !== "find") return false;
    if (type === "tool/ptc-dispatch") settled.add(data.subCallId ?? data.callId);
  }
  return settled.has(innerId) && !failedCalls(events).size &&
    events.every(({ data }) => settled.has(data.subCallId ?? data.callId));
}

function ptcOnly(engine, agent, schemas) {
  try {
    const tools = engine.hostService("tools");
    // 0.2.2 keeps the executor's transport outside the capability registry.
    if (typeof tools?.setExecutor === "function")
      return schemas?.length === 1 && schemas[0].name === "run_code";
    if (!tools?.get?.("run_code", agent)) return false;
    // 0.3 roots expose their callable entries; 0.2 distinguishes SDK schemas
    // from the schemas actually sent to the model.
    const entries = typeof tools.getAll === "function" ? tools.getAll(agent)
      : tools.wireSchemas?.(agent)?.schemas ?? tools.schemas?.(agent);
    return entries?.length === 1 && entries[0].name === "run_code";
  } catch {
    return false;
  }
}

// Reverse MCP dispatch happens before the host has a call to replace. Remember
// only the incompatible route on this live session, including across engine eviction.
const bridgeRoutes = new WeakMap();
const bridgeError = "Fold is unavailable on out-of-band MCP bridge turns (no matching trailing tool call)";
const BRIDGE_CALL_ID_RE = /^agy-mcp-/;
const MIRRORED_BRIDGE_CALL_ID_RE = /^agytc-/;

export function isBridgeCallId(callId) {
  return typeof callId === "string" && BRIDGE_CALL_ID_RE.test(callId);
}

function markBridge(controller, session) {
  if (!session || !controller?.routeKey) return;
  let routes = bridgeRoutes.get(session);
  if (!routes) bridgeRoutes.set(session, routes = new Set());
  routes.add(controller.routeKey);
  controller.invalidateGrant();
}

// Detect a mirrored reverse-MCP tool call on the active route segment (since the
// latest request/context boundary) so resumed sessions skip the first L3 notice
// without tainting unrelated routes after a model switch.
function hasActiveMirroredBridgeCall(session, route) {
  if (typeof session?.eventAt !== "function" || !Number.isInteger(session.seq) ||
      !route.provider || !route.model) return false;
  let sawMirrored = false;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    let event;
    try {
      event = session.eventAt(seq);
    } catch { return false; }
    if (!event) return false;
    if (event.type === "request/context")
      return sawMirrored && event.data?.provider === route.provider && event.data?.model === route.model;
    if (sawMirrored) continue;
    if (event.type === "tool/call") {
      const id = event.data?.callId;
      if (typeof id !== "string" || !MIRRORED_BRIDGE_CALL_ID_RE.test(id)) return false;
      sawMirrored = true;
    } else if (event.type === "assistant/message") {
      const list = calls(event.data?.message);
      if (list.length) {
        if (!list.some((call) => typeof call?.id === "string" && MIRRORED_BRIDGE_CALL_ID_RE.test(call.id)))
          return false;
        sawMirrored = true;
      }
    }
  }
  return false;
}

// A parallel sibling may already have returned. Its result belongs to the
// same trailing group and must not make a native call look like reverse MCP.
function trailingCall(session, group, id) {
  return id && group && session.surface.nodes.at(-1) === group.end &&
    session.eventAt(group.start)?.type === "assistant/message" &&
    calls(group.messages[0]).some(call => call.id === id);
}

function soloCall(controller, groups, exec) {
  const session = exec.agent.session;
  const outerId = exec.rootCallId || exec.callId;
  const nested = !!exec.parent || outerId !== exec.callId;
  const active = groups.at(-1);
  const outerCalls = calls(active?.messages[0]);
  const matched = trailingCall(session, active, outerId);
  if (!matched && (!nested || isBridgeCallId(exec.callId))) {
    markBridge(controller, session);
    throw Error(bridgeError);
  }
  if (
    !matched || outerCalls.length !== 1 || active.messages.length !== 1 ||
    groups.some((g) => !g.complete && g.tool && calls(g.messages[0]).length > 1 &&
      g.messages.length <= calls(g.messages[0]).length)
  ) throw Error("Fold must be called alone");
  if (nested) {
    if (outerCalls[0].name !== "run_code" || outerId === exec.callId) throw Error("Fold must be called alone");
    for (const event of ptcDispatches(session, outerId)) {
      if ((event.data.subCallId ?? event.data.callId) !== exec.callId) throw Error("Fold must be called alone");
    }
  }
  if (controller.sealed(exec)) throw Error("Fold must be called alone");
  return { outerId, seq: active.start, nested };
}

// Inherited nodes are evidence of visible text, not permission to open
// another session directory. Never substitute a preview for missing raw data.
function inheritedCopy(session, target) {
  if (!session.inheritedEventCount) return;
  const [kind, id] = target.split(":");
  for (const seq of session.surface.nodes) {
    if (seq >= session.inheritedEventCount) continue;
    const e = session.eventAt(seq);
    const source = e.data.source;
    if (e.type === "user/message" &&
        ((kind === "fold" && source?.kind === "spine-fold" && source.foldId === id) ||
         (kind === "cut" && source?.kind === "spine-checkpoint" && source.compactionId === id)))
      return "summary";
    if (e.type === "tool/result" && kind === "ingress" && e.data.message.toolCallId === id &&
        content(session.deriveEventMessage(e)).includes(`[shadow:ingress:${id}]`)) return "preview";
  }
}

const newL3Counters = () => ({ requests: 0, evaluations: 0, notices: 0, submissions: 0, commits: 0 });

// L2 and L3 share the prepared request's budget, even before the first usage anchor.
export function penroContext(engine, agent, state, options = {}, settings = hybridSettings(engine.liveConfig), resolved) {
  const header = agent.session.requestHeader?.()?.config ?? agent.options ?? {};
  const context = agent.session.requestContext?.() ?? {};
  const provider = options.provider ?? header.provider ?? context.provider;
  const model = options.model ?? header.model ?? context.model;
  const route = { provider, model };
  const matches = r => (!r?.provider || r.provider === provider) && (!r?.model || r.model === model);
  const request = matches(header) ? header : {};
  const current = matches(context) ? context : {};
  const defaults = matches(agent.options) ? agent.options : undefined;
  const window = options.contextWindow ?? current.contextWindow ?? request.contextWindow ??
    defaults?.contextWindow ?? state.contextWindow ?? 200000;
  // Basic reserves zero for an omitted cap. Keep the defensive estimate
  // only for malformed caps supplied by an unvalidated caller.
  const maxTokens = options.reserveTokens ?? options.maxTokens ?? request.reserveTokens ?? request.maxTokens ??
    current.reserveTokens ?? current.maxTokens ?? defaults?.reserveTokens ?? defaults?.maxTokens ?? 0;
  const reserve = Number.isSafeInteger(maxTokens) && maxTokens >= 0
    ? maxTokens : Math.min(16384, Math.floor(window * 0.15));
  const physicalBudget = Math.max(0, window - reserve);
  const hostPressureLimit = engine.resolveDshPressureLimit?.(agent, route, window, reserve);
  const userCap = settings.penroUsableWindow > 0 ? settings.penroUsableWindow : Infinity;
  const usableWindow = Math.min(physicalBudget, hostPressureLimit > 0 ? hostPressureLimit : Infinity, userCap);
  const cost = options.cost ?? request.cost ?? current.cost ?? defaults?.cost;
  const explicitRates = options.priceRates ?? request.priceRates ?? current.priceRates ?? defaults?.priceRates;
  const routing = resolved ?? engine.engineFor?.(agent, undefined, route, { billing: true });
  // Only explicit pricing can distinguish a paid proxy from a local address.
  const regime = resolveBillingRegime({
    ...route, cost, explicitRates, billingMode: settings.billingMode,
  }, [routing, options, request, current, defaults]);
  return { ...route, window, usableWindow, regime, cost, explicitRates };
}

// Unlisted-route feedback needs an actual cache reading. Missing counters
// can still provide a pressure estimate; infer a missing zero only when the
// receipt balances, as in the cut-usage ledger.
function measuredCacheRead(u) {
  const { inputTokens: input, outputTokens: output, cacheReadTokens: read,
    cacheWriteTokens: write = 0, totalTokens: total } = u;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (!count(write) || (input !== undefined && !count(input)) ||
      (output !== undefined && !count(output)) || (read !== undefined && !count(read))) return;
  const sum = (input ?? 0) + (read ?? 0) + write + (output ?? 0);
  if (!count(sum)) return;
  if (total === undefined) return read;
  if (count(input) && count(output) && total === sum) return read ?? 0;
}

export class PenroSessionController {
  // Transient observations only. Historical checkpoints are counted separately.
  l3SinceAttach = newL3Counters();
  pending = new Map();
  recalledThisTurn = new Set();
  sealedOuterIds = new Set();
  get foldCallCount() { return this.state.foldCallCount ?? 0; }
  get stageFoldCount() { return this.state.stageFoldCount ?? 0; }
  steps = 0;
  detachedSteps = 0;
  observedAssistants = new Set();
  lastRead = new Map();
  readSteps = new Map();
  latest = 0;
  latestFromUsage = false;
  constructor(engine, state, pairing) {
    this.resetFoldRejections();
    this.engine = engine;
    this.state = state;
    this.pairing = pairing;
    this.estimate = (text) => {
      const meter = engine.ctx.tokenMeter;
      const cost = meter.estimateMessage({ role: "user", content: [{ type: "text", text }] });
      if (!Number.isSafeInteger(cost) || cost < 1) throw Error("Invalid text price");
      return cost;
    };
  }
  configure(agent, options = {}) {
    if (this.session?.deref() !== agent.session) {
      if (this.session) {
        // A reopened session may replay identical sequence and generation numbers.
        this.l3SinceAttach = newL3Counters();
        this.busy = false;
        this.correctionFlush = undefined;
        this.cancelCorrection();
        this.onSurfaceChanged();
        this.resetFoldRejections();
        this.pending.clear();
        this.recalledThisTurn.clear();
        this.sealedOuterIds.clear();
        this.lastRead.clear();
        this.readSteps.clear();
        this.lastOutputTokens = this.requestUser = this.policy = this.implicitUsageRoute = undefined;
        this.steps = this.detachedSteps = 0;
        this.clockSeq = undefined;
        this.observedAssistants.clear();
      }
      // Each binding gets a unique token, even if A is reopened after A → B.
      this.session = new WeakRef(agent.session);
    }
    this.configureOptions = Object.fromEntries(["model", "contextWindow", "maxTokens", "reserveTokens", "cacheWriteMultiplier", "priceRates", "cost", "transport"]
      .filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));
    // Preserve the local hint on preset refresh without retaining a URL or its credentials.
    const transport = localTransport(options);
    if (transport) this.configureOptions.transport = transport;
    const settings = hybridSettings(this.engine.liveConfig);
    const preset = resolvePreset(this.state.preset ?? settings.penroPreset ?? "latest");
    const { provider, model, window, usableWindow, regime, cost, explicitRates } =
      penroContext(this.engine, agent, this.state, options, settings);
    const routeKey = routeKeyOf(provider, model);
    if (this.contextWindow !== window || this.policy?.cfg.usableWindow !== usableWindow) this.revokeGrant();
    this.contextWindow = window;
    this.rates = resolvePriceRates(model, explicitRates, cost, { regime });
    const cw = options.cacheWriteMultiplier ?? (cost?.cacheWrite && cost.input > 0 ? cost.cacheWrite / cost.input : 1);
    this.cacheWriteMultiplier = Number.isFinite(cw) && cw > 0 ? cw : 1;
    if (!this.policy || this.routeKey !== routeKey || this.regime !== regime) {
      this.observedRequests = this.observedCacheRead = this.consecutiveUncachedRequests = 0;
      this.uncachedObserved = false;
      this.revokeGrant();
    }
    this.regime = regime;
    const preserve = regime === "local" || regime === "flat";
    const tier = resolveModelConservatism(model, settings.foldConservatism, preset, settings.activeWorkHysteresis,
      { regime, uncachedObserved: this.uncachedObserved });
    if (this.routeKey !== routeKey) {
      this.revokeGrant();
      this.resetUsageBaseline();
      if (this.implicitUsageRoute) this.implicitUsageRoute = false;
      this.lastOutputTokens = undefined;
      this.routeKey = routeKey;
    }
    this.provider = provider;
    this.model = model;
    this.tier = { ...tier, fidelityContract: preset !== "paper-v1" && tier.fidelityContract };
    const config = {
      ...tier,
      preset,
      usableWindow,
      explicitPriceRates: explicitRates != null,
      rentCost: preserve ? zeroRent : undefined,
      rates: this.rates,
      cliff: preserve ? undefined : resolvePricingCliff(model),
      cacheWriteMultiplier: this.cacheWriteMultiplier,
    };
    if (this.policy && this.policy.settings.preset !== preset) {
      this.cancelCorrection();
      this.invalidateGrant();
      this.pending.clear();
      this.recalledThisTurn.clear();
      this.lastRead.clear();
      this.readSteps.clear();
      this.lastOutputTokens = undefined;
      this.resetFoldRejections();
      this.policy = new PolicyController(config);
    } else if (this.policy) this.policy.updateConfig(config);
    else this.policy = new PolicyController(config);
    return this;
  }
  measure(session, { provider, model } = this.grant ?? this) {
    // DSH 0.2–0.4 accept an optional EpochHeader. Preserve tools and other
    // header fields, and leave the logged header and structural prices alone.
    const meter = this.engine.ctx.tokenMeter;
    const header = session.requestHeader?.();
    if (!provider || !model || (header?.config?.provider === provider && header.config.model === model))
      return meter.measure(session);
    return meter.measure(session, { ...header, config: { ...header?.config, provider, model } });
  }
  refreshPreset(agent) {
    return this.configure(agent, this.session?.deref() === agent.session
      ? { ...this.configureOptions, provider: this.provider } : {});
  }
  cancelCorrection() {
    this.pendingCorrection = undefined;
  }
  detach(session) {
    if (this.session?.deref() !== session) return;
    // A store can re-enter the very same object before a queued publication
    // runs. Rotate the token synchronously, even if configure never runs.
    this.session = new WeakRef(session);
    this.cancelCorrection();
    this.correctionFlush = undefined;
    this.busy = false;
    this.invalidateGrant();
  }
  flushCorrection(session, event) {
    const attachment = this.session;
    if (attachment?.deref() !== session) return;
    const pending = this.pendingCorrection;
    if (!pending) return;
    const inactive = () => pending.signal?.aborted || paused(this.state) || this.engine.disposed || this.engine.standDown() ||
      this.state.opPin || this.state.maintenanceJob || this.engine.appendOnlyGuard(pending.agent) ||
      resolvePreset(this.state.preset ?? hybridSettings(this.engine.liveConfig).penroPreset ?? "latest") !== "experimental";
    if (inactive() || session !== pending.session || event.type === "user/message" ||
        event.type === "step/start" || event.type === "turn/start" ||
        event.type === "turn/end" || (event.type === "assistant/message" && event.seq !== pending.outerSeq)) {
      this.cancelCorrection();
      return;
    }
    if (event.type !== "tool/result" || event.data.message.toolCallId !== pending.outerId || pending.queued) return;
    const result = event.data.message;
    if (failedCalls([result]).has(pending.outerId) || result.isError) return this.cancelCorrection();
    // SessionStore publishes tool/result inside its non-reentrant append.
    // Keep the pending object cancellable until the host leaves that boundary.
    const store = this.engine.ctx.sessions;
    const resident = store.get?.(session.id);
    pending.queued = true;
    this.correctionFlush = Promise.resolve().then(() => {
      if (this.session !== attachment || this.pendingCorrection !== pending) return;
      this.cancelCorrection();
      if ((resident && resident !== session) || store.get?.(session.id) !== resident ||
          this.engine.sessionState.get(session.id) !== this.state || !this.engine.ownsSession(session, pending.agent) ||
          inactive() || session.eventAt(event.seq) !== event || pending.generation !== session.surface.contentGeneration ||
          failedCalls(ptcDispatches(session, pending.outerId)).has(pending.innerId)) return;
      const nodes = session.surface.nodes;
      if (nodes.at(-2) !== pending.outerSeq || nodes.at(-1) !== event.seq) return;
      const source = groupsOf(this, session).find((g) => g.id === pending.sourceId);
      if (!source?.complete || source.seqs.join(",") !== pending.sourceSeqs) return;
      // Turn boundaries need not change the surface or be published to this
      // store. A normal step/end after the result is still safe.
      for (let seq = event.seq + 1; seq < session.seq; seq++) {
        const type = session.eventAt(seq)?.type;
        if (!type || type === "step/start" || type === "turn/end" || type === "turn/start" || type === "user/message") return;
      }
      session.append("user/message", pending.message, {
        surfaceOp: "append", sourceEventSeqs: [pending.outerSeq, event.seq, ...source.seqs],
      });
      if (this.session === attachment) {
        // An appended correction confirms the submission but saves no context.
        this.resetRejectionCounters();
        this.state.foldCorrectionCount = (this.state.foldCorrectionCount ?? 0) + 1;
        this.onSurfaceChanged();
        this.log("stage-fold", { target: pending.target, kind: "correction", corrected: pending.sourceId }, undefined, true);
      }
      return store.flush(session);
    }).catch((error) => {
      if (this.session === attachment)
        this.engine.ctx.logger?.warn?.("Live Compact could not flush the correction: " + error.message);
      throw error;
    });
    // The next host boundary can await correctionFlush; keep an unobserved rejection contained.
    this.correctionFlush.catch(() => {});
  }
  log(kind, details, record, firstInCall = false) {
    const state = this.state;
    const count = {
      "ingress-offload": "ingressOffloadCount",
      "stage-fold": "stageFoldCount",
      recall: "recallCount",
    }[kind];
    state[count] = (state[count] ?? 0) + 1;
    if (kind === "stage-fold") {
      this.l3SinceAttach.commits++;
      if (firstInCall) state.foldCallCount = this.foldCallCount + 1;
      details = { ...details, foldCallCount: this.foldCallCount, stageFoldCount: this.stageFoldCount };
    }
    state.ingressSavedTokens = (state.ingressSavedTokens ?? 0) + (details.ingressSavedTokens ?? 0);
    try {
      if (record) return record(details);
      this.engine.recordDecision(state, { ...details, kind });
      recordHybridStats(shadowDirectory(), count, details.ingressSavedTokens ?? 0, firstInCall);
    } catch {
      this.engine.ctx.logger?.warn?.("Live Compact metrics unavailable");
    }
  }
  recordReread(target) {
    const registeredAt = this.pending.get(target);
    if (!this.pending.delete(target)) return;
    if (this.policy.settings.preset === "experimental") this.policy.registerReread(registeredAt);
    else this.policy.onOffloadOutcome(true);
  }
  recordArchiveMiss(source) {
    if (source && this.policy.settings.preset === "latest") {
      // Do not amplify feedback when a long archive needs multiple pages.
      // Saturate instead of evicting: an evicted page could count twice.
      if (this.recalledThisTurn.has(source) || this.recalledThisTurn.size >= 256) return;
      this.recalledThisTurn.add(source);
    }
    if (this.policy.onReuseObserved(this.policy.getReuseTau(), true) !== false)
      this.state.archiveMissCount = (this.state.archiveMissCount ?? 0) + 1;
  }
  sealed(exec) {
    return this.sealedOuterIds.has(exec.rootCallId || exec.callId);
  }
  // A route change revokes permission to edit, but a delivered invitation
  // still has to be settled when its assistant exchange completes.
  revokeGrant() {
    this.grant = null;
    this.requestSeq = -1;
  }
  invalidateGrant() {
    this.revokeGrant();
    this.invitation = null;
  }
  get noticeDelivered() {
    return !!this.invitation;
  }
  resetIgnores() {
    this.invitation = null;
    this.detachedRepeatStep = undefined;
    this.ignoreStreak = this.noticeCooldown = this.urgentCooldown = 0;
  }
  afterStep() {
    const grant = this.grant;
    // A validation failure is accounted for by the rejection circuit. A
    // search spends the invitation now, even if a scoped follow-up survives.
    if (grant?.retryStep != null && !this.invitation?.searchAttempted && !grant.searchId) return;
    if (!this.noticeDelivered) {
      if (grant?.retry) this.invalidateGrant();
      return;
    }
    this.settleInvitation();
    if (!grant?.searchId || grant.retry) this.invalidateGrant();
  }
  settleInvitation() {
    if (this.invitation.urgent && this.invitation.step === this.steps) this.detachedRepeatStep = this.steps;
    this.invitation = null;
    this.ignoreStreak++;
    this.noticeCooldown = this.deadlineStep + Math.min(32, 8 * 2 ** (this.ignoreStreak - 1));
    this.urgentCooldown = this.deadlineStep + URGENT_GAP;
  }
  resetFoldRejections() {
    this.resetIgnores();
    this.postFoldUntil = this.postL3Until = this.exchangeTokens = 0;
    this.resetRejectionCounters();
  }
  resetRejectionCounters() {
    this.turnFoldRejections = 0;
    this.consecutiveFoldRejections = 0;
    this.foldPausedForTurn = false;
    this.foldCooldownUntilStep = 0;
  }
  // Deadlines include detached exchanges. Keep the callback clock separate
  // for read feedback and the one urgent repeat per observed step or turn.
  get deadlineStep() {
    return this.steps + this.detachedSteps;
  }
  advanceClock(session, groups, rejectingSeq) {
    // A pending call normally waits for its results. The rejecting assistant
    // anchors its own deadline now, just as an observed assistant would.
    // Advancing the cursor also prevents a late callback from counting twice.
    const from = this.clockSeq ?? session.seq;
    for (const g of groups) {
      if (g.start < from || g.kind !== "work" || session.eventAt(g.start).type !== "assistant/message") continue;
      if (!g.settled && g.start !== rejectingSeq) {
        this.clockSeq = g.start;
        return;
      }
      if (!this.observedAssistants.delete(g.start)) this.detachedSteps++;
    }
    this.clockSeq = session.seq;
    this.observedAssistants.clear();
  }
  foldPaused() {
    return this.foldPausedForTurn || this.deadlineStep < this.foldCooldownUntilStep;
  }
  recordFoldRejection(reason, alreadyPaused = false) {
    this.turnFoldRejections++;
    this.consecutiveFoldRejections++;
    if (!alreadyPaused) {
      if (/shadow backup is full|unavailable session archive/i.test(reason)) {
        this.foldPausedForTurn = true;
        this.foldCooldownUntilStep = this.deadlineStep + 12;
      } else if (this.turnFoldRejections >= MAX_TURN_FOLD_REJECTIONS || this.consecutiveFoldRejections >= FOLD_REJECTION_COOLDOWN_STRIKES) {
        this.foldPausedForTurn = true;
        if (this.consecutiveFoldRejections >= FOLD_REJECTION_COOLDOWN_STRIKES)
          this.foldCooldownUntilStep = this.deadlineStep + Math.min(32, 8 * (this.consecutiveFoldRejections - 1));
      }
      if (this.foldPausedForTurn) this.revokeGrant();
    }
    try {
      this.engine.recordDecision(this.state, {
        phase: "stage-fold", result: "rejected",
        reason: String(reason || "rejected").slice(0, 160),
        turnFoldRejections: this.turnFoldRejections,
        consecutiveFoldRejections: this.consecutiveFoldRejections,
        paused: this.foldPaused(),
      });
    } catch {}
  }
  onSurfaceChanged() {
    this.invalidateGrant();
    this.resetUsageBaseline();
  }
  resetUsageBaseline() {
    this.latest = 0;
    this.latestFromUsage = false;
    this.latestSurfaceGen = undefined;
    this.policy?.resetStepBaseline();
  }
  onNativeCompacted() {
    this.cancelCorrection();
    this.resetFoldRejections();
    this.onSurfaceChanged();
    this.lastOutputTokens = undefined;
    this.policy?.onCompacted({ kind: "native", removedTokens: 0, summaryTokens: 0, removedSummaryCount: 0 });
  }
  rebaseSurface(delta, session) {
    this.invalidateGrant();
    if (!this.latestFromUsage || this.latest <= 0) return;
    this.latest = Math.max(1, this.latest + delta);
    this.latestSurfaceGen = session.surface.contentGeneration;
    this.policy.onSurfaceDelta(delta);
  }
  hasFoldableSpan(session, measurement) {
    const groups = groupsOf(this, session, measurement);
    const tables = this.policy.settings.preset !== "paper-v1" && retainedTables(session, measurement, this.contextWindow);
    const lastUser = groups.findLast(isUserTurnBoundary);
    const lastWork = groups.findLast(g => g.kind === "work");
    const summaries = groups.filter(g => g.complete && g.kind === "summary").length;
    const ranges = foldRanges(groups, g => {
      if (tables && g.seqs.some(seq => tables.has(seq))) return false;
      return g.kind === "summary" ? summaries >= 2 : g !== lastWork || g.start < lastUser?.start;
    });
    return ranges.some(this.rangeCosts(session).profitable);
  }
  rangeCosts(session) {
    const id = "00000000-0000-0000-0000-000000000000";
    const placeholder = `<penro_directory>\n- a [1 tok] → fold:${id}#L1-L1\n</penro_directory>`;
    const minimum = this.engine.ctx.tokenMeter.estimateMessage(foldCheckpoint(this.pairing, id, "a", placeholder));
    // Price the range's real directory and reserve room for a normal summary; the
    // placeholder above is smaller than a committed checkpoint and can advertise
    // ranges that fail the per-plan net-saving check.
    const cost = range => {
      const dir = directory(session, range.groups, id, this.estimate).text;
      const base = this.engine.ctx.tokenMeter.estimateMessage(foldCheckpoint(this.pairing, id, "a", dir));
      // Keep at least a quarter of the required saving available for the summary text itself.
      const reserve = Math.max(Math.ceil(minimumSaving(range.tokens) / 4), this.policy.est.expectedSummaryOut(range.tokens));
      return base - 1 + reserve;
    };
    const profitable = range => {
      try {
        return range.tokens - cost(range) >= minimumSaving(range.tokens);
      } catch {
        return false;
      }
    };
    return { profitable, minimum };
  }
  get defersLocalCut() {
    return !!this.grant || this.deadlineStep < this.postL3Until;
  }
  get brakingMargin() {
    return this.policy.est.getBrakingMargin(this.policy.cfg.usableWindow, POLICY_PRIORS.DEFAULT_READ_HARD_CAP);
  }
  onLocalPrune(info, session) {
    // Only exchanges after the committed cut consume the mutual cooldown.
    this.clockSeq = session.seq;
    this.observedAssistants.clear();
    if (this.deadlineStep >= this.postFoldUntil) this.exchangeTokens = 0;
    this.postFoldUntil = Math.max(this.postFoldUntil, this.deadlineStep + MUTUAL_GAP);
    this.foldCooldownUntilStep = 0;
    const delta = Number.isFinite(info.afterTokens) && Number.isFinite(info.beforeTokens)
      ? info.afterTokens - info.beforeTokens
      : info.summaryTokens - info.removedTokens;
    this.rebaseSurface(delta, session);
    const groups = groupsOf(this, session);
    const user = activeUserSeq(groups);
    const done = user !== undefined && info.chunkEnd < user;
    const inv = inventoryContext(groups);
    this.policy.onLocalWorkPruned(
      done ? "done" : "active", done ? inv.completedTokens : inv.activeTotalTokens, info.removedTokens,
    );
  }
  expireOffloads(force = false) {
    if (!this.policy || this.policy.settings.preset === "experimental") return;
    const horizon = Math.round(this.policy.getReuseTau());
    for (const [key, step] of this.pending) {
      if (!force && this.steps - step < horizon) continue;
      this.pending.delete(key);
      this.policy.onOffloadOutcome(false);
    }
  }
  observe(event, session) {
    if (this.session?.deref() !== session) return;
    if (event.type === "turn/start") {
      this.recalledThisTurn.clear();
      this.requestUser = undefined;
      this.resetIgnores();
      // A turn can start while frozen or disabled. Keep the cross-turn cooldown.
      this.turnFoldRejections = 0;
      this.foldPausedForTurn = false;
    }
    if (paused(this.state)) {
      this.cancelCorrection();
      this.invalidateGrant();
      return;
    }
    if (this.pendingCorrection && event.type !== "tool/result") this.flushCorrection(session, event);
    // assistant/message advances the clock before tools run. Wait until
    // execute() can distinguish a fold or a solitary find from ordinary work.
    const pending = this.invitation ?? this.grant;
    if (event.type === "step/end" && this.steps > pending?.step) this.afterStep();
    if (event.type === "turn/start") {
      this.invalidateGrant();
      this.lastRead.clear();
      this.readSteps.clear();
      this.lastOutputTokens = undefined;
      this.expireOffloads(true);
      this.policy?.onUserTurn();
    }
    if (event.type === "tool/result") {
      const message = event.data.message;
      const step = this.readSteps.get(message.toolCallId);
      if (step) {
        this.readSteps.delete(message.toolCallId);
        step.messages.push(message);
        step.remaining.delete(message.toolCallId);
        if (!step.remaining.size) this.observeReads(step.messages, step.step, session);
      }
      this.flushCorrection(session, event);
      if (this.steps > pending?.step && event.seq >= pending.end &&
          this.pairing.after(session, event.seq)) this.afterStep();
    }
    if (event.type !== "assistant/message") return;
    if (Number.isSafeInteger(event.seq) && this.clockSeq != null) {
      if (event.seq < this.clockSeq || this.observedAssistants.has(event.seq)) return;
      this.observedAssistants.add(event.seq);
    }
    // A late assistant still advances the exchange clock. Only its own
    // route can use the receipt. Unsequenced usage-only callbacks are
    // unambiguous only until the first switch of the prepared request.
    this.implicitUsageRoute ??= this.routeKey;
    const source = event.data.message?.source;
    const usageRoute = source ? routeKeyOf(source.provider, source.model)
      : event.seq == null && !event.data.message && this.implicitUsageRoute;
    const u = usageRoute === this.routeKey ? event.data.usage : undefined;
    this.lastOutputTokens = Number.isFinite(u?.outputTokens) && u.outputTokens > 0
      ? Math.round(u.outputTokens) : undefined;
    if (this.grant && this.requestGeneration !== session?.surface?.contentGeneration) this.onSurfaceChanged();
    if (u) {
      const promptIn = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
      const nextLatest = promptIn > 0 ? promptIn : (u.totalTokens ?? 0) - (u.outputTokens ?? 0);
      if (Number.isFinite(nextLatest) && nextLatest > 0) {
        const qualified = nextLatest >= 4096;
        const read = this.regime === "unlisted_cloud" && !event.data.interrupted ? measuredCacheRead(u) : undefined;
        if (read !== undefined && (qualified || read > 0)) {
          if (qualified) {
            this.observedRequests++;
            this.observedCacheRead += read;
          }
          this.consecutiveUncachedRequests = read > 0 ? 0 : this.consecutiveUncachedRequests + 1;
          const uncached = this.consecutiveUncachedRequests >= 3;
          if (uncached !== this.uncachedObserved) {
            this.uncachedObserved = uncached;
            const settings = hybridSettings(this.engine.liveConfig);
            const tier = resolveModelConservatism(this.model, settings.foldConservatism, this.policy.settings.preset,
              settings.activeWorkHysteresis, { regime: this.regime, uncachedObserved: uncached });
            this.tier = { ...tier, fidelityContract: this.policy.settings.preset !== "paper-v1" && tier.fidelityContract };
            this.policy.updateConfig({ ...this.policy.cfg, ...tier });
          }
        }
        if (!this.latestFromUsage) this.policy.resetStepBaseline();
        this.latest = nextLatest;
        this.latestFromUsage = true;
        this.latestSurfaceGen = session?.surface?.contentGeneration;
      }
    }
    this.steps++;
    const message = event.data.message;
    const stepCalls = calls(message);
    if (this.policy.settings.preset === "paper-v1" || !Number.isSafeInteger(event.seq) || stepCalls.some((call) => !call.id)) {
      // Older hosts without stable call IDs cannot correlate result failures.
      this.observeFiles(stepFiles(message), this.steps);
    } else if (stepCalls.length) {
      const step = { step: this.steps, messages: [message], remaining: new Set(stepCalls.map((call) => call.id)) };
      for (const call of stepCalls) {
        if (this.readSteps.size >= 1024) this.readSteps.delete(this.readSteps.keys().next().value);
        this.readSteps.set(call.id, step);
      }
    }
    this.expireOffloads();
  }
  observeFiles(paths, step) {
    for (const path of paths) {
      const previous = this.lastRead.get(path);
      if (previous !== undefined) this.policy.onReuseObserved(step - previous, false);
      this.lastRead.delete(path);
      if (this.lastRead.size >= 1024) this.lastRead.delete(this.lastRead.keys().next().value);
      this.lastRead.set(path, step);
    }
  }
  observeReads(messages, step, session) {
    if (!this.policy) return;
    const failed = failedCalls(messages), paths = new Set(), archives = new Set();
    const observe = (call) => {
      if (failed.has(call.id) || call.name === "live_compact_context" || call.name === "penro_context") return;
      for (const target of collectReadTargets(call.name, call.arguments, shadowDirectory()))
        if (!readTargets("read", { path: target }, shadowDirectory()).length) paths.add(target);
      for (const target of readTargets(call.name, call.arguments, shadowDirectory())) archives.add(target);
    };
    for (const call of calls(messages[0])) {
      if (failed.has(call.id)) continue;
      observe(call);
      if (call.name !== "run_code") continue;
      const dispatches = ptcDispatches(session, call.id), failures = failedCalls(dispatches);
      const seen = new Set();
      for (const event of dispatches) {
        if (event.type !== "tool/ptc-dispatch") continue;
        const data = event.data, id = data.subCallId ?? data.callId;
        if (!id || seen.has(id) || failures.has(id)) continue;
        seen.add(id);
        observe({ id, name: data.name, arguments: data.arguments });
      }
    }
    let miss = false;
    for (const target of archives) {
      paths.delete(target);
      if (target.startsWith("ingress:")) this.recordReread(target);
      else miss = true;
    }
    if (miss) this.recordArchiveMiss();
    this.observeFiles(paths, step);
  }
  markBridge(session) {
    markBridge(this, session);
  }
  notice(agent, options = {}) {
    const session = agent.session;
    this.configure(agent, options);
    this.implicitUsageRoute ??= this.routeKey;
    if (paused(this.state) || bridgeRoutes.get(session)?.has(this.routeKey)) {
      this.invalidateGrant();
      return;
    }
    if (this.latest > 0 && this.latestSurfaceGen !== session.surface.contentGeneration) this.onSurfaceChanged();
    if (!this.foldPaused() && this.requestSeq === session.seq && this.requestGeneration === session.surface.contentGeneration)
      return this.grant?.notice;
    const measurement = this.measure(session, this);
    const groups = groupsOf(this, session, measurement);
    this.advanceClock(session, groups);
    if (hasActiveMirroredBridgeCall(session, this)) {
      markBridge(this, session);
      return;
    }
    const user = activeUserSeq(groups);
    if (user != null && (this.requestSeq >= 0 || this.requestUser != null) && user !== this.requestUser) {
      // Detached hosts can append a whole turn without emitting turn/start.
      this.turnFoldRejections = 0;
      this.foldPausedForTurn = false;
      this.resetIgnores();
      this.policy.onUserTurn();
      this.invalidateGrant();
    }
    this.requestUser = user;
    const sameSurface = this.requestSeq >= 0 && this.requestGeneration === session.surface.contentGeneration;
    const prior = sameSurface ? this.grant : null;
    // Only genuine user boundaries terminate a step. Host bookkeeping can
    // follow its result even when the host omits step/end.
    const last = groups.findLast(g => g.kind === "work" || isUserTurnBoundary(g));
    const work = last?.kind === "work" && last.start >= (this.invitation?.end ?? this.requestSeq) ? last : undefined;
    if (sameSurface && !work && this.requestStep === this.steps) return;
    if (work && !work.settled) return;
    if (this.foldPaused()) {
      if (work && this.invitation?.searchAttempted) this.settleInvitation();
      this.revokeGrant();
      return;
    }
    const retry = !!(prior && work && work.start === prior.retryStep &&
      (!prior.searchId || successfulSearch(session, work, prior.searchId)));
    let repeat;
    if ((prior || this.invitation) && work) {
      // Detached sessions retain one urgent repeat per observed step/turn.
      // Metadata and grant replacement never replenish that allowance.
      if (this.noticeDelivered && !this.invitation.searchAttempted && prior?.step === this.steps && prior.decision.urgent &&
          work.complete && work === groups.at(-1) && !prior.retry && prior.retryStep == null && this.detachedRepeatStep !== this.steps) {
        repeat = this.invitation;
        this.detachedRepeatStep = this.steps;
      } else this.afterStep();
    }
    if (this.policy.settings.preset !== "paper-v1") {
      const tables = retainedTables(session, measurement, this.contextWindow);
      for (const group of groups) if (group.seqs.some(seq => tables.has(seq))) group.foldable = false;
    }
    this.grant = null;
    this.requestSeq = session.seq;
    this.requestStep = this.steps;
    this.requestGeneration = session.surface.contentGeneration;
    try {
      return this.offer(agent, options, groups, measurement.totalTokens, { prior, retry, repeat });
    } finally {
      // Only a delivered replacement takes over the original invitation.
      if (repeat && this.invitation === repeat) this.settleInvitation();
    }
  }
  offer(agent, options, groups, measured, { prior, retry, repeat }) {
    const { session } = agent;
    if (!groups.some((g) => g.complete && (g.kind === "work" || g.kind === "summary"))) return;
    // Appends can raise pressure without changing contentGeneration. The meter
    // already includes the anchor; do not add it twice or feed it back as usage.
    const pressure = Math.max(this.latest, measured);
    this.state.peakTokens = Math.max(this.state.peakTokens ?? 0, pressure);
    // Do not let many tiny completed turns satisfy the relief target on
    // paper when no individual range can pay for its own checkpoint.
    const { profitable, minimum } = this.rangeCosts(session);
    const boundary = groups.findLast(isUserTurnBoundary);
    if (boundary) {
      const completed = foldRanges(groups, g => g.kind === "work" && g.start < boundary.start);
      for (const range of completed) {
        if (!profitable(range)) for (const g of range.groups) g.foldable = false;
      }
    }
    const quiet = this.deadlineStep < this.noticeCooldown;
    const postCompaction = this.deadlineStep < this.postFoldUntil;
    const allowUrgent = this.deadlineStep >= this.urgentCooldown;
    const repeatSpent = !repeat && this.detachedRepeatStep === this.steps;
    // Retries inherit the original exchange budget, even on the first
    // unprotected step. Expiry applies only to new invitations.
    const minimumRelief = retry && prior.bypass ? prior.minimumRelief :
      postCompaction && this.exchangeTokens > 0 ? this.exchangeTokens + MIN_URGENT_RELIEF : 0;
    const decision = this.policy.decide(groups, pressure, { quiet, postCompaction, allowUrgent, minimumRelief, deferNotice: true });
    this.l3SinceAttach.evaluations++;
    // A find or validation rejection earns one immediate follow-up, never
    // a fresh, unrestricted offer in place of an expired or consumed retry.
    if (prior?.retryStep != null && (!retry || prior.retry)) return;
    const suppressRoutine = quiet || (postCompaction && !decision.cliff);
    if (!retry && (!decision.shouldNotify || !allowUrgent || (decision.urgent ? repeatSpent : suppressRoutine))) return;
    const allowed = new Set(retry ? decision.authorizedIds.filter((id) => prior.spans.has(id)) : decision.authorizedIds);
    for (const group of groups) if (group.foldable === false) allowed.delete(group.id);
    const eligible = groups.filter((g) => g.complete && g.kind !== "user" && allowed.has(g.id));
    if (!eligible.length) return;
    if (retry && (eligible.length !== prior.spans.size ||
        eligible.some((g) => prior.spans.get(g.id) !== g.seqs.join(",")))) return;
    const foldable = foldRanges(groups, g => allowed.has(g.id)).filter(profitable);
    if (!foldable.length) return;
    const bypass = minimumRelief > 0 && (decision.urgent || (retry && prior.bypass));
    const maxChanges = retry ? prior.maxChanges :
      decision.urgent || decision.cliff ? MAX_FOLD_CHANGES : MAX_ECON_FOLD_CHANGES;
    const programOnly = ptcOnly(this.engine, agent, options.tools);
    if (bypass && programOnly) return;
    const headroom = Math.max(0, Math.round((this.policy.cfg.usableWindow - pressure) / 1000));
    const removable = retry ? prior.decision.removableTokens : decision.removableTokens;
    const render = (shown) => {
      const shownTokens = shown.reduce((sum, range) => sum + range.tokens, 0);
      const target = Math.max(1, Math.round(Math.min(removable, shownTokens) / 1000));
      const guidance = [
        decision.urgent && "Low headroom (~" + headroom + "K before limit). Fold now.",
        bypass && `Save at least ${MIN_URGENT_RELIEF} net tokens after the fold call and result.`,
        decision.foldOnlyAuthorized && (shown.some(({ first, last }) => first.kind === "summary" && first !== last)
          ? "Merge adjacent summaries within a listed xA..xB range into one current-state summary."
          : "Condense verbose listed summary entries (x*) individually; do not merge separate entries across user turns."),
        !decision.urgent && !decision.foldOnlyAuthorized &&
          "Aim to save ~" + target + "K net; skip if finishing soon or too little is obsolete.",
        "Protected tail: " + (decision.protectedTailStartId ?? "latest request and recent tools") + ".",
        `Submit 1–${maxChanges} changes in one call.`,
        programOnly
          ? "Call run_code alone with only await tools.live_compact_context({action:'fold',changes:[{start_id,end_id,text}]}). Use tools.live_compact_context({action:'find',queries:[...]}) to inspect groups."
          : "Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.",
        "r=work; x=summary. " + (this.policy.settings.preset === "paper-v1" ? "" :
          "Select one contiguous block per kind in listed order, not numeric ID order.\n") +
          "Each listed entry is a separate surface block. For A..B pass {\"start_id\":\"A\",\"end_id\":\"B\"}. For a single ID omit end_id. Never span across entries or user/protected turns. Select multiple entries in listed order without skipping an intervening listed entry of the same kind. Use text:null to delete an obsolete entry. To reconcile non-adjacent summaries, delete the earlier entry and put the reconciled text in the later entry in the same call.",
        this.policy.settings.preset === "experimental" &&
          "For one summary only: correction:true appends a factual correction at the tail and preserves the original; override:true explicitly permits a non-shrinking in-place rewrite. Use only one mode per change.",
        this.policy.settings.preset !== "paper-v1" &&
          "Keep numeric parameters, dimensions, coordinates, units and constraints verbatim.",
        this.tier.fidelityContract ? fidelityContract : "Preserve constraints, verbatim task codebooks/schemas/mappings, decisions, evidence, failures and next actions; never fabricate missing definitions.",
      ].filter(Boolean).join("\n");
      const entries = shown.map(({ first, last, tokens }) => {
        const ids = rangeName(first.id, last.id);
        const title = rangeTitle(first);
        return ids + " (" + tokens + " tokens, " + first.kind + (title ? ": " + title : "") + ")";
      });
      return "<live_compact_notice>Completed ranges: " + entries.join(", ") + ".\n" + guidance + "</live_compact_notice>";
    };
    const routine = maxChanges === MAX_ECON_FOLD_CHANGES && this.policy.settings.preset !== "paper-v1";
    const qualifies = (shown) => {
      if (!bypass && !routine) return true;
      // Each final block pays for its own checkpoint, even when all
      // eligible ranges fit in the notice. Retries inherit the original cap.
      const relief = shown.reduce((sum, { first, tokens }) => {
        const expected = first.kind === "summary" ? this.policy.est.expectedFoldOut(tokens)
          : this.policy.est.expectedSummaryOut(tokens);
        return sum + Math.max(0, tokens - Math.max(minimum, expected));
      }, 0);
      const summaryCount = decision.foldOnlyAuthorized ? shown.reduce((n, r) => n + r.groups.length, 0) : 0;
      const required = bypass ? minimumRelief : Math.min(minEconomicRelief(this.policy.cfg.usableWindow),
        summaryCount >= 4 ? 4000 : Infinity);
      return relief >= required;
    };
    let shown, notice;
    const starts = routine && !retry ? foldable.length : 1;
    for (let i = 0; i < starts; i++) {
      shown = foldable.slice(i, i + maxChanges);
      while (shown.length && qualifies(shown)) {
        const text = render(shown);
        if ((!routine && shown.length === 1) || this.estimate(text) <= 800) {
          notice = text;
          break;
        }
        shown.pop();
      }
      if (notice) break;
    }
    if (!notice) return;
    // A filtered-out block must neither be deletable nor count as a skipped entry.
    const spans = new Map();
    for (const range of shown)
      for (const g of range.groups) spans.set(g.id, g.seqs.join(","));
    const inRange = (id) => spans.has(id);
    // #106 keeps the economic reminder visible. Under pressure a search
    // retains just the original scope for one step without another notice.
    const silent = retry && prior.searchId && prior.decision.urgent;
    this.grant = {
      decision: {
        ...decision,
        authorizedIds: decision.authorizedIds.filter(inRange),
        authorizedWorkIds: decision.authorizedWorkIds.filter(inRange),
        authorizedSummaryIds: decision.authorizedSummaryIds.filter(inRange),
      },
      retry,
      maxChanges,
      bypass,
      minimumRelief,
      step: this.steps,
      end: session.seq,
      provider: this.provider,
      model: this.model,
      window: this.contextWindow,
      user: this.requestUser,
      notice: silent ? undefined : notice,
      entries: shown.map(({ first, last, groups }) => ({
        label: rangeName(first.id, last.id), ids: groups.map(g => g.id),
      })),
      allowed: new Set(spans.keys()),
      session: new WeakRef(session),
      spans,
    };
    if (silent) return;
    this.invitation = { step: this.steps, end: session.seq, urgent: decision.urgent };
    this.policy.onNoticeDelivered(decision);
    return notice;
  }
  async execute(args, exec, action = ownsField(args, "action") ? args.action : undefined) {
    const session = exec.agent.session;
    const attachment = this.session;
    exec.signal?.throwIfAborted();
    if (attachment?.deref() !== session) throw Error("No active Live Compact session");
    // A caught validation error is still a search attempt. Only a successful
    // solitary search can separately earn searchId and a scoped retry.
    if (action === "find" && this.invitation) this.invitation.searchAttempted = true;
    if (action === "fold" || action === "replace") {
      this.l3SinceAttach.submissions++;
      // A later fold in the same search program is not a standalone
      // submission. Its rejection must not forgive the search.
      if (this.grant && !this.invitation?.searchAttempted) this.invitation = null;
    }
    if (this.sealed(exec)) throw Error("Fold must be called alone");
    if (isBridgeCallId(exec.callId) && ["read", "find"].includes(action)) markBridge(this, session);
    const hasChanges = ownsField(args, "changes");
    const hasQueries = ownsField(args, "queries");
    if ((!hasQueries && "queries" in args) || (!hasChanges && "changes" in args))
      throw Error("Expected 1–8 literal queries for find or own changes for fold or replace. Inherited arguments are invalid.");
    if (action === "read") {
      if (hasChanges || hasQueries) throw Error("For read, remove changes and queries.");
      args = Object.fromEntries(readFields.filter(key => ownsField(args, key)).map(key => [key, args[key]]));
      const base = archiveTarget(args.target)?.key ?? "";
      const { preciseQuery, queryDetails } = hybridSettings(this.engine.liveConfig);
      const readOptions = { preciseQuery, queryDetails };
      if (base === "fold:index") return readArchive(session, args, this.estimate, undefined, undefined, readOptions);
      let origin, page, source;
      try {
        if (session.inheritedEventCount > 0)
          origin = await inheritedSource(this.engine, session, args.target, exec.signal);
        page = readArchive(session, args, this.estimate, origin, key => { source = key; }, readOptions);
      } catch (error) {
        exec.signal?.throwIfAborted();
        if (error.code === "ENOENT") {
          const copy = inheritedCopy(session, base);
          if (copy) throw Error(`Inherited archive unavailable: inherited ${copy} only in this session`);
        }
        if (!origin) throw error;
        throw Error("Inherited archive unavailable: missing or unverifiable original, or invalid read range");
      }
      if (attachment !== this.session) return page;
      if (!origin && !paused(this.state) && this.policy.settings.preset !== "paper-v1") {
        const evidence = await linkedEvidence(this.engine, exec.agent, args, page, this.estimate, exec.signal);
        exec.signal?.throwIfAborted();
        if (attachment !== this.session) return page;
        if (evidence) {
          page.evidence = evidence;
          this.recordReread(evidence.target);
        }
      }
      if (this.policy.settings.preset === "latest") {
        if (source?.startsWith("ingress:")) this.recordReread(source);
        else if (source) this.recordArchiveMiss(source);
      } else {
        const ingressKey = base.startsWith("ingress:") ? base : "ingress:" + base;
        if (base.startsWith("ingress:") || this.pending.has(ingressKey)) this.recordReread(ingressKey);
        else this.recordArchiveMiss();
      }
      this.log("recall", { target: args.target });
      return page;
    }
    if (this.grant && this.requestGeneration !== session.surface.contentGeneration) this.onSurfaceChanged();
    // A grant cannot outlive instructions appended after its notice, even
    // on hosts where an append does not bump the replacement generation.
    if (this.grant && session.surface.nodes.some(seq => seq >= this.grant.end &&
        session.eventAt(seq).type === "system/message")) this.invalidateGrant();
    if (action === "find") {
      if (hasChanges) throw Error("For find, send queries only. Remove changes and retry find.");
      const queries = hasQueries && snapshotArray(args.queries, 8);
      if (!queries?.length || queries.some(q => typeof q !== "string" || !q.trim() || q.length > 512))
        throw Error("Expected 1–8 literal queries");
      const groups = groupsOf(this, session);
      const latest = groups.findLastIndex(isUserTurnBoundary);
      const paper = this.policy.settings.preset === "paper-v1";
      const matches = [];
      let truncated = false;
      for (const [i, g] of groups.entries()) {
        if (!g.complete || g.kind === "user" || (i >= latest && !this.grant?.allowed.has(g.id))) continue;
        const text = g.messages.map(content).join("\n");
        const index = queries.map((q) => text.indexOf(q)).find((n) => n >= 0);
        if (index != null) {
          matches.push({ id: g.id, tokens: g.tokens, cue: cue(text.slice(Math.max(0, index - 35), index + 90)) });
          if (!paper && matches.length === 20) {
            truncated = true;
            break;
          }
        }
      }
      if (paper && matches.length > 20)
        throw Error(`${matches.length} matches; refine the query to at most 20 current nodes.`);
      const active = groups.at(-1);
      const outer = calls(active?.messages[0]);
      if (this.grant && outer.length === 1 && outer[0].id === (exec.rootCallId || exec.callId) &&
          this.grant.retryStep == null && this.grant.session.deref() === session &&
          !groups.some(g => g.kind === "work" && g.start >= this.grant.end && g.start < active.start)) {
        this.grant.retryStep = active.start;
        this.grant.searchId = exec.callId;
      }
      return truncated
        ? { matches, truncated: true, hint: "Showing first 20 matches; narrow queries to see more." }
        : { matches };
    }
    if (!["fold", "replace"].includes(action) || !hybridSettings(this.engine.liveConfig).stageFold)
      throw Error("Unsupported action");
    if (this.state.enabled === false) throw Error("Live Compact is disabled for this session");
    if (this.state.frozen) throw Error("Live Compact is frozen for this session");
    if (this.engine.appendOnlyGuard(exec.agent)) throw Error("Append-only reasoning guard");
    if (this.foldPaused()) {
      this.recordFoldRejection("fold-paused", true);
      throw Error("Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)");
    }
    const groups = groupsOf(this, session);
    try {
      if (this.busy || this.pendingCorrection || this.state.opPin || this.state.maintenanceJob || this.engine.disposed)
        throw Error("Session busy");
      const outer = soloCall(this, groups, exec);
      const willRetry = this.turnFoldRejections + 1 < MAX_TURN_FOLD_REJECTIONS &&
        this.consecutiveFoldRejections + 1 < FOLD_REJECTION_COOLDOWN_STRIKES;
      if (hasQueries || readFields.some(key => ownsField(args, key))) {
        if (this.grant) this.grant.retryStep = outer.seq;
        const remove = hasQueries ? "Remove queries" : "Remove read arguments";
        const hint = willRetry && this.grant ? " and retry." : ".";
        const search = hasQueries ? " Use find separately to search." : "";
        const retries = this.grant || !willRetry ? foldRetryTrailer(willRetry) : "";
        throw Error(`For fold or replace, send changes only. ${remove}${hint}${search}${retries}`);
      }
      // Validation, correction dispatch and commit all see the same own fields.
      const raw = hasChanges ? args.changes : undefined;
      const rawCount = Array.isArray(raw) ? raw.length : 0;
      const input = snapshotArray(raw, MAX_FOLD_CHANGES, rawCount);
      const changes = input?.map(change => {
        if (!change || typeof change !== "object" || Array.isArray(change)) return null;
        return Object.fromEntries(Object.getOwnPropertyNames(change).map(key => [key, change[key]]));
      });
      if (changes?.some(change => change?.correction === true)) {
        return stageCorrection(this, groups, changes, exec, outer);
      }
      if (!this.grant)
        throw Error("No current fold notice (grant expired, already used, or paused for this turn; wait for a new <live_compact_notice> and continue the task normally)");
      if (this.grant.session.deref() !== session || this.grant.user !== activeUserSeq(groups) ||
          groups.some(g => g.kind === "work" && g.start >= this.grant.end && g.start < outer.seq))
        throw Error("No current fold notice");
      // The program can append arbitrary logs/return values after this
      // dispatch. No safe upper bound exists before irreversible replacement.
      if (this.grant.bypass && (outer.nested || calls(groups.at(-1).messages[0])[0].name === "run_code")) {
        this.invalidateGrant();
        throw Error("Urgent post-fold relief requires a direct live_compact_context call");
      }
      this.busy = true;
      try {
        return await commit(this, groups, changes, exec, outer, rawCount, foldRetryTrailer(willRetry));
      } finally {
        if (this.session === attachment) this.busy = false;
      }
    } catch (error) {
      if (this.session === attachment && !exec.signal?.aborted) {
        if (error?.message === bridgeError) {
          // An unsupported transport cannot be repaired by retrying the prompt.
          try {
            this.engine.recordDecision(this.state, { phase: "stage-fold", result: "rejected", reason: bridgeError });
          } catch { /* Diagnostics must not mask the bridge error. */ }
          throw error;
        }
        // A bundled call consumes its own grant without earning a validation retry.
        const active = groups.at(-1);
        if (trailingCall(session, active, exec.rootCallId || exec.callId)) {
          this.advanceClock(session, groups, active.start);
          if (error?.message === "Fold must be called alone" && this.grant?.session.deref() === session &&
              this.grant.user === activeUserSeq(groups)) this.revokeGrant();
        }
        this.recordFoldRejection(error?.message);
      }
      throw error;
    }
  }
}

function directory(session, groups, target, estimate) {
  const spans = [],
    references = new Set(),
    detached = new Set(),
    lines = [];
  let first = 1,
    size = 0,
    anchor = "";
  function flush() {
    if (!size) return;
    function emit(lo, hi) {
      const count = estimate(lines.slice(lo - 1, hi).join("\n"));
      if (count > 2000 && hi > lo) {
        const mid = Math.floor((lo + hi) / 2);
        emit(lo, mid);
        emit(mid + 1, hi);
        return;
      }
      if (count > 2000) throw Error("Directory span too large");
      spans.push(`- ${lo === first ? anchor : cue(lines[lo - 1])} [${count} tok] → ${target}#L${lo}-L${hi}`);
    }
    emit(first, lines.length);
    first = lines.length + 1;
    size = 0;
  }
  const messages = groups.flatMap((g) => g.messages);
  const seqs = groups.flatMap((g) => g.seqs);
  const prior = [];
  for (const [index, m] of messages.entries()) {
    const seeded = seqs[index] < session.inheritedEventCount;
    const inherited = seeded ? detached : references;
    const summary = checkpoint(m);
    const fromLine = lines.length + 2; // Skip the role label.
    if (seeded && summary && m.source.foldId) {
      // Child commits never open a parent archive. Only a verified read can follow this edge.
      references.add(`- Inherited stage (source required) → fold:${m.source.foldId}:catalog`);
    } else if (summary && !seeded) {
      const source = m.source;
      if (source.foldId) {
        const old = loadArchive(session, "fold:" + source.foldId);
        // One edge per direct child. Keep one leaf example for quick recall,
        // but never promote an entire earlier directory into its parent.
        const title = rangeTitle({ messages: [m] }).replaceAll("→", " ").toWellFormed();
        inherited.add(`- Earlier stage: ${title} → fold:${source.foldId}:catalog`);
        if (Array.isArray(old.record.messages) && !old.record.messages.some((message) => message.source?.kind === "spine-fold")) {
          const example = old.record.catalog.split("\n").find((line) =>
            line.startsWith("- [shadow:") || line.includes(" tok] → fold:"));
          if (example) inherited.add(example);
        }
      } else if (source.backupName) inherited.add("- [shadow:cut:" + source.compactionId + "]");
    }
    const body = content(m);
    // Embedded directories are navigation, not fresh ingress/cut evidence.
    const marker = m.source?.kind === "spine-fold" ? body.lastIndexOf("\n<penro_directory>\n") : -1;
    const direct = marker < 0 ? body : body.slice(0, marker);
    for (const match of direct.matchAll(/\[shadow:(ingress|cut):([^\]\s]+)\]/g))
      if (validArchiveId(match[1], match[2])) inherited.add("- " + match[0]);
    const label = m.role + (m.toolCallId ? " " + m.toolCallId : "");
    for (const line of [label, ...readable(m.content, estimate).split("\n")]) {
      const cost = Math.max(1, Math.ceil(Buffer.byteLength(line) / 3));
      if (size + cost > 2000) flush();
      if (!size) anchor = cue(line.length > 20 ? line : body.slice(0, 160));
      lines.push(line);
      size += cost;
    }
    if (summary || (seeded && m.role === "tool" && body.includes(`[shadow:ingress:${m.toolCallId}]`))) {
      const kind = seeded ? `Inherited ${summary ? "summary" : "preview"} only` : "Prior summary (verify decisions)";
      prior.push(`- ${kind} → ${target}#L${fromLine}-L${lines.length}`);
    }
  }
  flush();
  if (detached.size) prior.push(`- ${detached.size} source-session archive references omitted`);
  const entries = [...prior, ...references, ...spans];
  const catalog = entries.join("\n");
  let inline = catalog;
  if (estimate(catalog) > 800) {
    const pointer = `- ${entries.length} archived spans → ${target}:catalog`;
    const prefix = [];
    for (const entry of entries) {
      if (estimate([...prefix, entry, pointer].join("\n")) > 800) break;
      prefix.push(entry);
    }
    inline = [...prefix, pointer].join("\n");
  }
  return {
    transcript: lines.join("\n"),
    metadata: { messages, catalog },
    text: "<penro_directory>\n" + inline + "\n</penro_directory>",
  };
}

function stageCorrection(controller, groups, changes, exec, outer) {
  if (controller.policy.settings.preset !== "experimental") throw Error("Correction requires the experimental preset");
  if (changes.length !== 1) throw Error("Append one correction at a time");
  const change = changes[0];
  if (!change || Object.keys(change).some((key) => !["start_id", "end_id", "text", "correction", "override"].includes(key)) ||
      change.correction !== true || change.override !== undefined && typeof change.override !== "boolean" ||
      change.override || change.end_id !== undefined && change.end_id !== change.start_id ||
      typeof change.text !== "string" || !change.text.trim() || change.text.length > 32000 ||
      /<\/?penro_directory\b/.test(change.text)) throw Error("Choose one correction mode for a single summary");
  const source = groups.find((g) => g.id === change.start_id);
  if (!source?.complete || source.kind !== "summary" || source.end >= outer.seq)
    throw Error("Choose one correction mode for a single summary");
  const { engine, pairing, estimate } = controller, { agent } = exec, { session } = agent;
  const compactionId = randomUUID(), target = "fold:" + compactionId;
  const dir = directory(session, [source], target, estimate);
  const message = foldCheckpoint(pairing, compactionId, `Correction to ${source.id}: ${change.text.trim()}`, dir.text);
  const generation = session.surface.contentGeneration;
  archiveBatch(engine, agent, [{ target, text: dir.transcript, extra: dir.metadata }], () => {
    exec.signal?.throwIfAborted();
    if (paused(controller.state) || engine.appendOnlyGuard(agent) || engine.standDown() || engine.disposed ||
        controller.state.opPin || controller.state.maintenanceJob ||
        controller.policy.settings.preset !== "experimental" || generation !== session.surface.contentGeneration)
      throw Error("Inactive engine");
    const current = groupsOf(controller, session);
    if (soloCall(controller, current, exec).seq !== outer.seq ||
        current.find((g) => g.id === source.id)?.seqs.join(",") !== source.seqs.join(","))
      throw Error("Protected or stale range");
  });
  controller.pendingCorrection = {
    agent, session, target, message, outerId: outer.outerId, innerId: exec.callId, outerSeq: outer.seq,
    sourceId: source.id, sourceSeqs: source.seqs.join(","), generation, signal: exec.signal,
  };
  controller.invalidateGrant();
  if (outer.nested) controller.sealedOuterIds.add(outer.outerId);
  return { corrected: source.id, folded: [target], pending: true };
}

// Separate changes can each leave a completed list visible while their
// union would expose a previous, still-open list.
function revivesTodo(updates, nodes, used) {
  const removed = (update) => used.has(groupId("work", nodes[update.index]));
  if (!updates.length || !removed(updates[0])) return false;
  return updates[0].open || updates.find((update) => !removed(update))?.open === true;
}

async function commit(controller, groups, changes, exec, outer, rawCount, retryTrailer) {
  const { engine, pairing, grant, estimate, session: attachment } = controller;
  const { agent } = exec,
    { session } = agent;
  if (!Array.isArray(changes) || !changes.length || changes.length > grant.maxChanges) {
    grant.retryStep = outer.seq;
    const { maxChanges } = grant;
    const hint = rawCount > maxChanges
      ? `submit at most ${maxChanges} listed entries in this call and leave remaining entries for a later notice`
      : `pass 1–${maxChanges} non-overlapping listed entries`;
    throw Error(`Expected 1–${maxChanges} changes (got ${rawCount}; ${hint})${retryTrailer}`);
  }
  const used = new Set();
  const experimental = controller.policy.settings.preset === "experimental";
  const lastUserIndex = groups.findLastIndex(isUserTurnBoundary);
  const plans = changes.map((change, index) => {
    const fields = ["start_id", "end_id", "text", ...(experimental ? ["correction", "override"] : [])];
    if (!change || typeof change !== "object" || Object.keys(change).some((key) => !fields.includes(key))) {
      grant.retryStep = outer.seq;
      throw Error("Invalid fold change");
    }
    let { start_id, end_id } = change;
    const { text, correction, override } = change;
    // Normalize display shorthand only. All grant and surface checks below
    // apply to the same endpoints as an explicit two-field request.
    if (typeof start_id === "string" && (end_id == null || end_id === "")) {
      const range = /^([rx]\d{6})\.\.([rx]\d{6})$/.exec(start_id);
      if (range) [, start_id, end_id] = range;
    }
    if ([correction, override].some((value) => value !== undefined && typeof value !== "boolean"))
      throw Error("Expected boolean correction or override");
    const invalid = message => {
      grant.retryStep = outer.seq;
      throw Error(message);
    };
    const targetEndId = end_id === "" ? start_id : end_id ?? start_id;
    if (![start_id, targetEndId].every(id => typeof id === "string" && /^[rx]\d{6,}$/.test(id)))
      invalid('Invalid fold ID. Split notice A..B as {"start_id":"A","end_id":"B"} or omit end_id for one ID');
    const i = groups.findIndex((g) => g.id === start_id),
      j = groups.findIndex((g) => g.id === targetEndId);
    if (i < 0 || j < 0) invalid("Unknown fold " + (i < 0 ? "start_id" : "end_id") + ". Use IDs from the current notice");
    if (j < i) invalid("Fold end_id precedes start_id. Use the listed order");
    if (text !== null) {
      if (typeof text !== "string" || !text.trim()) invalid("Fold summary must be non-empty text or null for deletion");
      if (text.length > 32000) invalid("Fold summary exceeds 32000 characters");
      if (/<\/?penro_directory\b/.test(text)) invalid("Omit penro_directory tags from the fold summary");
    }
    const span = groups.slice(i, j + 1);
    if ((correction || override) && (span.length !== 1 || span[0].kind !== "summary" || text === null || correction))
      throw Error("Choose one correction mode for a single summary");
    const rangeLabel = rangeName(start_id, targetEndId);
    for (const g of span) {
      if (used.has(g.id))
        invalid(`Protected or stale range: ${rangeLabel} overlaps another change at ${g.id}; submit non-overlapping listed ranges${retryTrailer}`);
      if (!g.complete || g.end >= outer.seq || grant.spans.get(g.id) !== g.seqs.join(",")) {
        if (grant.spans.has(start_id) && grant.spans.has(targetEndId) && !grant.spans.has(g.id)) {
          const inside = new Set(span.map(group => group.id));
          const splits = grant.entries.filter(entry => entry.ids.every(id => inside.has(id) && !used.has(id)))
            .map(entry => entry.label).join(", ");
          invalid(`Protected or stale range: ${rangeLabel} crosses unlisted ${g.kind} group ${g.id}; submit separate changes${splits ? ": " + splits : " for separate listed entries"}${retryTrailer}`);
        }
        invalid(`Protected or stale range: ${rangeLabel}; use listed entries: ${grant.entries.map(entry => entry.label).join(", ")}${retryTrailer}`);
      }
    }
    for (const g of span) used.add(g.id);
    const seqs = span.flatMap((g) => g.seqs);
    const start = seqs[0],
      end = seqs.at(-1);
    const verify = (beforeWrite = false) => {
      const nodes = session.surface.nodes;
      const at = nodes.indexOf(start);
      const updates = pairing.visibleTodoUpdates(session, nodes);
      if (changes.length > 1 && index === changes.length - 1 && revivesTodo(updates, nodes, used)) {
        if (beforeWrite) grant.retryStep = outer.seq;
        throw Error("Combined fold would remove or revive an open todo list");
      }
      if (
        at < 0 ||
        pairing.protectedTodoIndex(updates, at, at + seqs.length - 1) >= 0 ||
        !seqs.every((seq, k) => nodes[at + k] === seq) ||
        !pairing.before(session, start) ||
        !pairing.after(session, end)
      ) {
        if (beforeWrite) grant.retryStep = outer.seq;
        throw Error("Unbalanced or non-contiguous range");
      }
    };
    verify(true);
    const compactionId = randomUUID(),
      target = "fold:" + compactionId;
    const dir = directory(session, span, target, estimate);
    const message = foldCheckpoint(pairing, compactionId, text === null ? null : text.trim(), dir.text);
    const tokens = (m) => engine.ctx.tokenMeter.estimateMessage(m);
    const summaryTokens = tokens(message);
    // DSH checks the prune record against structural prices. Only the route
    // projection tells us how many request tokens the replacement removes.
    const shadowedTokenCount = dir.metadata.messages.reduce((n, m) => n + tokens(m), 0);
    const removedTokens = span.reduce((n, g) => n + g.tokens, 0);
    const removedSummaryTokens = span
      .filter((g) => g.kind === "summary")
      .reduce((n, g) => n + g.tokens, 0);
    const price = { shadowedRange: { start, end }, shadowedSeqs: seqs, shadowedTokenCount };
    const observation = {
      kind: text === null ? "delete" : removedSummaryTokens ? "fold" : "append",
      removedTokens,
      summaryTokens,
      removedSummaryTokens,
      removedSummaryCount: span.filter((g) => g.kind === "summary").length,
      pool:
        removedTokens === removedSummaryTokens
          ? "fold"
          : i > lastUserIndex
            ? "active"
            : "done",
    };
    return { target, compactionId, dir, message, price, observation, verify, text, override, rangeLabel,
      onlySummaries: span.every((g) => g.kind === "summary"),
      summaryTextTokens: text === null ? 1 : estimate(text.trim()) };
  });
  const primary = plans.find((plan) => plan.text !== null);
  const deleted = plans.filter((plan) => plan.text === null);
  if (primary && deleted.length) {
    const links = deleted.map((plan) => `- Reconciled deleted span → ${plan.target}:catalog`);
    const entries = [...links, ...primary.dir.metadata.catalog.split("\n").filter(Boolean)];
    primary.dir.metadata.catalog = entries.join("\n");
    let inline = primary.dir.metadata.catalog;
    if (estimate(inline) > 800) {
      const pointer = `- ${entries.length} archived spans → ${primary.target}:catalog`;
      const prefix = [];
      for (const entry of entries) {
        if (estimate([...prefix, entry, pointer].join("\n")) > 800) break;
        prefix.push(entry);
      }
      inline = [...prefix, pointer].join("\n");
    }
    primary.dir.text = "<penro_directory>\n" + inline + "\n</penro_directory>";
    primary.message = foldCheckpoint(pairing, primary.compactionId, primary.text.trim(), primary.dir.text);
    primary.observation.summaryTokens = engine.ctx.tokenMeter.estimateMessage(primary.message);
  }
  const transferred = controller.policy.settings.preset !== "paper-v1" && primary?.onlySummaries &&
    deleted.length && deleted.every((plan) => plan.onlySummaries) ? [primary, ...deleted] : [];
  const checkSaving = (selected) => {
    const removedTokens = selected.reduce((sum, plan) => sum + plan.observation.removedTokens, 0);
    const summaryTokens = selected.reduce((sum, plan) => sum + plan.observation.summaryTokens, 0);
    const saving = removedTokens - summaryTokens;
    const required = minimumSaving(removedTokens);
    if (saving >= required) return;
    grant.retryStep = outer.seq;
    const overheadTokens = selected.reduce((sum, plan) => sum + (plan.text === null
      ? plan.observation.summaryTokens
      : engine.ctx.tokenMeter.estimateMessage(foldCheckpoint(pairing, plan.compactionId, "", plan.dir.text))), 0);
    if (!Number.isSafeInteger(overheadTokens) || overheadTokens < 0) throw Error(`Invalid fold overhead${retryTrailer}`);
    const maxTextTokens = Math.max(0, removedTokens - required - overheadTokens);
    const rangeLabel = selected.map(plan => plan.rangeLabel).join(", ");
    throw Error(`Insufficient net saving for ${rangeLabel}: removed ${removedTokens} tok - summary ${summaryTokens} tok (overhead ${overheadTokens} tok) = ${saving} tok < required ${required} tok; keep summary text <= ${maxTextTokens} tok or pass text:null to delete${retryTrailer}`);
  };
  for (const plan of plans) {
    const { removedTokens, summaryTokens } = plan.observation;
    // Price the final directory, including links between reconciled summaries.
    plan.saving = removedTokens - summaryTokens;
    const invalidPrice = [plan.price.shadowedTokenCount, removedTokens, summaryTokens]
      .some(tokens => !Number.isSafeInteger(tokens) || tokens <= 0);
    if (invalidPrice) {
      grant.retryStep = outer.seq;
      throw Error(`Invalid fold token counts for ${plan.rangeLabel}${retryTrailer}`);
    }
    if (!plan.override && !transferred.includes(plan)) checkSaving([plan]);
  }
  if (transferred.length && !primary.override) checkSaving(transferred);
  const boundaryError = deletionBoundaryError(grant.decision, [...used]);
  if (boundaryError) {
    grant.retryStep = outer.seq;
    throw Error(boundaryError);
  }
  const saved = plans.reduce((sum, plan) => sum + plan.saving, 0);
  const result = { folded: plans.map(p => p.target) };
  // Direct calls render exactly this JSON. Include the full assistant
  // message and the framed result in the exchange price.
  const callTokens = groups.at(-1).tokens || estimate(JSON.stringify({ action: "fold", changes }));
  const receiptTokens = engine.ctx.tokenMeter.estimateMessage({
    role: "tool", source: { kind: "tool", callId: outer.outerId }, toolCallId: outer.outerId,
    content: [{ type: "text", text: JSON.stringify(result) }], isError: false,
  });
  if (!Number.isSafeInteger(receiptTokens) || receiptTokens < 1) throw Error("Invalid fold receipt price");
  const exchangeTokens = callTokens + receiptTokens;
  const netAfterExchange = saved - exchangeTokens;
  if (grant.bypass && (!Number.isSafeInteger(netAfterExchange) || netAfterExchange < MIN_URGENT_RELIEF)) {
    grant.retryStep = outer.seq;
    const deficit = MIN_URGENT_RELIEF - netAfterExchange;
    throw Error(`Insufficient net saving after fold exchange: gross saving ${saved} tok - call+receipt ${exchangeTokens} tok = ${netAfterExchange} tok < required ${MIN_URGENT_RELIEF} tok; shorten summary text by >= ${deficit} tok (or fold a larger listed entry)${retryTrailer}`);
  }
  delete grant.retryStep;
  let beforeMeasured;
  exec.signal?.throwIfAborted();
  // DSH owns the exact prune schema. Store the signed receipt on our
  // checkpoint source so replay needs neither the provider nor its prices.
  for (const plan of plans) {
    plan.message = pairing.createUserMessage({
      content: plan.message.content,
      source: { ...plan.message.source, foldTokenDelta: plan.saving },
    });
  }
  const items = plans.map(({ target, dir }) => ({ target, text: dir.transcript, extra: dir.metadata }));
  archiveBatch(engine, agent, items, () => {
    exec.signal?.throwIfAborted();
    if (paused(controller.state) || engine.appendOnlyGuard(agent) || engine.standDown() || engine.disposed ||
        controller.state.opPin || controller.state.maintenanceJob || grant !== controller.grant) throw Error("Inactive engine");
    const current = controller.measure(session, grant);
    const currentOuter = soloCall(controller, groupsOf(controller, session, current), exec);
    if (currentOuter.seq !== outer.seq) throw Error("Fold must be called alone");
    for (const plan of plans) plan.verify();
    beforeMeasured = current.totalTokens;
  });
  const callOutputTokens = controller.lastOutputTokens;
  controller.lastOutputTokens = undefined;
  if (callOutputTokens > 0) {
    const totalTextTokens = plans.reduce((n, p) => n + p.summaryTextTokens, 0);
    for (const { observation, summaryTextTokens } of plans)
      observation.compactionOutputTokens = Math.max(1, Math.round(callOutputTokens * summaryTextTokens / totalTextTokens));
  }
  // No await between final validation and the adjacent price/replace pairs.
  if (outer.nested) controller.sealedOuterIds.add(outer.outerId);
  for (const { message, price } of plans) {
    const { start, end } = price.shadowedRange;
    const event = session.append("compaction/prune", price);
    session.append("user/message", message, {
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
      sourceEventSeqs: [event.seq, ...price.shadowedSeqs],
    });
  }
  // SessionStore observers can synchronously attach another agent during
  // either append. Flush the accepted pairs on the original session, but
  // never apply their observations or deltas to a replacement controller.
  if (controller.session === attachment) {
    for (const { observation } of plans) {
      controller.policy.onCompacted(observation);
      if (observation.kind === "delete") controller.state.foldDeleteCount = (controller.state.foldDeleteCount ?? 0) + 1;
    }
    controller.resetFoldRejections();
    // The assistant that made this fold precedes the gap, even if its tool
    // result arrives later and no assistant callback was observed.
    controller.clockSeq = session.seq;
    controller.observedAssistants.clear();
    controller.postFoldUntil = controller.deadlineStep + POST_FOLD_GAP;
    controller.postL3Until = controller.deadlineStep + MUTUAL_GAP;
    controller.exchangeTokens = exchangeTokens;
    controller.state.peakTokens = Math.max(controller.state.peakTokens ?? 0, beforeMeasured);
    controller.state.foldSavedTokens = (controller.state.foldSavedTokens ?? 0) + Math.max(0, saved);
    try {
      const afterMeasured = controller.measure(session, grant).totalTokens;
      controller.rebaseSurface(afterMeasured - beforeMeasured, session);
    } catch {
      controller.onSurfaceChanged();
      engine.ctx.logger?.warn?.("Live Compact could not measure the fold");
    }
  }
  await engine.ctx.sessions.flush(session);
  if (controller.session !== attachment) return result;
  for (const [index, { target, observation }] of plans.entries())
    controller.log("stage-fold", { target, ...observation }, undefined, index === 0);
  return result;
}
