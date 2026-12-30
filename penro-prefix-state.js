import { createHash } from "node:crypto";
import { opaquePrefixMessage } from "./penro-route.js";
import { readRecord, savePrefixRecord } from "./penro-session-file.js";

// DSH persists the native history, not our wire order. A valid receipt must
// reach the last real reply to this checkpoint, including across a restart.
const live = new WeakMap();
const digest = fields => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const fingerprint = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const routeKey = ({ provider, model, api }) => digest([provider, model, api]);
const orderKey = stable => digest(stable.map(m => [m.source.kind, m.id]));
const sameCut = (session, entry) => session.surface?.nodes?.[1] === entry.cut;

function checkpoint(session, message) {
  const cut = session.surface?.nodes?.[1];
  const current = live.get(session);
  if (current && current.id === message.id && current.cut === cut &&
      current.compactionId === message.source.compactionId) return current;
  const key = digest([session.id, session.header?.createdAt, cut, message.id, message.source.compactionId]);
  const entry = { cut, id: message.id, compactionId: message.source.compactionId, key };
  if (session.header?.createdAt != null) {
    try {
      const saved = readRecord(session.id, true);
      // Version 1 has no reply boundary and cannot establish continuity.
      if (saved?.v === 2 && saved.key === key && fingerprint(saved.order) && fingerprint(saved.route) &&
          fingerprint(saved.stamp) && Number.isSafeInteger(saved.through) && saved.through > cut) entry.proof = saved;
    } catch { /* Missing, unreadable or incompatible: no prior grant. */ }
  }
  live.set(session, entry);
  return entry;
}

function hasReply(session, after) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(session.seq) ||
      session.seq <= after || session.seq - after > 4096) return true;
  for (let i = after + 1; i < session.seq; i++) {
    const e = session.eventAt(i);
    if (!e || e.seq !== i) return true;
    // DSH replays partial output after a stop. Only an empty attempt is
    // invisible. An older receipt cannot speak for an untracked partial.
    if (e.type === "assistant/message" && e.data?.message?.content?.length !== 0) return true;
  }
  return false;
}

function replyStamp(session, proof, event, partial = false) {
  const { message: m, turn, step, interrupted } = event?.data ?? {};
  if (event?.type !== "assistant/message" || event.seq !== proof.through || event.surfaceOp !== "append" ||
      (partial ? interrupted !== true : interrupted) || m?.role !== "assistant" || !Array.isArray(m.content) || !m.content.length ||
      !Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || typeof m.id !== "string" || !m.id ||
      m.source?.kind !== "model" || !m.source.provider || !m.source.model || opaquePrefixMessage(m, session, event.seq)) return;
  return digest([proof.key, proof.route, proof.order, event.seq, turn, step, m.id, m.source.provider, m.source.model]);
}

function current(session, entry, partial = false) {
  const proof = partial ? entry.retry : entry.proof;
  return proof && !hasReply(session, proof.through) &&
    replyStamp(session, proof, session.eventAt(proof.through), partial) === proof.stamp;
}

function persist(session, entry, engine) {
  if (session.header?.createdAt == null) return;
  const value = entry.proof ?? { v: 2, key: entry.key, order: "" };
  entry.dirty = true;
  entry.writing = undefined;
  try {
    const write = savePrefixRecord(engine, session.id, value);
    entry.dirty = false;
    if (write) {
      entry.writing = write;
      const complete = failed => {
        if (entry.writing !== write) return;
        entry.writing = undefined;
        entry.dirty = failed;
      };
      write.then(() => complete(false), () => complete(true));
    }
  } catch { /* Retry a failed retirement. A stale file cannot authorize a later reply. */ }
}

function clearGrant(session, entry, engine) {
  entry.pending = undefined;
  entry.retry = undefined;
  if (entry.proof || entry.dirty) {
    entry.proof = undefined;
    persist(session, entry, engine);
  }
}

export function leavePrefix(session, message, state, engine) {
  const entry = checkpoint(session, message);
  clearGrant(session, entry, engine);
  entry.warm = state === "waiting";
  entry.status = { state };
}

export function mayProject(session, message, engine) {
  const entry = checkpoint(session, message);
  // A warm rejection is sticky for this checkpoint. A negative lookup is
  // never cached: a different engine may append a reply between attempts.
  if (current(session, entry) || current(session, entry, true)) return true;
  if (!entry.warm && !hasReply(session, entry.cut)) {
    if (entry.proof) leavePrefix(session, message, "pending", engine);
    return true;
  }
  leavePrefix(session, message, "waiting", engine);
  return false;
}

