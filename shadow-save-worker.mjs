import { bindShadowCapacity } from "./settings.js";
import { parentPort, workerData } from "node:worker_threads";
import {
  appendDecisionResult, attachShadowAccessFuse, attachShadowRawPinBus, recordHybridStats, registerSelfWorkerOwner,
  saveShadowTransaction, shadowAccessFused, shadowDirectory, shadowFileStamp, shadowMaxBytes, unregisterSelfWorkerOwner,
} from "./shadow.js";

const managed = workerData?.spineWorker === 1;
if (managed) {
  attachShadowAccessFuse(workerData.accessFuse);
  if (workerData.rawPinBus) attachShadowRawPinBus(workerData.rawPinBus);
} else if (workerData?.rawPinBus) {
  attachShadowRawPinBus(workerData.rawPinBus);
}

// SPINE_SAVE_TRANSFER=1 moves the body across as a transferred ArrayBuffer and
// the arriving view is a plain Uint8Array over memory detached on the sender.
// Wrap it as a zero-copy Buffer view so saveShadowTransaction/writeShadowFile
// keep consuming bytes unchanged. String bodies (structured-clone path and the
// standalone workerData path) and real Buffers pass through untouched.
function normalizeShadowBody(payload) {
  const body = payload?.body;
  if (typeof body === "string" || body == null || Buffer.isBuffer(body)) return payload;
  if (ArrayBuffer.isView(body)) {
    return { ...payload, body: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof ArrayBuffer) {
    return { ...payload, body: Buffer.from(body, 0, body.byteLength) };
  }
  return payload;
}

// Workers inherit an environment snapshot. Never admit against a stale root or capacity.
async function ingressTask(payload) {
  const { shadow, sessionKey: sid, cap, protection } = payload;
  if (!managed || shadow !== shadowDirectory() || cap !== shadowMaxBytes() || shadowAccessFused()) return false;
  if (payload.operation === "ingress-evidence") {
    const { findEvidence } = await import("./penro-evidence.js");
    return findEvidence(payload);
  }
  if (payload.operation === "ingress-metrics") {
    const { details } = payload;
    const recorded = appendDecisionResult(shadow, { sid, ...details, kind: "ingress-offload" });
    recordHybridStats(shadow, "ingressOffloadCount", details.ingressSavedTokens);
    return recorded;
  }
  const { archiveIngress } = await import("./penro-vault.js");
  const { target, body, extra } = payload;
  if (!target.startsWith("ingress:")) return false;
  const text = typeof body === "string" ? body : body.toString("utf8");
  // Ingress has no main-thread reclaim callback. Price only files this
  // worker can actually remove, even when trying to reach the 80% target.
  const pair = archiveIngress({ id: sid }, { target, body: text, extra }, () => ({
    ...protection, rotationIO: { ...protection?.rotationIO, keepCurrentRaw: true },
  }));
  if (!pair) return;
  const file = shadowFileStamp(pair.file, shadow), meta = shadowFileStamp(pair.meta, shadow);
  if (!file || !meta || file.size !== Buffer.byteLength(text) || !meta.size) return;
  return { ...pair, fileId: file.identity, size: file.size, mtimeNs: file.mtimeNs,
    metaId: meta.identity, metaSize: meta.size, metaMtimeNs: meta.mtimeNs };
}

let reclaimGate = null;

async function handle(id, payload) {
  // A receipt is independent of a raw Shadow transaction. Never substitute
  // a raw save, reclaim storage or expose a directory name on failure.
  if (managed && payload?.operation === "prefix-receipt") {
    try {
      const { shadow, sessionKey, receipt } = payload;
      if (shadow !== shadowDirectory() || shadowAccessFused()) throw Error("Shadow receipt unavailable");
      const { saveRecord } = await import("./penro-session-file.js");
      saveRecord(sessionKey, receipt, true);
      parentPort.postMessage({ id, ok: true });
    } catch {
      parentPort.postMessage({ id, ok: false, error: { code: "EPREFIX", message: "Prefix receipt unavailable" } });
    }
    return;
  }
  const release = bindShadowCapacity(payload?.sqliteOptions);
  if (!managed) registerSelfWorkerOwner();
  try {
    if (managed && payload.operation === "table-change") {
      const { shadow, cap, sessionKey, body, request } = normalizeShadowBody(payload);
      if (shadow !== shadowDirectory() || cap !== shadowMaxBytes() || shadowAccessFused()) {
        parentPort.postMessage({ id, ok: true });
      } else {
        const { revisionText } = await import("./penro-revisions.js");
        const result = revisionText(sessionKey, request, typeof body === "string" ? body : body.toString("utf8"));
        parentPort.postMessage({ id, ok: true, result });
      }
      return;
    }
    const normalized = normalizeShadowBody(payload);
    const result = ["ingress", "ingress-metrics", "ingress-evidence"].includes(normalized.operation)
      ? await ingressTask(normalized) : saveShadowTransaction(normalized);
    if (managed && result?.reason === "retry-main-thread-reclaim") {
      // Hold FIFO queue position until the parent completes its synchronous
      // main-thread reclaim transaction, preventing the next queued worker save
      // from grabbing the root lock first and causing ESHADOWBUSY.
      const wait = new Promise((resolve) => { reclaimGate = resolve; });
      parentPort.postMessage({ id, ok: true, result });
      await wait;
      return;
    }
    if (!managed) unregisterSelfWorkerOwner();
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    if (!managed) unregisterSelfWorkerOwner();
    const step = error?.step || error?.cause?.step;
    parentPort.postMessage({ id, ok: false, error: {
      name: error?.name || "Error",
      message: error?.message || String(error),
      code: error?.code,
      step: typeof step === "string" && step.length <= 64 ? step : undefined,
    } });
  } finally { release(); }
}

let queue = Promise.resolve();
if (workerData && !managed) {
  parentPort.once("close", () => unregisterSelfWorkerOwner());
  handle(0, workerData);
}
parentPort.on("message", (msg) => {
  if (msg?.type === "reclaim-done") {
    const release = reclaimGate;
    reclaimGate = null;
    if (release) release();
    return;
  }
  const { id, payload } = msg;
  queue = queue.then(() => handle(id, payload));
});
