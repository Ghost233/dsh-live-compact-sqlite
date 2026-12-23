// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { recordHybridStats, shadowDirectory } from "./shadow.js";
import { randomUUID } from "node:crypto";
import { archiveBatch, loadArchive, readArchive } from "./penro-vault.js";
import { inheritedSource } from "./penro-inheritance.js";
import { validArchiveId } from "./penro-ids.js";
import { fidelityContract } from "./penro-presets.js";
import { isCheckpointKind } from "./plan.js";
import { hybridSettings } from "./settings.js";
import {
  PolicyController,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
  inventoryContext,
  deletionBoundaryError,
} from "./penro-policy.js";

export const MAX_FOLD_CHANGES = 8;

const minimumSaving = (tokens) => Math.max(256, Math.ceil(tokens * 0.01));

function foldCheckpoint(pairing, compactionId, text, directory) {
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

function groupsOf(engine, session, pairing) {
  const result = [];
  const nodes = session.surface.nodes;
  const meter = engine.ctx.tokenMeter;
  const prices = new Map(meter.measure(session).nodes.map((n) => [n.seq, n.tokens]));
  const updates = pairing.visibleTodoUpdates(session, nodes);
  const lastTodo = updates[0]?.open ? nodes[updates[0].index] : undefined;
  const systemBoundary = nodes.findLastIndex((seq) => session.eventAt(seq).type === "system/message");
  for (let i = 0; i < nodes.length; ) {
    const start = nodes[i];
    const e = session.eventAt(start);
    if (!["assistant/message", "tool/result", "user/message"].includes(e.type)) {
      i++;
      continue;
    }
    const message = session.deriveEventMessage(e);
    const kind = checkpoint(message) ? "summary" : e.type === "user/message" ? "user" : "work";
    const seqs = [start];
    let complete = pairing.before(session, start);
    while (!pairing.after(session, nodes[i])) {
      if (i + 1 >= nodes.length || session.eventAt(nodes[i + 1]).type !== "tool/result") {
        complete = false;
        break;
      }
      seqs.push(nodes[++i]);
    }
    const messages = seqs.map((seq) => session.deriveEventMessage(session.eventAt(seq)));
    const tokens = seqs.reduce((n, seq, j) => n + (prices.get(seq) ?? meter.estimateMessage(messages[j])), 0);
    const group = {
      start,
      end: nodes[i++],
      id: groupId(kind, start),
      kind,
      complete,
      tokens,
      seqs,
      messages,
      tool: calls(message).length > 0,
    };
    if (kind === "user") group.genuineUser = pairing.genuineUser ? pairing.genuineUser(session, start) : true;
    if (i - 1 <= systemBoundary || seqs.includes(lastTodo)) group.complete = false;
    result.push(group);
  }
  return result;
}

// Host notices still separate ranges, but do not replace the user who received the grant.
function activeUserSeq(groups) {
  return groups.findLast((g) => g.kind === "user" && g.genuineUser !== false)?.start ??
    groups.findLast((g) => g.kind === "user")?.start;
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

function soloCall(controller, groups, exec) {
  const session = exec.agent.session;
  const outerId = exec.rootCallId || exec.callId;
  const nested = !!exec.parent || outerId !== exec.callId;
  const active = groups.at(-1);
  const outerCalls = calls(active?.messages[0]);
  if (
    !outerId || !active || session.eventAt(active.start).type !== "assistant/message" ||
    outerCalls.length !== 1 || outerCalls[0].id !== outerId || active.messages.length !== 1 ||
    session.surface.nodes.at(-1) !== active.start ||
    groups.some((g) => !g.complete && g.tool && calls(g.messages[0]).length > 1 &&
      g.messages.length <= calls(g.messages[0]).length)
  ) throw Error("Fold must be called alone");
  if (nested) {
    if (outerCalls[0].name !== "run_code" || outerId === exec.callId) throw Error("Fold must be called alone");
    for (const event of session.snapshotEvents()) {
      if (
        (event.type === "tool/ptc-dispatch-start" || event.type === "tool/ptc-dispatch") &&
        event.data.rootCallId === outerId && (event.data.subCallId ?? event.data.callId) !== exec.callId
      ) throw Error("Fold must be called alone");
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

export class PenroSessionController {
  pending = new Map();
  sealedOuterIds = new Set();
  steps = 0;
  lastRead = new Map();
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
    const route = agent.session.requestHeader?.()?.config ?? agent.options ?? {};
    const model = options.model ?? route.model;
    const tier = resolveModelConservatism(model, hybridSettings(this.engine.liveConfig).foldConservatism);
    const window =
      options.contextWindow ??
      agent.session.requestContext?.()?.contextWindow ??
      route.contextWindow ??
      agent.options?.contextWindow ??
      this.state.contextWindow ??
      200000;
    this.contextWindow = window;
    const reserve =
      Number.isFinite(route.maxTokens) && route.maxTokens > 0 && route.maxTokens < window / 2
        ? route.maxTokens
        : Math.min(16384, Math.floor(window * 0.15));
    this.rates = resolvePriceRates(model, options.priceRates, options.cost);
    const cw = options.cacheWriteMultiplier ??
      (options.cost?.cacheWrite && options.cost.input > 0 ? options.cost.cacheWrite / options.cost.input : 1);
    this.cacheWriteMultiplier = Number.isFinite(cw) && cw > 0 ? cw : 1;
    if (this.model !== model) this.invalidateGrant();
    this.model = model;
    this.tier = tier;
    const config = {
      ...tier,
      preset: "latest",
      usableWindow: Math.max(Math.floor(window * 0.5), window - reserve),
      rates: this.rates,
      cliff: resolvePricingCliff(model),
      cacheWriteMultiplier: this.cacheWriteMultiplier,
    };
    if (this.policy) this.policy.updateConfig(config);
    else this.policy = new PolicyController(config);
    return this;
  }
  log(kind, details) {
    const state = this.state;
    const count = {
      "ingress-offload": "ingressOffloadCount",
      "stage-fold": "stageFoldCount",
      recall: "recallCount",
    }[kind];
    state[count] = (state[count] ?? 0) + 1;
    state.ingressSavedTokens = (state.ingressSavedTokens ?? 0) + (details.ingressSavedTokens ?? 0);
    try {
      this.engine.recordDecision(state, { ...details, kind });
      recordHybridStats(shadowDirectory(), count, details.ingressSavedTokens ?? 0);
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
  recordArchiveMiss() {
    this.policy.onReuseObserved(this.policy.getReuseTau(), true);
  }
  sealed(exec) {
    return this.sealedOuterIds.has(exec.rootCallId || exec.callId);
  }
  invalidateGrant() {
    this.grant = null;
    this.requestSeq = -1;
  }
  resetFoldRejections() {
    this.turnFoldRejections = 0;
    this.consecutiveFoldRejections = 0;
    this.foldPausedForTurn = false;
    this.foldCooldownUntilStep = 0;
  }
  foldPaused() {
    return this.foldPausedForTurn || this.steps < this.foldCooldownUntilStep;
  }
  recordFoldRejection(reason, alreadyPaused = false) {
    this.turnFoldRejections++;
    this.consecutiveFoldRejections++;
    if (!alreadyPaused) {
      if (/shadow backup is full|unavailable session archive/i.test(reason)) {
        this.foldPausedForTurn = true;
        this.foldCooldownUntilStep = this.steps + 12;
      } else if (this.turnFoldRejections >= 2 || this.consecutiveFoldRejections >= 3) {
        this.foldPausedForTurn = true;
        if (this.consecutiveFoldRejections >= 3)
          this.foldCooldownUntilStep = this.steps + Math.min(32, 8 * (this.consecutiveFoldRejections - 1));
      }
      if (this.foldPausedForTurn) this.invalidateGrant();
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
    this.latest = 0;
    this.latestFromUsage = false;
    this.latestSurfaceGen = undefined;
    this.policy?.resetStepBaseline();
  }
  onNativeCompacted() {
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
  onLocalPrune(info, session) {
    this.foldCooldownUntilStep = 0;
    const delta = Number.isFinite(info.afterTokens) && Number.isFinite(info.beforeTokens)
      ? info.afterTokens - info.beforeTokens
      : info.summaryTokens - info.removedTokens;
    this.rebaseSurface(delta, session);
    const groups = groupsOf(this.engine, session, this.pairing);
    const activeUserSeq = groups.findLast((g) => g.kind === "user")?.start;
    const done = activeUserSeq !== undefined && info.chunkEnd < activeUserSeq;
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
    if (event.type === "turn/start") {
      this.turnFoldRejections = 0;
      this.foldPausedForTurn = false;
      this.invalidateGrant();
      this.lastRead.clear();
      this.lastOutputTokens = undefined;
      this.expireOffloads(true);
      this.policy?.onUserTurn();
    }
    if (event.type !== "assistant/message") return;
    const u = event.data.usage;
    this.lastOutputTokens = Number.isFinite(u?.outputTokens) && u.outputTokens > 0
      ? Math.round(u.outputTokens) : undefined;
    if (this.grant && this.requestGeneration !== session?.surface?.contentGeneration) this.onSurfaceChanged();
    if (u) {
      const promptIn = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
      const nextLatest = promptIn > 0 ? promptIn : (u.totalTokens ?? 0) - (u.outputTokens ?? 0);
      if (Number.isFinite(nextLatest) && nextLatest > 0) {
        if (!this.latestFromUsage) this.policy.resetStepBaseline();
        this.latest = nextLatest;
        this.latestFromUsage = true;
        this.latestSurfaceGen = session?.surface?.contentGeneration;
      }
    }
    this.steps++;
    for (const path of stepFiles(event.data.message)) {
      const previous = this.lastRead.get(path);
      if (previous !== undefined) this.policy.onReuseObserved(this.steps - previous, false);
      this.lastRead.delete(path);
      if (this.lastRead.size >= 1024) this.lastRead.delete(this.lastRead.keys().next().value);
      this.lastRead.set(path, this.steps);
    }
    this.expireOffloads();
  }
  notice(agent, options) {
    const session = agent.session;
    this.configure(agent, options);
    if (this.latest > 0 && this.latestSurfaceGen !== session.surface.contentGeneration) this.onSurfaceChanged();
    if (this.foldPaused()) {
      this.invalidateGrant();
      return;
    }
    if (this.requestSeq === session.seq && this.requestGeneration === session.surface.contentGeneration)
      return this.grant?.notice;
    const groups = groupsOf(this.engine, session, this.pairing);
    const prior = this.requestGeneration === session.surface.contentGeneration ? this.grant : null;
    this.grant = null;
    this.requestSeq = session.seq;
    this.requestGeneration = session.surface.contentGeneration;
    if (!groups.some((g) => g.complete && (g.kind === "work" || g.kind === "summary"))) return;
    const user = activeUserSeq(groups);
    const measured = this.engine.ctx.tokenMeter.measure(session).totalTokens;
    // Appends can raise pressure without changing contentGeneration. The meter
    // already includes the anchor; do not add it twice or feed it back as usage.
    const pressure = Math.max(this.latest, measured);
    const decision = this.policy.decide(groups, pressure);
    const last = groups.at(-1);
    const followsRetryStep = prior && last?.complete && last.start === prior.retryStep &&
      prior.user === user && prior.session.deref() === session &&
      prior.provider === options.provider && prior.window === this.contextWindow;
    const retry = !decision.shouldNotify || !!followsRetryStep;
    if (retry) {
      // A find or validation rejection earns one immediate follow-up, even
      // under urgent pressure, never the old grant or a larger scope.
      if (!followsRetryStep || prior.retry) return;
    }
    const allowed = new Set(retry ? decision.authorizedIds.filter((id) => prior.spans.has(id)) : decision.authorizedIds);
    const eligible = groups.filter((g) => g.complete && g.kind !== "user" && allowed.has(g.id));
    if (!eligible.length) return;
    if (retry && (eligible.length !== prior.spans.size ||
        eligible.some((g) => prior.spans.get(g.id) !== g.seqs.join(",")))) return;
    const ranges = [];
    let previous;
    for (const g of groups) {
      if (!g.complete || g.kind === "user" || !allowed.has(g.id)) {
        previous = null;
        continue;
      }
      const prev = ranges.at(-1);
      if (prev && previous === prev.last && g.kind === prev.last.kind) {
        prev.groups.push(g);
        prev.last = g;
        prev.tokens += g.tokens;
      } else ranges.push({ first: g, last: g, tokens: g.tokens, groups: [g] });
      previous = g;
    }
    // Price the same envelope used by commit, after joining adjacent small groups.
    const id = "00000000-0000-0000-0000-000000000000";
    const directory = `<penro_directory>\n- a [1 tok] → fold:${id}#L1-L1\n</penro_directory>`;
    const minCheckpointTokens = this.engine.ctx.tokenMeter.estimateMessage(foldCheckpoint(this.pairing, id, "a", directory));
    const foldable = ranges.filter(({ tokens }) => tokens - minCheckpointTokens >= minimumSaving(tokens));
    if (!foldable.length) return;
    const headroom = Math.max(0, Math.round((this.policy.cfg.usableWindow - pressure) / 1000));
    const removable = retry ? prior.decision.removableTokens : decision.removableTokens;
    const render = (shown) => {
      const shownTokens = shown.reduce((sum, range) => sum + range.tokens, 0);
      const target = Math.max(1, Math.round(Math.min(removable, shownTokens) / 1000));
      const guidance = [
        decision.urgent && "Low headroom (~" + headroom + "K before limit). Fold now.",
        decision.foldOnlyAuthorized && (shown.some(({ first, last }) => first.kind === "summary" && first !== last)
          ? "Merge adjacent summaries within a listed xA..xB range into one current-state summary."
          : "Condense verbose listed summary entries (x*) individually; do not merge separate entries across user turns."),
        !decision.urgent && !decision.foldOnlyAuthorized &&
          "Aim to save ~" + target + "K net; skip if finishing soon or too little is obsolete.",
        "Protected tail: " + (decision.protectedTailStartId ?? "latest request and recent tools") + ".",
        `Submit 1–${MAX_FOLD_CHANGES} changes in one call.`,
        ptcOnly(this.engine, agent, options?.tools)
          ? "Call run_code alone with only await tools.live_compact_context({action:'fold',changes:[{start_id,end_id,text}]}). Use tools.live_compact_context({action:'find',queries:[...]}) to inspect groups."
          : "Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.",
        "r=work; x=summary. Each listed entry (id or a..b) is a separate surface block. Never span start_id..end_id across entries or user/protected turns. Select multiple entries in listed order without skipping an intervening listed entry of the same kind.",
        this.tier.fidelityContract ? fidelityContract : "Preserve constraints, decisions, evidence, failures and next actions.",
      ].filter(Boolean).join("\n");
      const entries = shown.map(({ first, last, tokens }) => {
        const ids = first === last ? first.id : first.id + ".." + last.id;
        const title = rangeTitle(first);
        return ids + " (" + tokens + " tokens, " + first.kind + (title ? ": " + title : "") + ")";
      });
      return "<live_compact_notice>Completed ranges: " + entries.join(", ") + ".\n" + guidance + "</live_compact_notice>";
    };
    const shown = foldable.slice(0, MAX_FOLD_CHANGES);
    let notice = render(shown);
    while (shown.length > 1 && this.estimate(notice) > 800) {
      shown.pop();
      notice = render(shown);
    }
    // A filtered-out block must neither be deletable nor count as a skipped entry.
    const spans = new Map();
    for (const range of shown)
      for (const g of range.groups) spans.set(g.id, g.seqs.join(","));
    const inRange = (id) => spans.has(id);
    this.grant = {
      decision: {
        ...decision,
        authorizedIds: decision.authorizedIds.filter(inRange),
        authorizedWorkIds: decision.authorizedWorkIds.filter(inRange),
        authorizedSummaryIds: decision.authorizedSummaryIds.filter(inRange),
      },
      retry,
      provider: options.provider,
      window: this.contextWindow,
      user,
      notice,
      allowed: new Set(spans.keys()),
      session: new WeakRef(session),
      spans,
    };
    return notice;
  }
  async execute(args, exec) {
    const session = exec.agent.session;
    exec.signal?.throwIfAborted();
    if (this.sealed(exec)) throw Error("Fold must be called alone");
    if (args.action === "read") {
      const base = typeof args.target === "string" ? args.target.split("#")[0] : "";
      if (base === "fold:index") return readArchive(session, args, this.estimate);
      let origin, page;
      try {
        if (session.inheritedEventCount > 0)
          origin = await inheritedSource(this.engine, session, args.target, exec.signal);
        page = readArchive(session, args, this.estimate, origin);
      } catch (error) {
        exec.signal?.throwIfAborted();
        if (error.code === "ENOENT") {
          const copy = inheritedCopy(session, base);
          if (copy) throw Error(`Inherited archive unavailable: inherited ${copy} only in this session`);
        }
        if (!origin) throw error;
        throw Error("Inherited archive unavailable: missing or unverifiable original, or invalid read range");
      }
      const ingressKey = base.startsWith("ingress:") ? base : "ingress:" + base;
      if (base.startsWith("ingress:") || this.pending.has(ingressKey)) this.recordReread(ingressKey);
      else this.recordArchiveMiss();
      this.log("recall", { target: args.target });
      return page;
    }
    if (this.grant && this.requestGeneration !== session.surface.contentGeneration) this.onSurfaceChanged();
    if (args.action === "find") {
      const groups = groupsOf(this.engine, session, this.pairing);
      if (
        !Array.isArray(args.queries) ||
        !args.queries.length ||
        args.queries.length > 8 ||
        args.queries.some((q) => typeof q !== "string" || !q.trim() || q.length > 512)
      )
        throw Error("Expected 1–8 literal queries");
      const latest = groups.findLastIndex((g) => g.kind === "user");
      const matches = [];
      for (const [i, g] of groups.entries()) {
        if (!g.complete || g.kind === "user" || (i >= latest && !this.grant?.allowed.has(g.id))) continue;
        const text = g.messages.map(content).join("\n");
        const index = args.queries.map((q) => text.indexOf(q)).find((n) => n >= 0);
        if (index != null)
          matches.push({ id: g.id, tokens: g.tokens, cue: cue(text.slice(Math.max(0, index - 35), index + 90)) });
        if (matches.length === 20) break;
      }
      const active = groups.at(-1);
      const outer = calls(active?.messages[0]);
      if (this.grant && outer.length === 1 && outer[0].id === (exec.rootCallId || exec.callId))
        this.grant.retryStep = active.start;
      return { matches };
    }
    if (!["fold", "replace"].includes(args.action) || !hybridSettings(this.engine.liveConfig).stageFold)
      throw Error("Unsupported action");
    if (this.engine.appendOnlyGuard(exec.agent)) throw Error("Append-only reasoning guard");
    if (this.foldPaused()) {
      this.recordFoldRejection("fold-paused", true);
      throw Error("Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)");
    }
    const groups = groupsOf(this.engine, session, this.pairing);
    try {
      if (this.busy || this.state.opPin || this.state.maintenanceJob || this.engine.disposed)
        throw Error("Session busy");
      const outer = soloCall(this, groups, exec);
      if (!this.grant || this.grant.session.deref() !== session || this.grant.user !== activeUserSeq(groups))
        throw Error("No current fold notice");
      this.busy = true;
      try {
        const result = await commit(this, groups, args.changes, exec, outer);
        this.resetFoldRejections();
        return result;
      } finally {
        this.busy = false;
      }
    } catch (error) {
      if (!exec.signal?.aborted) {
        // A bundled call consumes its own grant without earning a validation retry.
        const active = groups.at(-1);
        if (error?.message === "Fold must be called alone" && active && this.grant?.session.deref() === session &&
            this.grant.user === activeUserSeq(groups) && active.start === session.surface.nodes.at(-1) &&
            session.eventAt(active.start).type === "assistant/message" &&
            calls(active.messages[0]).some((call) => call.id === (exec.rootCallId || exec.callId)))
          this.invalidateGrant();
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
    for (const line of [label, ...body.split("\n")]) {
      // Split pathological single-line JSON at code-point boundaries. The
      // verbatim host messages remain intact in the companion JSON record.
      let rest = line;
      do {
        let length = Math.min(6000, rest.length);
        while (length > 512 && estimate(rest.slice(0, length)) > 1950) length = Math.floor(length / 2);
        if (length < rest.length && /[\uD800-\uDBFF]/.test(rest[length - 1])) length--;
        const part = rest.slice(0, length);
        const cost = Math.max(1, Math.ceil(Buffer.byteLength(part) / 3));
        if (size + cost > 2000) flush();
        if (!size) anchor = cue(part.length > 20 ? part : body.slice(0, 160));
        lines.push(part);
        size += cost;
        rest = rest.slice(length);
      } while (rest.length);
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

// Separate changes can each leave a completed list visible while their
// union would expose a previous, still-open list.
function revivesTodo(updates, nodes, used) {
  const removed = (update) => used.has(groupId("work", nodes[update.index]));
  if (!updates.length || !removed(updates[0])) return false;
  return updates[0].open || updates.find((update) => !removed(update))?.open === true;
}

async function commit(controller, groups, changes, exec, outer) {
  const { engine, pairing, grant, estimate } = controller;
  const { agent } = exec,
    { session } = agent;
  if (!Array.isArray(changes) || !changes.length || changes.length > MAX_FOLD_CHANGES) {
    grant.retryStep = outer.seq;
    throw Error(`Expected 1–${MAX_FOLD_CHANGES} changes`);
  }
  const used = new Set();
  const plans = changes.map(({ start_id, end_id, text }, index) => {
    const targetEndId = end_id ?? start_id;
    const i = groups.findIndex((g) => g.id === start_id),
      j = groups.findIndex((g) => g.id === targetEndId);
    if (i < 0 || j < i || typeof text !== "string" || !text.trim() || text.length > 32000) {
      grant.retryStep = outer.seq;
      throw Error("Invalid fold range or summary");
    }
    const span = groups.slice(i, j + 1);
    for (const g of span) {
      if (used.has(g.id) || !g.complete || g.end >= outer.seq || grant.spans.get(g.id) !== g.seqs.join(",")) {
        grant.retryStep = outer.seq;
        if (grant.spans.has(start_id) && grant.spans.has(targetEndId) && !grant.spans.has(g.id))
          throw Error(`Protected or stale range: ${start_id}..${targetEndId} crosses unlisted ${g.kind} group ${g.id}; submit separate changes for separate listed entries`);
        throw Error("Protected or stale range");
      }
      used.add(g.id);
    }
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
    const message = foldCheckpoint(pairing, compactionId, text.trim(), dir.text);
    const tokens = (m) => engine.ctx.tokenMeter.estimateMessage(m);
    const summaryTokens = tokens(message);
    const removedTokens = dir.metadata.messages.reduce((n, m) => n + tokens(m), 0);
    const removedSummaryTokens = span
      .filter((g) => g.kind === "summary")
      .reduce((n, g) => n + tokens(g.messages[0]), 0);
    if (
      !Number.isSafeInteger(summaryTokens) ||
      !Number.isSafeInteger(removedTokens) ||
      summaryTokens <= 0 ||
      removedTokens - summaryTokens < minimumSaving(removedTokens)
    ) {
      grant.retryStep = outer.seq;
      throw Error("Insufficient net saving");
    }
    const price = { shadowedRange: { start, end }, shadowedSeqs: seqs, shadowedTokenCount: removedTokens };
    const observation = {
      kind: removedSummaryTokens ? "fold" : "append",
      removedTokens,
      summaryTokens,
      removedSummaryTokens,
      removedSummaryCount: span.filter((g) => g.kind === "summary").length,
      pool:
        removedTokens === removedSummaryTokens
          ? "fold"
          : groups.indexOf(span[0]) > groups.findLastIndex((g) => g.kind === "user")
            ? "active"
            : "done",
    };
    return { target, dir, message, price, observation, verify, summaryTextTokens: estimate(text.trim()) };
  });
  const boundaryError = deletionBoundaryError(grant.decision, [...used]);
  if (boundaryError) {
    grant.retryStep = outer.seq;
    throw Error(boundaryError);
  }
  delete grant.retryStep;
  let beforeMeasured;
  exec.signal?.throwIfAborted();
  const items = plans.map(({ target, dir }) => ({ target, text: dir.transcript, extra: dir.metadata }));
  archiveBatch(engine, agent, items, () => {
    exec.signal?.throwIfAborted();
    if (engine.appendOnlyGuard(agent) || engine.standDown() || engine.disposed || grant !== controller.grant) throw Error("Inactive engine");
    const currentOuter = soloCall(controller, groupsOf(engine, session, pairing), exec);
    if (currentOuter.seq !== outer.seq) throw Error("Fold must be called alone");
    for (const plan of plans) plan.verify();
    beforeMeasured = engine.ctx.tokenMeter.measure(session).totalTokens;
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
  for (const { message, price, observation } of plans) {
    const { start, end } = price.shadowedRange;
    const event = session.append("compaction/prune", price);
    session.append("user/message", message, {
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
      sourceEventSeqs: [event.seq, ...price.shadowedSeqs],
    });
    controller.policy.onCompacted(observation);
  }
  try {
    const afterMeasured = engine.ctx.tokenMeter.measure(session).totalTokens;
    controller.rebaseSurface(afterMeasured - beforeMeasured, session);
  } catch {
    controller.onSurfaceChanged();
    engine.ctx.logger?.warn?.("Live Compact could not measure the fold");
  }
  await engine.ctx.sessions.flush(session);
  for (const { target, observation } of plans)
    controller.log("stage-fold", { target, ...observation, kind: "stage-fold" });
  return { folded: plans.map((p) => p.target) };
}
