import { validArchiveId } from "./penro-ids.js";
import { ingressProof, loadBoundIngress } from "./penro-vault.js";
import { numericTable, terminalStatus } from "./penro-tables.js";

function checkpointKey(event) {
  if (event?.type !== "user/message" || event.surfaceOp?.op !== "replace") return;
  const source = event.data.source;
  if (source?.kind === "spine-fold" && !source.isDeleted && source.foldId === source.compactionId)
    return "fold:" + source.foldId;
  if (source?.kind === "spine-checkpoint" && source.backupName) return "cut:" + source.compactionId;
}

// Follow only host-recorded replacements. A directory line, assistant text,
// or quoted shadow pointer cannot authorize another archive read.
export function evidenceBindings(session, target) {
  if (session.inheritedEventCount || session.header?.isSeeded || session.header?.origin === "subagent" ||
      session.surface.nodes.length > 4096) return;
  const proofs = [], pending = [], seen = new Set(), sources = new Set();
  const visible = new Set(session.surface.nodes);
  const spans = new Map();
  let remaining = 256;
  function include(event) {
    const { toolCallId, content, isError } = event.data.message;
    const preview = validArchiveId("ingress", toolCallId) && content.some(block => block.type === "text" &&
      block.text.includes(`[shadow:ingress:${toolCallId}]\n[Live Compact ingress preview:`));
    if (!preview) return true;
    if (isError || proofs.length >= 4 || sources.has(toolCallId)) return false;
    sources.add(toolCallId);
    proofs.push(ingressProof(session, event));
    return true;
  }
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.seq !== seq) return;
    if (checkpointKey(event) === target) pending.push(event);
  }
  if (pending.length !== 1) return;
  while (pending.length) {
    const card = pending.pop();
    const price = session.eventAt(card.seq - 1);
    const refs = card.sourceEventSeqs, seqs = price?.data?.shadowedSeqs;
    const range = price?.data?.shadowedRange;
    if (price?.seq !== card.seq - 1 || !Array.isArray(seqs) || !seqs.length || seqs.length > remaining ||
        !Array.isArray(refs) || range?.start !== card.surfaceOp.startSeq || range?.end !== card.surfaceOp.endSeq ||
        seqs[0] !== range.start || seqs.at(-1) !== range.end) return;
    // DSH 0.2 local cuts use a start/summary pair. Neither a summary alone
    // nor a different compaction with a matching span proves this edge.
    let header = 1;
    if (price.type === "compaction/summary" && card.data.source.kind === "spine-checkpoint") {
      const start = session.eventAt(price.seq - 1);
      if (start?.type !== "compaction/start" || start.seq !== price.seq - 1 || refs[0] !== start.seq ||
          !price.data.compactionId || start.data.compactionId !== price.data.compactionId ||
          price.data.compactionId !== card.data.source.compactionId) return;
      header = 2;
    } else if (price.type !== "compaction/prune") return;
    if (refs.length !== seqs.length + header || refs[header - 1] !== price.seq) return;
    remaining -= seqs.length;
    spans.set(card.seq, seqs);
    for (const [i, seq] of seqs.entries()) {
      if (!Number.isSafeInteger(seq) || seq < 0 || seq >= card.seq - header || refs[i + header] !== seq ||
          seen.has(seq) || visible.has(seq)) return;
      // A later replacement can appear before an older card on the
      // surface. The host records that order in both arrays.
      seen.add(seq);
      const event = session.eventAt(seq);
      if (event?.seq !== seq) return;
      if (event.type === "user/message") {
        if (!checkpointKey(event)) return;
        pending.push(event);
      }
      if (event.type === "tool/result" && !include(event)) return;
    }
  }
  // Expand nested cards in surface order, not in the order their folds
  // committed. The underlying appends must form one continuous source span.
  const stack = [spans.keys().next().value];
  let last, gaps = 4096;
  while (stack.length) {
    const seq = stack.pop(), children = spans.get(seq);
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      continue;
    }
    if (last !== undefined) {
      if (seq <= last || seq - last - 1 > gaps) return;
      for (let i = last + 1; i < seq; i++) {
        const between = session.eventAt(i);
        if (between?.seq !== i || between.surfaceOp === "append") return;
        gaps--;
      }
    }
    last = seq;
  }
  if (proofs.length) return proofs;
}

// Worker only. Every candidate must be readable; a missing archive cannot
// turn an ambiguous name into a unique match. Never return a whole archive.
export function findEvidence({ sessionKey, proofs, query }) {
  let remaining = 256 * 1024, found;
  for (const proof of proofs) {
    const { text: raw, bytes } = loadBoundIngress(sessionKey, proof, remaining);
    remaining -= bytes;
    if (query === undefined) {
      if (proofs.length !== 1) return;
      const status = terminalStatus(raw);
      if (status && status.code !== 0) return;
      const table = numericTable(status?.body ?? raw);
      if (table?.complete) return { target: proof.target, seq: proof.seq, historical: true, rows: table.text };
      return;
    }
    const at = raw.indexOf(query);
    if (at < 0) continue;
    if (found || raw.indexOf(query, at + 1) >= 0) return;
    // Prefer a whole nearby JSON object when possible, with no interpretation
    // of its field names. Otherwise return a bounded literal source slice.
    let record;
    const left = raw.lastIndexOf("{", at), right = raw.indexOf("}", at);
    if (left >= 0 && right >= at + query.length && right - left < 384) {
      const text = raw.slice(left, right + 1);
      if (!text.includes("\n")) {
        try { JSON.parse(text); record = { start: left, text }; } catch {}
      }
    }
    const lineStart = raw.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = raw.indexOf("\n", at);
    let start = record?.start ?? Math.max(lineStart, at - 96);
    let end = record ? start + record.text.length : Math.min(lineEnd < 0 ? raw.length : lineEnd, at + query.length + 160);
    if (start && /[\uDC00-\uDFFF]/.test(raw[start])) start--;
    if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1])) end++;
    let line = 1;
    for (let i = 0; i < lineStart; i++) if (raw[i] === "\n") line++;
    found = { target: proof.target, seq: proof.seq, line, historical: true,
      column: start - lineStart, matchColumn: at - lineStart, text: raw.slice(start, end) };
  }
  return found;
}

export async function linkedEvidence(engine, agent, args, page, estimate, signal) {
  const { target } = args;
  if (signal?.aborted || (args.offset ?? 1) !== 1 || (args.column ?? 0) !== 0 || !/^(cut|fold):[^:#]+$/.test(target)) return;
  const session = agent.session, revision = session.seq;
  const { query } = args;
  if (query !== undefined && (!query?.trim() || !query.isWellFormed() || query.includes("\n"))) return;
  const evidence = await engine.lookupEvidence(agent, query, target, signal);
  if (!evidence || session !== agent.session || session.seq !== revision) return;
  if (evidence.text && (page.lines.some(row => row.text.includes(evidence.text)) || page.hit?.text.includes(evidence.text))) return;
  if (estimate(JSON.stringify({ ...page, evidence })) <= 3900) return evidence;
}
