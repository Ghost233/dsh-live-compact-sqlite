// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
// Included by the client bundle builder; no additional loader or runtime dependency.
function registerLiveCompactPill(ctx, require) {
  let slots;
  try { slots = ctx && ctx.slots; } catch { return; }
  if (typeof slots?.inject !== "function" || typeof slots?.register !== "function") return;
  const React = require("react");
  const h = React.createElement;
  const { useState, useEffect, useCallback, useRef } = React;
  let createPortal;
  try { createPortal = require("react-dom").createPortal; } catch { /* Inline fixed-position fallback. */ }
  const PRESETS = ["latest", "paper-v1", "experimental"];
  const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const tokens = (value) => !finite(value) ? "—" : value < 1000 ? String(Math.round(value)) :
    Number((value / (value < 1e6 ? 1000 : 1e6)).toFixed(1)) + (value < 1e6 ? "K" : "M");
  const count = (value) => finite(value) ? String(Math.round(value)) : "—";
  const ratio = (value) => finite(value) && value <= 1 ? Math.round(value * 100) + "%" : "—";
  const policy = (value) => finite(value) ? String(Number(value.toFixed(3))) : "—";
  const sameStatus = (status, id) => status && typeof status === "object" && status.sessionId === id;
  const buttonStyle = {
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.3))",
    borderRadius: "6px", padding: "4px 8px", background: "transparent", color: "inherit",
    font: "inherit", cursor: "pointer",
  };

  function LiveCompactPill(props) {
    const id = typeof props?.sessionId === "string" ? props.sessionId : "";
    const running = typeof props?.useSession === "function" ? Boolean(props.useSession((s) => s?.running)) : false;
    const usage = typeof props?.useProjection === "function" ? props.useProjection("tokenUsage") : undefined;
    const pressure = typeof props?.useProjection === "function" ? props.useProjection("contextPressure") : undefined;
    const usageKey = [usage?.uncachedInputTokens ?? usage?.inputTokens, usage?.outputTokens,
      usage?.cacheReadTokens, usage?.cacheWriteTokens, pressure?.projectedTokens].join(":");
    const [data, setData] = useState(null);
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [position, setPosition] = useState(null);
    const trigger = useRef(null), panel = useRef(null);
    const currentId = useRef(id), generation = useRef(0), poll = useRef(null), action = useRef(null);
    currentId.current = id;

    const cancelPoll = useCallback(() => {
      generation.current += 1;
      poll.current?.controller?.abort();
      poll.current = null;
    }, []);

    useEffect(() => {
      setData(null);
      setOpen(false);
      setBusy(false);
      setError("");
      setPosition(null);
      return () => {
        cancelPoll();
        action.current?.controller?.abort();
        action.current = null;
      };
    }, [id, cancelPoll]);

    const load = useCallback(async () => {
      if (!id || poll.current || action.current || (typeof document !== "undefined" && document.hidden)) return;
      const request = { id, generation: ++generation.current,
        controller: typeof AbortController === "function" ? new AbortController() : null };
      poll.current = request;
      try {
        const response = await fetch("/api/live-compact/status?sessionId=" + encodeURIComponent(id), {
          credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" },
          ...(request.controller ? { signal: request.controller.signal } : {}),
        });
        if (!response.ok) {
          if ([401, 403, 404].includes(response.status) && poll.current === request && currentId.current === id) setData(null);
          return;
        }
        const status = await response.json();
        if (poll.current === request && generation.current === request.generation && currentId.current === id && sameStatus(status, id)) {
          setData(status);
        }
      } catch { /* Polls recover on the next projection, timer, or visibility update. */ }
      finally { if (poll.current === request) poll.current = null; }
    }, [id]);

    useEffect(() => { load(); }, [load, running, usageKey]);
    useEffect(() => {
      if (!id) return;
      const timer = setInterval(load, running ? 2000 : 8000);
      const visible = () => { if (!document.hidden) load(); };
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
      return () => {
        clearInterval(timer);
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
      };
    }, [id, running, load]);

    const updatePosition = useCallback(() => {
      if (!trigger.current || typeof window === "undefined") return;
      const rect = trigger.current.getBoundingClientRect();
      const margin = Math.min(12, window.innerWidth / 2);
      const width = Math.max(0, Math.min(360, window.innerWidth - margin * 2));
      const left = Math.max(margin, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - margin));
      const above = Math.max(0, rect.top - margin - 8);
      const below = Math.max(0, window.innerHeight - rect.bottom - margin - 8);
      setPosition({ left, width, maxHeight: Math.max(above, below),
        ...(above >= below ? { bottom: Math.max(margin, window.innerHeight - rect.top + 8) } :
          { top: Math.min(window.innerHeight - margin, rect.bottom + 8) }) });
    }, []);

    useEffect(() => {
      if (!open || typeof document === "undefined" || typeof window === "undefined") return;
      updatePosition();
      const outside = (event) => {
        if (!trigger.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
      };
      const escape = (event) => {
        if (event.key === "Escape") { setOpen(false); trigger.current?.focus(); }
      };
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", escape);
      window.addEventListener("resize", updatePosition);
      window.addEventListener("scroll", updatePosition, true);
      return () => {
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("keydown", escape);
        window.removeEventListener("resize", updatePosition);
        window.removeEventListener("scroll", updatePosition, true);
      };
    }, [open, updatePosition]);

    const sendAction = useCallback(async (payload) => {
      if (!id || action.current) return;
      cancelPoll();
      const request = { id, controller: typeof AbortController === "function" ? new AbortController() : null };
      action.current = request;
      setBusy(true);
      setError("");
      try {
        const response = await fetch("/api/live-compact/action", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ sessionId: id, ...payload }),
          ...(request.controller ? { signal: request.controller.signal } : {}),
        });
        const status = await response.json();
        if (action.current !== request || currentId.current !== id) return;
        if (response.ok && sameStatus(status, id)) setData(status);
        else setError(typeof status?.error === "string" ? status.error : "Unable to update Live Compact");
      } catch {
        if (action.current === request && currentId.current === id && !request.controller?.signal.aborted) {
          setError("Unable to update Live Compact. Try again.");
        }
      } finally {
        if (action.current === request) { action.current = null; setBusy(false); }
      }
    }, [id, cancelPoll]);

    if (!id || !sameStatus(data, id)) return null;
    const preset = PRESETS.includes(data.preset) ? data.preset : "latest";
    const pillText = tokens(data.activeTokens) + " / " + tokens(data.peakTokens) + " · −" + tokens(data.savedTokens) +
      " · KV " + ratio(data.cacheHitRate) + (data.frozen ? " · frozen" : "");
    const metrics = [
      ["Active / peak tokens", tokens(data.activeTokens) + " / " + tokens(data.peakTokens)],
      ["Saved tokens", tokens(data.savedTokens)],
      ["KV cache hit", ratio(data.cacheHitRate)],
      ["L1 offloads", count(data.offloads)], ["L2 cuts", count(data.cuts)], ["L3 folds", count(data.folds)],
      ["Native compactions", count(data.nativeCompactions)],
      ["τ / offload_q", policy(data.tau) + " / " + policy(data.offload_q)],
      ["Context window", tokens(data.window)],
    ];
    const panelId = "dsh-live-compact-popover-" + encodeURIComponent(id);
    const panelNode = open && position ? h("div", {
      ref: panel, id: panelId, role: "dialog", "aria-label": "Live Compact controls",
      "data-live-compact-popover": "true",
      style: { position: "fixed", zIndex: 1100, ...position, overflowY: "auto", boxSizing: "border-box",
        padding: "14px 16px", borderRadius: "var(--dsw-radius-lg, 12px)",
        background: "var(--dsw-specific-menu, #1e1e22)",
        color: "var(--dsw-alias-label-secondary, #d4d4d8)",
        border: buttonStyle.border, boxShadow: "var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,0.38))",
        fontFamily: "inherit", fontSize: "12px", lineHeight: "18px", fontVariantNumeric: "tabular-nums" },
    },
    h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "10px" } },
      h("strong", null, "Live Compact"),
      h("button", { type: "button", "aria-label": "Close Live Compact controls", style: buttonStyle, onClick: () => setOpen(false) }, "×")),
    h("dl", { style: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: "4px 12px", margin: "0 0 12px" } },
      ...metrics.flatMap(([label, value]) => [h("dt", { key: label + "-label", style: { minWidth: 0 } }, label),
        h("dd", { key: label + "-value", style: { margin: 0, textAlign: "right" } }, value)])),
    error ? h("div", { role: "alert", style: { color: "var(--dsw-alias-state-danger-primary, #f87171)", marginBottom: "8px" } }, error) : null,
    h("div", { role: "group", "aria-label": "Live Compact preset", style: { display: "flex", flexWrap: "wrap", gap: "5px" } },
      ...PRESETS.map((value) => h("button", { key: value, type: "button", disabled: busy,
        "aria-pressed": preset === value, onClick: () => sendAction({ action: "preset", preset: value }),
        style: { ...buttonStyle, cursor: busy ? "wait" : "pointer",
          background: preset === value ? "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.18))" : "transparent" } }, value))),
    h("button", { type: "button", disabled: busy, onClick: () => sendAction({ action: data.frozen ? "unfreeze" : "freeze" }),
      style: { ...buttonStyle, marginTop: "8px", cursor: busy ? "wait" : "pointer" } }, data.frozen ? "Unfreeze" : "Freeze")) : null;

    return h("span", { "data-composer-stat": "dsh-live-compact", "data-live-compact-status": "true",
      style: { display: "inline-flex", minWidth: 0, maxWidth: "100%", fontSize: "12px", lineHeight: "20px" } },
    h("button", { ref: trigger, type: "button", "aria-haspopup": "dialog", "aria-controls": panelId,
      "aria-expanded": open, "aria-label": "Live Compact: " + pillText,
      title: "Live Compact (" + preset + ") — details and controls", onClick: () => setOpen((value) => !value),
      style: { ...buttonStyle, minWidth: 0, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis",
        whiteSpace: "nowrap", border: "none", padding: "1px 8px", fontVariantNumeric: "tabular-nums",
        color: data.frozen ? "var(--dsw-alias-state-warning-primary, #d97706)" : "var(--dsw-alias-label-tertiary, inherit)" } },
      "◌ ", pillText),
    panelNode && typeof createPortal === "function" && typeof document !== "undefined" ? createPortal(panelNode, document.body) : panelNode);
  }

  const Component = typeof React.memo === "function" ? React.memo(LiveCompactPill) : LiveCompactPill;
  const noop = () => {};
  const install = () => {
    try {
      const dispose = slots.inject("conversation.composer.dock", () => {
        const stop = slots.register({ name: "conversation.composer.dock", id: "dsh-live-compact-status", order: 2, label: "Live Compact" }, Component);
        return typeof stop === "function" ? stop : noop;
      });
      return typeof dispose === "function" ? dispose : noop;
    } catch { return noop; }
  };
  const dispose = typeof ctx.effect === "function" ? ctx.effect(install, "live-compact: status dock") : install();
  return typeof dispose === "function" ? dispose : noop;
}
