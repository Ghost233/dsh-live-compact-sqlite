// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  sessionDir,
  shadowDirectory,
  shadowMaxBytes,
  saveShadowTransaction,
  directoryIdentity,
  tightenShadow,
  shadowFileIdentity,
  withShadowRoot,
  ensureShadowDir,
  shadowBatchWriteCount,
  writeShadowFile,
  shadowFileStamp,
} from "./shadow.js";
import { replacementKind } from "./penro-history.js";
import { readRawToolResult } from "./raw.js";
import { archiveTarget, validArchiveId, validId } from "./penro-ids.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
export { validId };
const denied = () => {
  throw Error("Unknown or unavailable session archive");
};

function location(session, target) {
  const sid = session.id;
  if (!validId(sid)) denied();
  const root = shadowDirectory();
  const dir = sessionDir(root, sid);
  const [kind, id] = target.split(":");
  if (!validArchiveId(kind, id)) denied();
  const name =
    kind === "ingress"
      ? "ingress-" + digest(JSON.stringify([sid, id]))
      : kind === "fold" && /^[a-f0-9-]{36}$/.test(id)
        ? "fold-" + id
        : denied();
  return {
    root,
    dir,
    sid,
    file: join(dir, name + (kind === "fold" ? ".txt" : ".raw")),
    meta: join(dir, name + ".json"),
  };
}

function summaryBlocksText(blocks) {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => (typeof block === "string" ? block : typeof block?.text === "string" ? block.text : ""))
    .join("\n");
}

// A generated footer follows the model output, which can quote older markers.
// Legacy summaries may have a single bare pointer without a footer.
function officialIndexTarget(data) {
  if (Object.hasOwn(data, "officialBackup")) {
    const target = data.officialBackup;
    return typeof target === "string" && /^official:\d+-[a-f0-9]{8}$/.test(target) ? target : undefined;
  }
  const blocks = data.summary;
  let footer, bare, ambiguous = false;
  const pattern = /\[shadow:(official:\d+-[a-f0-9]{8})\](\r?\n\[Live Compact official backup:)?/g;
  for (const [, id, attached] of summaryBlocksText(blocks).matchAll(pattern)) {
    if (attached) footer = id;
    if (bare && bare !== id) ambiguous = true;
    bare = id;
  }
  return footer ?? (ambiguous ? undefined : bare);
}

// Build the first level from the current surface. Never discover archive IDs
// by scanning Shadow or by following strings in user/tool content.
function visibleIndex(session) {
  const rows = [];
  const seenOfficial = new Set();
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.type !== "user/message") continue;
    const { source, content } = event.data;
    let target;
    if (source?.kind === "spine-fold" && /^[a-f0-9-]{36}$/.test(source.foldId))
      target = `fold:${source.foldId}:catalog`;
    else if (source?.kind === "spine-checkpoint" && validId(source.compactionId) &&
        /^cut-[0-9]+-[a-f0-9]{8}[.]txt$/.test(source.backupName))
      target = "cut:" + source.compactionId;
    else {
      const ref = seq > 0 && source?.kind === "compact-checkpoint" ? session.eventAt(seq - 1) : undefined;
      if (event.seq !== seq || ref?.seq !== seq - 1 || replacementKind(event, ref) !== "native") continue;
      const backup = officialIndexTarget(ref.data);
      if (backup && !seenOfficial.has(backup)) {
        seenOfficial.add(backup);
        rows.push(`x${String(seq).padStart(6, "0")} Official compaction backup → ${backup}`);
      }
      continue;
    }
    const title = (content?.[1]?.text ?? "").slice(0, 96).replace(/[<>→]/g, " ").replace(/\s+/g, " ").trim();
    rows.push(`x${String(seq).padStart(6, "0")} ${title.toWellFormed()} → ${target}`);
  }
  return rows.join("\n") || "No visible Live Compact checkpoints.";
}

