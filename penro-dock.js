// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.

import { shadowCapacity } from "./settings.js";
const PRESET_ACTIONS = new Set(["latest", "paper-v1", "experimental", "inherit"]);
const BODY_LIMIT = 8192;

function sendJson(res, code, payload, allow) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (allow) res.setHeader("Allow", allow);
  res.end(JSON.stringify(payload));
}

function authorize(res, peer) {
  if (!peer?.principal) {
    sendJson(res, 401, { error: "Authentication required" });
    return false;
  }
  if (peer.principal.kind !== "owner") {
    sendJson(res, 403, { error: "Forbidden" });
    return false;
  }
  return true;
}

function sessionId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id && id.length <= 200 && id !== "." && id !== ".." && !/[\\/\x00-\x1f\x7f:]/.test(id) ? id : null;
}

/** Install only on an available web host; telemetry and mutations remain host-owned. */
export function registerLiveCompactDock(host, controls) {
  let webServer;
  try { webServer = host?.webServer; } catch { return () => {}; }
  if (typeof webServer?.register !== "function" || typeof controls?.getStatus !== "function" ||
      typeof controls?.action !== "function") return () => {};

  const disposers = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const stop of disposers.reverse()) stop();
  };
  const register = (path, handler) => {
    const stop = webServer.register({ kind: "exact", path, auth: "required", handler });
    if (typeof stop === "function") disposers.push(stop);
  };
  try {
    register("/api/live-compact/capacity", (req, res, peer) => {
      if (!authorize(res, peer)) return;
      if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" }, "GET");
      sendJson(res, 200, shadowCapacity());
    });
    register("/api/live-compact/status", async (req, res, peer) => {
      if (!authorize(res, peer)) return;
      if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" }, "GET");
      let id, details;
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        id = url.searchParams.getAll("sessionId").length === 1 && sessionId(url.searchParams.get("sessionId"));
        details = url.searchParams.getAll("details");
      } catch { /* Malformed request URLs are rejected below. */ }
      if (!id) return sendJson(res, 400, { error: "Invalid or missing sessionId" });
      if (details.length > 1 || (details.length && !["1", "history"].includes(details[0])))
        return sendJson(res, 400, { error: "Invalid details selector" });
      try {
        const status = await controls.getStatus(id, details[0]);
        sendJson(res, status ? 200 : 404, status ?? { error: "Session not found" });
      } catch {
        sendJson(res, 500, { error: "Failed to read Live Compact status" });
      }
    });

    register("/api/live-compact/action", async (req, res, peer) => {
      if (!authorize(res, peer)) return;
      if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" }, "POST");
      const contentType = req.headers?.["content-type"];
      if (typeof contentType !== "string" || contentType.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        return sendJson(res, 415, { error: "Content-Type must be application/json" });
      }
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > BODY_LIMIT) return sendJson(res, 413, { error: "Payload too large" });
          chunks.push(bytes);
        }
      } catch { return sendJson(res, 400, { error: "Failed to read request body" }); }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return sendJson(res, 400, { error: "Invalid JSON body" }); }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendJson(res, 400, { error: "Invalid action body" });
      }
      const id = sessionId(body.sessionId);
      if (!id) return sendJson(res, 400, { error: "Invalid or missing sessionId" });
      if (!["preset", "freeze", "unfreeze", "disable", "enable"].includes(body.action) ||
          (body.action === "preset" && !PRESET_ACTIONS.has(body.preset))) {
        return sendJson(res, 400, { error: "Unsupported action or preset" });
      }
      try {
        const status = await controls.action({ sessionId: id, action: body.action,
          ...(body.action === "preset" ? { preset: body.preset } : {}) });
        sendJson(res, status ? 200 : 404, status ?? { error: "Session not found" });
      } catch {
        sendJson(res, 500, { error: "Failed to update Live Compact session" });
      }
    });
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