// The host can reject a registered request before an adapter sees it. Retain
// only the matching step, route and order, never a message or a prompt.
function activeStep(session, cut) {
  for (let i = session.seq - 1; i >= Math.max(0, session.seq - 4096); i--) {
    const e = session.eventAt(i);
    if (e?.seq !== i || e.type === "step/end" || e.type === "turn/end" || i < cut) return;
    if (e.type === "step/start") {
      const { turn, step } = e.data ?? {};
      if (Number.isSafeInteger(turn) && turn > 0 && Number.isSafeInteger(step) && step > 0) return { turn, step };
      return;
    }
  }
}

export function stagePrefix(session, message, stable, route, binding) {
  const entry = checkpoint(session, message);
  const order = orderKey(stable), target = routeKey(route);
  const prior = entry.retry ?? entry.proof;
  const owner = binding?.owner?.deref();
  if ((prior && (prior.order !== order || prior.route !== target)) ||
      (entry.retry && (!owner || entry.retry.owner.deref() !== owner ||
        entry.retry.agent.deref() !== binding.agent.deref() || entry.retry.active.deref() !== binding.active.deref()))) {
    leavePrefix(session, message, "waiting", owner);
    return false;
  }
  const step = activeStep(session, entry.cut);
  if (!step || !owner) {
    leavePrefix(session, message, "guarded", owner);
    return false;
  }
  entry.pending = {
    ...step, from: session.seq, order, target, binding, provider: route.provider, model: route.model,
    instructions: stable.some(m => m.source.kind === "agent-instructions"),
    skills: stable.some(m => m.source.kind === "skill-catalog"),
  };
  if (!entry.proof) entry.status = { state: "pending" };
  return true;
}

export function observePrefix(session, event, engine) {
  try { settle(session, event, engine); }
  catch { /* Optional evidence cannot interfere with host metering or event delivery. */ }
}

function settle(session, event, engine) {
  const entry = live.get(session);
  const pending = entry?.pending;
  if (!pending || pending.binding.owner.deref() !== engine || event.seq < pending.from) return;
  if (event.type !== "assistant/message") {
    if (event.type === "assistant/attempt" || event.type === "step/end" || event.type === "turn/end" ||
        event.type === "step/start" || event.surfaceOp != null) entry.pending = undefined;
    return;
  }
  entry.pending = undefined;
  const { binding, instructions, skills, order, target } = pending;
  const { message, turn, step, interrupted } = event.data ?? {};
  const agent = binding.agent.deref();
  if (!sameCut(session, entry) || event.seq !== session.seq - 1 || turn !== pending.turn || step !== pending.step ||
      message?.source?.provider !== pending.provider || message.source.model !== pending.model ||
      agent?.session !== session || (!interrupted && binding.signal?.deref()?.aborted) ||
      !binding.active.deref()?.(engine, agent)) return;
  if (opaquePrefixMessage(message, session, event.seq)) {
    // The reply revealed a replay constraint after dispatch. Retire any
    // earlier grant, but keep the actual request order for the dock.
    clearGrant(session, entry, engine);
    entry.status = { state: "guarded", lastReordered: true, instructions, skills };
    return;
  }
  const proof = { v: 2, key: entry.key, order, route: target, through: event.seq };
  proof.stamp = replyStamp(session, proof, session.eventAt(event.seq), interrupted);
  if (!proof.stamp || proof.stamp !== replyStamp(session, proof, event, interrupted)) return;
  if (interrupted) {
    // The same live dispatch can retry its own order. A partial is never
    // persisted, displayed as adoption, or used to order a summary.
    entry.retry = { ...proof, owner: binding.owner, agent: binding.agent, active: binding.active };
    entry.status = { state: "pending" };
    return;
  }
  entry.retry = undefined;
  entry.proof = proof;
  entry.binding = binding;
  entry.status = { state: "adopted", instructions, skills };
  persist(session, entry, engine);
}

// A summary can be the first operation after restore. A receipt proves only
// the last order. The caller must also check the *current* owner and grant.
export function confirmedPrefix(session, message, stable, route, engine, agent) {
  const entry = checkpoint(session, message);
  const { binding, proof } = entry;
  if (binding && (binding.owner.deref() !== engine || binding.agent.deref() !== agent ||
      !binding.active.deref()?.(engine))) return false;
  return !entry.pending && proof?.route === routeKey(route) &&
    proof.order === orderKey(stable) && current(session, entry);
}

// Dock reads never perform disk I/O, activate a child, or expose identifiers.
export function prefixStatus(session, state, paused) {
  if (paused) return { state: "paused" };
  const entry = live.get(session);
  if (entry?.status && sameCut(session, entry)) {
    if (entry.status.state === "adopted") {
      try { if (current(session, entry)) return { ...entry.status }; } catch {}
      return { state: "waiting" };
    }
    return { ...entry.status };
  }
  const after = state.statsPrefix?.afterCompact;
  if (!after) return { state: "initial" };
  if (after.state === "pending") return { state: "pending" };
  return { state: state.guardedRequest ? "guarded" : "resume" };
}