function readPrivate(root, dir, path, cap = Infinity, access) {
  for (const folder of [root, dir]) {
    if (!fs.lstatSync(folder).isDirectory()) denied();
    tightenShadow(folder, "dir", access);
  }
  const parent = directoryIdentity(dir);
  const entry = fs.lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > Math.min(cap, shadowMaxBytes())) denied();
  tightenShadow(path, "file", access);
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
  );
  try {
    const identity = shadowFileIdentity(path, fd);
    if (!identity || !parent || directoryIdentity(dir) !== parent) denied();
    const text = fs.readFileSync(fd, "utf8");
    if (directoryIdentity(dir) !== parent || shadowFileIdentity(path, fd) !== identity) denied();
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

// The metadata is the commit record. Both immutable files share the root
// rotation lock and the same ACL and byte ledger as conventional backups.
export function archive(engine, agent, target, text, extra = {}) {
  return archiveBatch(engine, agent, [{ target, text, extra }])[0];
}

export function archiveBatch(engine, agent, items, verify) {
  return commitArchiveBatch(agent.session, items, () => engine.shadowProtection(engine.stateFor(agent), agent.session), verify);
}

// A repeated tool ID cannot replace the archive referenced by its first result.
export function archiveIngress(session, { target, body, extra }, getProtection) {
  try {
    return commitArchiveBatch(session, [{ target, text: body, extra }], getProtection)[0];
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

function commitArchiveBatch(session, items, getProtection, verify) {
  const cap = shadowMaxBytes();
  const writes = new Map();
  let remaining = 0;
  const destinations = items.map(({ target, text, extra }) => {
    const { root, dir, sid, file, meta } = location(session, target);
    if (typeof text !== "string" || !text.isWellFormed() || writes.has(file) || writes.has(meta)) denied();
    const bytes = Buffer.byteLength(text);
    const record = JSON.stringify({ ...extra, sid, target, sha256: digest(text), bytes });
    const metaBytes = Buffer.byteLength(record);
    remaining += bytes + metaBytes;
    if (remaining > cap) denied();
    writes.set(file, { body: text, bytes });
    writes.set(meta, { body: record, bytes: metaBytes });
    return { root, dir, sid, file, meta };
  });
  if (!destinations.length) return [];
  const { root, dir, sid } = destinations[0];
  const protection = getProtection();
  ensureShadowDir(root);
  ensureShadowDir(dir);
  return withShadowRoot(root, () => {
    // Check every immutable name (including dangling symlinks) before rotation.
    for (const path of writes.keys()) {
      if (fs.lstatSync(path, { throwIfNoEntry: false }))
        throw Object.assign(Error("Unknown or unavailable session archive"), { code: "EEXIST" });
    }
    const created = [];
    // The first admission includes all remaining bytes. Only a normal
    // rotation lock excludes other writers until this synchronous batch
    // ends. Recovered and linkless guards still need per-file admission.
    const start = directoryIdentity(dir) ? shadowBatchWriteCount() : null;
    try {
      for (const [file, { body, bytes }] of writes) {
        remaining -= bytes;
        const options = {
          ...protection, shadow: root, sessionKey: sid, file, body, reserveBytes: remaining, required: true, cap,
        };
        if (start !== null && created.length && shadowBatchWriteCount() === start + created.length) {
          // Keep exclusive publication, ACLs, the root/parent identity
          // checks and dedicated-root byte accounting on every write.
          writeShadowFile(file, body, options.access, { root, exclusive: true, canRollbackPostPublish: () => true });
        } else if (!saveShadowTransaction(options).ok) denied();
        const stamp = shadowFileStamp(file);
        if (!stamp) denied();
        created.push({ file, ...stamp });
        if (stamp.size !== bytes) denied();
      }
      verify?.();
      for (const { file, identity, size, mtimeNs } of created) {
        const current = shadowFileStamp(file);
        if (current?.identity !== identity || current.size !== size || current.mtimeNs !== mtimeNs) denied();
      }
      return destinations.map(({ file, meta }) => ({ file, meta }));
    } catch (error) {
      for (const { file, identity } of created.reverse()) {
        try {
          if (shadowFileIdentity(file) === identity) fs.unlinkSync(file);
        } catch { /* Continue cleaning up the other owned files. */ }
      }
      throw error;
    }
  });
}

// Expose only the proven event to the normal pager, never the source session
// or any part of its log after the fork. This marker is not a tool argument.
const inheritedEvent = Symbol("inherited event");

export function loadArchive(session, target, cap) {
  return loadArchivePair(session, target, cap);
}

function loadArchivePair(session, target, cap, access) {
  const { root, dir, sid, file, meta } = location(session, target);
  const record = JSON.parse(readPrivate(root, dir, meta, cap, access));
  if (record.sid !== sid || record.target !== target) denied();
  const event = session[inheritedEvent];
  if (event && target.startsWith("ingress:")) {
    const message = event.data.message;
    const preview = message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    // Older, unbound ingress files cannot prove which repeated call they belong to.
    if (!Number.isSafeInteger(record.resultFrom) || record.resultFrom < 0 || record.resultFrom > event.seq ||
        record.previewSha256 !== digest(preview)) denied();
  }
  const text = readPrivate(root, dir, file, cap, access);
  if (record.bytes !== Buffer.byteLength(text) || record.sha256 !== digest(text)) denied();
  return { record, text };
}

// Pass only the binding to the worker, never a Session or a candidate body.
// A later result quoting an earlier preview cannot reuse its proof.
export function ingressProof(session, event) {
  const message = event.data.message;
  const id = message.toolCallId;
  let from = Math.max(0, event.seq - 64);
  for (let i = event.seq - 1; i >= from; i--) {
    const previous = session.eventAt(i);
    if (previous?.seq !== i) denied();
    if (previous.type === "tool/result" && previous.data.message.toolCallId === id) {
      from = i + 1;
      break;
    }
  }
  const preview = message.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  return { target: "ingress:" + id, seq: event.seq, from, previewSha256: digest(preview) };
}

// Both worker lookups have a 1.5 s deadline. A cold read verifies two
// directories and two files per pair (up to four pairs for evidence).
// Prefer the native DACL verifier here without changing ordinary reads.
export function loadWorkerIngress(sid, target, cap) {
  return loadArchivePair({ id: sid }, target, cap, { preferIcacls: true });
}

export function loadBoundIngress(sid, proof, budget) {
  const { text, record } = loadWorkerIngress(sid, proof.target, budget);
  if (!Number.isSafeInteger(record.resultFrom) || record.resultFrom < proof.from ||
      record.resultFrom > proof.seq || record.previewSha256 !== proof.previewSha256) denied();
  return { text, bytes: record.bytes };
}

function lookup(session, target, resultSeq) {
  const match = /^(?:(ingress|cut|fold|official):)?([^:]+)(:catalog)?$/.exec(target);
  if (!match || !validId(session.id)) denied();
  const [, kind, id, catalog] = match;
  if (!validArchiveId(kind ?? "ingress", id)) denied();
  if (catalog && kind !== "fold") denied();
  if (kind === "fold" && id === "index" && !catalog) return { text: visibleIndex(session) };
  if (kind === "ingress" || kind === "fold") {
    const data = loadArchive(session, kind + ":" + id);
    return catalog ? { text: data.record.catalog } : { text: data.text, source: target };
  }
  const root = shadowDirectory(),
    dir = sessionDir(root, session.id);
  const events = session.snapshotEvents();
  if (kind === "official") {
    if (!/^\d+-[a-f0-9]{8}$/.test(id)) denied();
    const marker = `[shadow:official:${id}]`;
    const authorized = events.some(
      (e) => e.type === "compaction/summary" && e.data && (Object.hasOwn(e.data, "officialBackup")
        ? e.data.officialBackup === target : summaryBlocksText(e.data.summary).includes(marker)),
    );
    if (!authorized) denied();
    const body = readPrivate(root, dir, join(dir, `official-${id}.txt`));
    const header = "# spine-session " + session.id + "\n";
    if (!body.startsWith(header)) denied();
    return { text: body.slice(header.length), source: target };
  }
  if (kind === "cut") {
    const source = events.find(
      (e) =>
        e.type === "user/message" &&
        e.data.source?.kind === "spine-checkpoint" &&
        e.data.source.compactionId === id,
    )?.data.source;
    if (!/^cut-\d+-[a-f0-9]{8}\.txt$/.test(source?.backupName)) denied();
    const body = readPrivate(root, dir, join(dir, source.backupName));
    const header = "# spine-session " + session.id + "\n";
    if (!body.startsWith(header)) denied();
    return { text: body.slice(header.length), source: target };
  }
  const matches = events.filter((e) => e.type === "tool/result" && e.data.message.toolCallId === id);
  if (matches.length > 1 && resultSeq === undefined) {
    const targets = matches.slice(-8).map((e) => `${id}#S${e.seq}`);
    throw Error(`Ambiguous tool call ID; select a result by sequence: ${targets.join(", ")}`);
  }
  const event = resultSeq === undefined ? matches[0] : matches.find((e) => e.seq === resultSeq);
  if (!event) denied();
  const original = event.data.message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  const ingress = "ingress:" + id;
  if (fs.existsSync(location(session, ingress).meta)) {
    const { record, text } = loadArchive(session, ingress);
    // Old records had no preview binding. Never guess between repeated IDs.
    if (record.previewSha256 === undefined) {
      if (matches.length === 1) return { text, source: ingress };
    } else if (
      matches.find((e) => e.seq >= record.resultFrom) === event &&
      record.previewSha256 === digest(original)
    ) return { text, source: ingress };
  }
  // A raw file is immutable per ID. A second result may only have its own
  // visible session text; never substitute another step's raw or a pruned event.
  if (matches.length > 1 && session.surface.nodes.includes(event.seq)) return { text: original };
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory()) denied();
  const expectedDirIdentity = directoryIdentity(dir);
  if (!expectedDirIdentity) denied();
  // On a cold Windows reader our first directory ACL setup changes ctime.
  // Do that before the guarded read takes its snapshot, keeping the original
  // directory identity and all normal file and change checks.
  if (process.platform === "win32") tightenShadow(dir, "dir");
  const raw = readRawToolResult({
    dir,
    toolCallId: id,
    expectedDirIdentity,
    includeText: true,
    eventText: original,
  });
  if (!raw.ok || raw.text !== original) denied();
  if (session[inheritedEvent] && original.includes(`[shadow:${ingress}]\n[Live Compact ingress preview:`)) denied();
  return { text: raw.text, source: "raw:" + event.seq };
}

// query is a line filter. Do not seek the normal page to the match: existing
// readers concatenate lines using nextOffset/nextColumn. Add a separate,
// bounded source slice on the first page of a clipped matching line.
function matchWindow(line, number, query) {
  const matchColumn = line.indexOf(query);
  let column = Math.max(0, matchColumn - 128);
  let end = Math.min(line.length, matchColumn + query.length + 192);
  // All archive columns are zero-based UTF-16 offsets.
  if (column && /[\uDC00-\uDFFF]/.test(line[column])) column--;
  if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) end++;
  return { line: number, column, matchColumn, text: line.slice(column, end),
    more: line.indexOf(query, matchColumn + 1) >= 0 };
}

export function readArchive(session, args, estimate, origin, onContent) {
  if (origin) {
    if (origin.target !== args.target) denied();
    const { id, event } = origin;
    session = { id, [inheritedEvent]: event, snapshotEvents: () => [event] };
  }
  const { target, query, limit = 160, column = 0 } = args;
  if (
    typeof target !== "string" ||
    target.length > 300 ||
    (query !== undefined && (typeof query !== "string" || query.length > 512))
  )
    denied();
  const { key, resultSeq, first, last } = archiveTarget(target) ?? {};
  const offset = args.offset ?? Number(first ?? 1);
  if (!key || ![offset, limit, column].every(Number.isSafeInteger) || offset < 1 || limit < 1 || column < 0)
    denied();
  const { text, source } = lookup(session, key, resultSeq);
  const lines = text.split("\n");
  const end = Math.min(lines.length, Number(last ?? first ?? lines.length));
  if (offset > end || (first && offset < Number(first))) denied();
  const result = { target, totalLines: lines.length, offset, nextOffset: null, lines: [] };
  const fits = () => estimate(JSON.stringify(result)) <= 3900;
  for (let i = offset - 1; i < end; i++) {
    if (query && !lines[i].includes(query)) continue;
    if (result.lines.length >= Math.min(500, limit)) {
      result.nextOffset = i + 1;
      break;
    }
    const start = i === offset - 1 ? column : 0;
    if (start && /[\uDC00-\uDFFF]/.test(lines[i][start]) && /[\uD800-\uDBFF]/.test(lines[i][start - 1])) denied();
    const row = { line: i + 1, text: lines[i].slice(start, start + 16000) };
    result.lines.push(row);
    if (start + row.text.length < lines[i].length || !fits()) {
      result.nextOffset = i + 1;
      if (result.lines.length > 1) {
        result.lines.pop();
        break;
      }
      const trimPage = () => {
        while (row.text) {
          if (!row.text.isWellFormed()) row.text = row.text.slice(0, -1);
          result.nextColumn = start + row.text.length;
          if (fits()) break;
          row.text = row.text.slice(0, Math.floor(row.text.length / 2));
        }
      };
      trimPage();
      if (!row.text) denied();
      if (query && !start && !row.text.includes(query)) {
        // The hint may spend only the budget left by the sequential page.
        const hit = result.hit = matchWindow(lines[i], row.line, query);
        if (!fits()) {
          hit.column = hit.matchColumn;
          hit.text = query;
          if (!fits() || !query.isWellFormed()) delete result.hit;
        }
      }
      break;
    }
  }
  // Report the verified source, not the spelling of its alias. Empty searches
  // and navigation pages are not evidence of discarded work being needed.
  if (source && result.lines.some(row => row.text.length)) onContent?.(source);
  return result;
}
