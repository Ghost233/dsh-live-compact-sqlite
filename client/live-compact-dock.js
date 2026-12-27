// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
// Included by the client bundle builder; no additional loader or runtime dependency.
function registerLiveCompactPill(ctx, require, scope) {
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
  const zh = {
    title: "会话压缩", open: "查看压缩统计与设置",
    current: "当前用量", peak: "峰值", saved: "预计节省", window: "上下文窗口", hit: "缓存命中率", shortHit: "命中",
    cache: "缓存读取 / 统计输入", since: "本次接管以来", layer: "处理层", times: "次数",
    cold: "待恢复", restoring: "正在恢复统计",
    coldHint: "当前只显示历史会话。发送消息后可查看累计统计和调整压缩设置。",
    restoringHint: "正在恢复累计统计，可以继续发送消息。",
    sessionTotals: "本会话累计",
    breakdown: "处理次数", offloads: "入站归档", cuts: "本地小切", folds: "阶段折叠", native: "原生压缩",
    preset: "压缩策略", latest: "自动调节", "paper-v1": "论文基准", experimental: "实验功能",
    following: "跟随设置", pinned: "仅本会话", inherit: "恢复跟随设置", choose: "指定本会话策略",
    latestHint: "根据剩余空间、压缩成本和回读情况决定何时折叠。",
    "paper-v1Hint": "固定关键参数，供复现论文结果。",
    experimentalHint: "允许纠正和覆盖折叠结果，供测试。",
    parameters: "高级设置", reuse: "复用间隔（步）", reread: "预计回读概率",
    scope: "缓存统计只包含上报缓存读取量的请求。节省量按层估算，原生压缩只统计次数。",
    enable: "启用本会话", disable: "禁用本会话动态压缩", disabled: "已禁用",
    disableHint: "仅停用本会话的 L1、L2 和 L3，仍可回读原文和使用原生压缩。",
    freeze: "暂停压缩", unfreeze: "恢复压缩", frozen: "已暂停", cancel: "取消", confirm: "确认暂停",
    prompt: "暂停本会话的入站归档、本地小切和阶段折叠？仍可回读原文和使用原生压缩。",
    paused: "归档、小切和折叠已暂停，仍可回读原文和使用原生压缩。",
    retry: "更新失败，请重试。", unavailable: "会话已不可用。", denied: "仅会话所有者可更改设置。",
  };
  const en = {
    title: "Live Compact", open: "View compression statistics and controls",
    current: "Current usage", peak: "Peak", saved: "Estimated savings", window: "Context window", hit: "KV cache hit", shortHit: "KV",
    cache: "Cache reads / measured input", since: "Since takeover", layer: "Layer", times: "Count",
    cold: "Stored session", restoring: "Restoring statistics",
    coldHint: "This session is in history view. Send a message to load its totals and compression controls.",
    restoringHint: "Restoring session totals. You can keep sending messages.",
    sessionTotals: "Session total",
    breakdown: "Operations", offloads: "Offloads", cuts: "Local cuts", folds: "Stage folds", native: "Native compactions",
    preset: "Policy", latest: "Automatic", "paper-v1": "Paper baseline", experimental: "Experimental",
    following: "Using defaults", pinned: "This session", inherit: "Use defaults", choose: "Set a policy for this session",
    latestHint: "Balances space, compression cost and rereads when deciding when to fold.",
    "paper-v1Hint": "Fixes key parameters to reproduce the paper’s results.",
    experimentalHint: "Enables corrections and overrides for testing.",
    parameters: "Advanced settings", reuse: "Reuse interval (steps)", reread: "Est. reread probability",
    scope: "Only requests with reported cache reads count toward cache metrics. Savings are estimates. Native compactions are counted only.",
    enable: "Enable for session", disable: "Disable dynamic compaction for this session", disabled: "disabled",
    disableHint: "Turn off L1, L2 and L3 for this session. Recall and native compaction stay available.",
    freeze: "Freeze", unfreeze: "Unfreeze", frozen: "frozen", cancel: "Cancel", confirm: "Confirm freeze",
    prompt: "Pause offloads, local cuts and stage folds for this session? Recall and native compaction will remain available.",
    paused: "Offloads, cuts and folds are paused. Recall and native compaction remain available.",
    retry: "Update failed. Try again.", unavailable: "This session is unavailable.", denied: "Only the session owner can change these settings.",
  };
  const locale = "liveCompactDock";
  if (ctx.locale?.register) ctx.effect(() => ctx.locale.register(locale, { zh, en }), "live-compact: dock dictionary");

  const layers = "M12 2.5 22 8l-10 5.5L2 8z M2 12l10 5.5L22 12 M2 16l10 5.5L22 16";
  function icon(path, size = 14) {
    return h("svg", { width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": true, focusable: false,
      style: { display: "block", flex: "none" }, fill: "none", stroke: "currentColor", strokeWidth: 2,
      strokeLinecap: "round", strokeLinejoin: "round" }, h("path", { d: path }));
  }

  const styles = `
    .lc-dock-trigger, .lc-dock-panel button {
      appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      font: inherit; color: inherit; border: none; background: transparent; box-sizing: border-box;
      cursor: pointer; border-radius: var(--dsw-radius-sm, 8px);
    }
    .lc-dock-trigger { min-width: 0; max-width: 100%; padding: 1px 8px; white-space: nowrap;
      color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
    .lc-dock-trigger > span { min-width: 0; overflow: hidden; text-overflow: ellipsis }
    .lc-dock-trigger[aria-expanded=true] {
      background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);
    }
    @media (hover: hover) and (pointer: fine) {
      .lc-dock-trigger:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary) }
      .lc-dock-panel button:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary) }
      .lc-dock-panel summary:hover { color: var(--dsw-alias-label-primary) }
    }
    .lc-dock-trigger[data-frozen=true] { color: var(--dsw-alias-state-warn-primary) }
    .lc-dock-panel {
      --lc-muted: var(--dsw-alias-label-secondary);
      --lc-fg: var(--dsw-alias-label-primary); --lc-line: var(--dsw-alias-border-l2);
      --lc-accent: var(--dsw-alias-link, var(--dsw-alias-brand-primary));
      --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
      position: fixed; z-index: 1100; margin: 0; overflow: auto; overscroll-behavior: contain;
      box-sizing: border-box; padding: 16px; border-radius: var(--dsw-radius-lg, 16px);
      background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter);
      box-shadow: var(--dsw-elevation-prominent);
      color: var(--dsw-alias-label-secondary); font: 12px/18px var(--dsw-font-family, sans-serif);
      font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
    }
    .lc-dock-panel .lc-row { display: flex; align-items: center; justify-content: space-between; gap: 8px }
    .lc-dock-panel .lc-heading { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; color: var(--lc-fg) }
    .lc-dock-panel button { min-height: 28px; padding: 4px 8px }
    .lc-dock-panel button:disabled { cursor: wait; opacity: .65 }
    .lc-dock-panel .lc-section { margin-top: 12px; border-top: .5px solid var(--lc-line); padding-top: 12px }
    .lc-dock-panel .lc-section-first { margin-top: 0; border-top: none; padding-top: 0 }
    .lc-dock-panel .lc-value { font-weight: 500; color: var(--lc-fg); text-align: right }
    .lc-dock-panel .lc-muted { color: var(--lc-muted) }
    .lc-dock-panel .lc-track { display: flex; overflow: hidden; border-radius: 4px; height: 6px;
      margin-top: 7px; background: var(--lc-line) }
    .lc-dock-panel .lc-track > span { min-width: 0; border-radius: inherit }
    .lc-dock-panel .lc-parts > span { border-radius: 0 }
    .lc-dock-panel .lc-parts > span + span { box-shadow: inset 1px 0 var(--dsw-alias-bg-layer-2) }
    .lc-dock-panel .lc-counts { width: 100%; margin-top: 8px; border-spacing: 0; font: inherit; color: inherit }
    .lc-dock-panel .lc-counts th, .lc-dock-panel .lc-counts td { padding: 3px 0; text-align: right; font-weight: 400 }
    .lc-dock-panel .lc-counts th:first-child { text-align: left }
    .lc-dock-panel .lc-counts td { color: var(--lc-fg); padding-left: 6px }
    .lc-dock-panel .lc-dot { display: inline-block; vertical-align: 1px; margin-right: 6px; width: 7px; height: 7px; border-radius: 50% }
    .lc-dock-panel .lc-confirm { padding: 10px; border-radius: 8px; background: var(--dsw-alias-interactive-bg-hover) }
    .lc-dock-panel .lc-confirm .lc-row { margin-top: 8px }
    .lc-dock-panel .lc-confirm button:first-child { color: var(--dsw-alias-state-warn-primary, var(--lc-fg)) }
    .lc-dock-panel .lc-actions { display: flex; flex-wrap: wrap; gap: 4px }
    .lc-dock-panel .lc-actions > button:last-child { margin-inline-start: auto }
    .lc-dock-panel .lc-disable { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px;
      margin-top: 10px; padding-top: 8px; border-top: .5px solid var(--lc-line) }
    .lc-dock-panel .lc-disable button { color: var(--dsw-alias-state-warn-primary, var(--lc-fg)); white-space: normal }
    .lc-dock-panel .lc-disable span { flex: 1 1 12em }
    .lc-dock-panel .lc-policy-hint { margin-top: 4px }
    .lc-dock-panel .lc-presets { display: grid; gap: 6px; margin: 8px 0; padding-top: 8px; border-top: .5px solid var(--lc-line) }
    .lc-dock-panel .lc-choice { display: grid; grid-template-columns: minmax(0, 35%) 1fr; align-items: center; gap: 8px }
    .lc-dock-panel .lc-presets button { padding-inline: 5px; white-space: normal; color: var(--lc-accent);
      background: var(--dsw-alias-interactive-bg-hover); border-radius: 6px }
    .lc-dock-panel .lc-presets button[aria-pressed=true] { color: var(--lc-fg); box-shadow: inset 0 0 0 1px var(--lc-line) }
    .lc-dock-panel summary { display: flex; align-items: center; gap: 4px; color: var(--lc-muted); cursor: pointer;
      min-height: 28px; margin-left: -4px; padding: 4px; border-radius: 4px; list-style: none;
      background: transparent; -webkit-tap-highlight-color: transparent }
    .lc-dock-panel summary::-webkit-details-marker { display: none }
    .lc-dock-panel details[open] summary { margin-bottom: 6px }
    .lc-dock-panel details[open] summary svg { transform: rotate(90deg) }
    .lc-dock-panel [role=alert] { color: var(--dsw-alias-state-error-primary); margin-top: 8px }
    .lc-dock-panel :focus-visible, .lc-dock-trigger:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: 1px }
    @media (pointer: coarse) { .lc-dock-panel button, .lc-dock-panel summary { min-height: 34px } }
  `;

  function bar(value, color) {
    if (!finite(value)) return null;
    return h("div", { className: "lc-track", "aria-hidden": true },
      h("span", { style: { width: Math.min(value, 1) * 100 + "%", backgroundColor: color } }));
  }

  function LiveCompactPill(props) {
    const id = typeof props?.sessionId === "string" ? props.sessionId : "";
    const running = typeof props?.useSession === "function" ? Boolean(props.useSession((s) => s?.running)) : false;
    const usage = typeof props?.useProjection === "function" ? props.useProjection("tokenUsage") : undefined;
    const pressure = typeof props?.useProjection === "function" ? props.useProjection("contextPressure") : undefined;
    const usageKey = [usage?.uncachedInputTokens ?? usage?.inputTokens, usage?.outputTokens,
      usage?.cacheReadTokens, usage?.cacheWriteTokens, pressure?.projectedTokens].join(":");
    const [data, setData] = useState(null);
    const restoring = sameStatus(data, id) && data.restoring === true;
    const preview = restoring || (sameStatus(data, id) && data.cold === true);
    const hidden = !!sameStatus(data, id) && data.showStatusPill === false;
    const unmanaged = hidden && data.managed === false;
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [position, setPosition] = useState(null);
    const [confirming, setConfirming] = useState(false);
    const trigger = useRef(null), panel = useRef(null), freezeButton = useRef(null), cancelButton = useRef(null);
    const returnToFreeze = useRef(false);
    const enableButton = useRef(null), advanced = useRef(null), focusAfterToggle = useRef(null);
    const currentId = useRef(id), generation = useRef(0), poll = useRef(null), action = useRef(null);
    const visibility = useRef(null);
    currentId.current = id;
    visibility.current = { hidden, unmanaged };

    const cancelPoll = useCallback(() => {
      generation.current += 1;
      poll.current?.controller?.abort();
      poll.current = null;
    }, []);

    useEffect(() => {
      setData(null);
      setOpen(false);
      setConfirming(false);
      setBusy(false);
      setError("");
      setPosition(null);
      return () => {
        cancelPoll();
        action.current?.controller?.abort();
        action.current = null;
      };
    }, [id, cancelPoll]);

    useEffect(() => { if (hidden) setOpen(false); }, [hidden]);

    const load = useCallback(async (recoverOwnership = false) => {
      const { hidden, unmanaged } = visibility.current;
      if (!id || (hidden && !(recoverOwnership && unmanaged)) || poll.current || action.current ||
          (typeof document !== "undefined" && document.hidden)) return;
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
      if (!id || (hidden && !unmanaged)) return;
      // Ownership can return without a new session ID; probe at the idle rate.
      const refresh = () => load(true);
      const timer = setInterval(refresh, unmanaged ? 8000 : restoring ? 500 : running ? 2000 : 8000);
      const visible = () => { if (!document.hidden) refresh(); };
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
      return () => {
        clearInterval(timer);
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
      };
    }, [id, running, load, restoring, hidden, unmanaged]);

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
      if (!open || !data || preview) {
        returnToFreeze.current = false;
        setConfirming(false);
      } else if (confirming && data.frozen) {
        setConfirming(false);
      } else if (confirming) {
        returnToFreeze.current = true;
        cancelButton.current?.focus();
      } else if (returnToFreeze.current && !busy) {
        returnToFreeze.current = false;
        freezeButton.current?.focus({ preventScroll: true });
      }
    }, [open, confirming, data?.frozen, busy, preview]);

    useEffect(() => {
      if (!open || typeof document === "undefined" || typeof window === "undefined") return;
      updatePosition();
      const outside = (event) => {
        if (!trigger.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
      };
      const escape = (event) => {
        if (event.key !== "Escape") return;
        if (confirming) return setConfirming(false);
        setOpen(false);
        trigger.current?.focus();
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
    }, [open, updatePosition, confirming]);

    const shown = open && !!position;
    useEffect(() => {
      if (shown && typeof document !== "undefined" && document.activeElement === trigger.current) {
        panel.current?.focus({ preventScroll: true });
      }
    }, [shown]);

    useEffect(() => {
      if (busy || !focusAfterToggle.current) return;
      const target = focusAfterToggle.current;
      focusAfterToggle.current = null;
      // The pressed button disappears. Respect focus moved elsewhere while waiting.
      if (shown && typeof document !== "undefined" && (!document.activeElement || document.activeElement === document.body)) {
        target.current?.focus();
      }
    }, [shown, busy]);

    const sendAction = useCallback(async (payload) => {
      if (!id || action.current) return;
      cancelPoll();
      const request = { id, controller: typeof AbortController === "function" ? new AbortController() : null };
      action.current = request;
      setConfirming(false);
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
        if (response.ok && sameStatus(status, id)) {
          if (payload.action === "disable") focusAfterToggle.current = enableButton;
          if (payload.action === "enable") focusAfterToggle.current = advanced;
          setData(status);
        } else {
          const key = response.status === 401 || response.status === 403 ? "denied" :
            response.status === 404 ? "unavailable" : "retry";
          setError({ key, action: payload.action });
        }
      } catch {
        if (action.current === request && currentId.current === id && !request.controller?.signal.aborted) {
          setError({ key: "retry", action: payload.action });
        }
      } finally {
        if (action.current === request) { action.current = null; setBusy(false); }
      }
    }, [id, cancelPoll]);

    if (!id || hidden || !sameStatus(data, id)) return null;
    const disabled = data.enabled === false;
    const t = props.t ?? ((key) => en[key]);
    const alert = error ? h("div", { role: "alert" }, t(error.key)) : null;
    const inlineError = error?.action === "disable" && !disabled && !confirming;
    const preset = PRESETS.includes(data.preset) ? data.preset : "latest";
    const source = data.presetOverride === true ? t("pinned") : data.presetOverride === false ? t("following") : "";
    const activeTokens = preview ? pressure?.projectedTokens ?? pressure?.pressureTokens : data.activeTokens;
    const windowSize = preview ? pressure?.contextWindow : data.window;
    const windowTokens = finite(windowSize) && windowSize > 0 ? windowSize : null;
    const usageRatio = finite(activeTokens) && windowTokens ? activeTokens / windowTokens : null;
    const previewLabel = t(restoring ? "restoring" : "cold");
    const pillText = preview ? (finite(activeTokens) ? tokens(activeTokens) : t("title")) + " · " + previewLabel :
      tokens(data.activeTokens) + " / " + tokens(data.peakTokens) + " · −" + tokens(data.savedTokens) +
      " · " + t("shortHit") + " " + ratio(data.cacheHitRate) + (disabled ? " · " + t("disabled") : data.frozen ? " · " + t("frozen") : "");
    const description = preview ? pillText : [t("current") + " " + tokens(data.activeTokens), t("peak") + " " + tokens(data.peakTokens),
      t("window") + " " + tokens(windowTokens), t("saved") + " " + tokens(data.savedTokens),
      t("hit") + " " + ratio(data.cacheHitRate), t(preset), disabled ? t("disabled") : data.frozen ? t("frozen") : null].filter(Boolean).join(" · ");
    const hasCacheSample = finite(data.cacheReadTokens) && finite(data.measuredPromptTokens) &&
      data.measuredPromptTokens > 0 && data.cacheReadTokens <= data.measuredPromptTokens;
    const layersByCount = [
      ["offloads", data.offloads, "var(--lc-accent)"],
      ["cuts", data.cuts, "var(--dsw-alias-state-success-primary)"],
      ["folds", data.folds, "var(--dsw-alias-state-done-primary, var(--dsw-alias-label-secondary))"],
      ["native", data.nativeCompactions, "var(--dsw-alias-state-warn-primary)"],
    ];
    const total = layersByCount.every(([, n]) => Number.isSafeInteger(n) && n >= 0)
      ? layersByCount.reduce((sum, [, n]) => sum + n, 0) : null;
    const panelId = "dsh-live-compact-popover-" + encodeURIComponent(id);
    const row = (label, value) => h("div", { className: "lc-row" },
      h("span", null, label), h("span", { className: "lc-value" }, value));
    const tokenValue = (value) => h("span", { title: count(value) }, tokens(value));
    const panelNode = open && position ? h("div", {
      ref: panel, id: panelId, role: "dialog", tabIndex: -1, "aria-label": t("title"), className: "lc-dock-panel",
      "data-live-compact-popover": "true", style: position,
    },
    preview ? h("div", { className: "lc-section lc-section-first" },
      finite(activeTokens) && row(t("window"), h("span", null, tokenValue(activeTokens),
        windowTokens && h("span", { className: "lc-muted" }, " / ", tokenValue(windowTokens)))),
      bar(usageRatio, "var(--lc-accent)"),
      h("div", { className: "lc-muted", role: "status", style: { marginTop: 8 } },
        t(restoring ? "restoringHint" : "coldHint"))) : h(React.Fragment ?? "div", null,
    data.frozen ? h("div", { role: "status", style: { marginTop: 8 } }, t("paused")) : null,
    !inlineError && alert,
    h("div", { className: "lc-section lc-section-first" },
      row(t("window"), h("span", null, tokenValue(data.activeTokens),
        h("span", { className: "lc-muted" }, " / ", tokenValue(windowTokens)))),
      bar(usageRatio, "var(--lc-accent)"),
      h("div", { className: "lc-row lc-muted", style: { marginTop: 5, flexWrap: "wrap" } },
        h("span", null, t("peak"), " ", tokenValue(data.peakTokens)),
        h("span", null, t("saved"), " ", tokenValue(data.savedTokens))),
      h("div", { style: { marginTop: 8 } }, row(t("cache"), hasCacheSample
        ? h("span", null, tokenValue(data.cacheReadTokens), " / ", tokenValue(data.measuredPromptTokens)) : "—"))),
    h("div", { className: "lc-section" },
      h("div", { className: "lc-row" },
        h("span", { className: "lc-heading" }, t("breakdown"), h("span", { className: "lc-value" }, count(total))),
        t(data.sessionTotals ? "sessionTotals" : "since")),
      total > 0 ? h("div", { className: "lc-track lc-parts", "aria-hidden": true },
        layersByCount.map(([key, n, color]) => n > 0 ? h("span", { key, style: { flex: n, backgroundColor: color } }) : null)) : null,
      h("table", { className: "lc-counts" },
        h("thead", null, h("tr", null, ["layer", "times", "saved"].map((key) =>
          h("th", { key, scope: "col" }, t(key))))),
        h("tbody", null, layersByCount.map(([key, n, color], index) =>
          h("tr", { key },
            h("th", { scope: "row" }, h("span", { className: "lc-dot", style: { backgroundColor: color } }),
              key === "native" ? null : "L" + (index + 1) + " ", t(key)),
            h("td", null, count(n)), h("td", null, key === "native" ? "—" : tokenValue(data.savedByLayer?.[key]))))))),
    h("div", { className: "lc-section" },
      confirming && !data.frozen ? h("div", { className: "lc-confirm", role: "group", "aria-label": t("prompt") },
        t("prompt"),
        h("div", { className: "lc-row" },
          h("button", { type: "button", disabled: busy, onClick: () => sendAction({ action: "freeze" }) }, t("confirm")),
          h("button", { ref: cancelButton, type: "button", onClick: () => setConfirming(false) }, t("cancel")))) :
      h("div", null,
        h("div", { className: "lc-row", "aria-live": "polite" },
          h("span", { className: "lc-heading" }, t("preset")),
          h("span", { className: "lc-value" }, t(preset), source ? " · " + source : null)),
        h("div", { className: "lc-policy-hint" }, t(preset + "Hint")),
        h("div", { style: { marginTop: 8 } },
          h("div", { className: "lc-actions" },
            disabled && h("button", { ref: enableButton, type: "button", disabled: busy,
              onClick: () => sendAction({ action: "enable" }) }, t("enable")),
            h("button", { ref: freezeButton, type: "button", disabled: busy,
              onClick: () => data.frozen ? sendAction({ action: "unfreeze" }) : setConfirming(true) },
            icon(data.frozen ? "M6 4l13 8-13 8z" : "M8 5v14M16 5v14", 13), t(data.frozen ? "unfreeze" : "freeze"))),
          h("details", null,
            h("summary", { ref: advanced }, icon("M9 6l6 6-6 6", 12), t("parameters")),
            row(t("reuse"), policy(data.tau)),
            row(t("reread"), finite(data.offload_q) && data.offload_q <= 1 ? policy(data.offload_q * 100) + "%" : "—"),
            h("div", { className: "lc-presets", role: "group", "aria-label": t("choose"), "aria-busy": busy },
              h("span", { className: "lc-heading" }, t("choose")),
              PRESETS.map((value) => {
                const selected = preset === value && data.presetOverride !== false;
                const hintId = panelId + "-" + value;
                return h("div", { key: value, className: "lc-choice" },
                  h("button", { type: "button", disabled: busy, "aria-pressed": selected, "aria-describedby": hintId,
                    onClick: () => { if (!selected) sendAction({ action: "preset", preset: value }); } },
                  selected ? icon("M5 12l4 4L19 6", 13) : null, t(value)),
                  h("span", { id: hintId }, t(value + "Hint")));
              }),
              data.presetOverride === true && PRESETS.includes(data.defaultPreset) ?
                h("button", { type: "button", disabled: busy, onClick: () => sendAction({ action: "preset", preset: "inherit" }) },
                  t("inherit") + " · " + t(data.defaultPreset)) : null),
            h("div", { className: "lc-muted", style: { marginTop: 6 } }, t("scope")),
            !disabled && h("div", { className: "lc-disable" },
              h("button", { type: "button", disabled: busy, "aria-describedby": panelId + "-disable-hint",
                onClick: () => sendAction({ action: "disable" }) }, t("disable")),
              h("span", { id: panelId + "-disable-hint" }, t("disableHint"))),
            inlineError && alert)))))) : null;

    return h("span", { "data-composer-stat": "dsh-live-compact", "data-live-compact-status": "true",
      style: { display: "inline-flex", minWidth: 0, maxWidth: "100%",
        fontSize: "calc(var(--dsh-content-font-size-secondary, 13px) - 1px)",
        lineHeight: "calc(20px + var(--dsh-content-font-delta-secondary, 0px))" } },
    h("style", null, styles),
    h("button", { ref: trigger, type: "button", className: "lc-dock-trigger", "data-frozen": disabled || !!data.frozen,
      "aria-haspopup": "dialog", "aria-controls": panelId, "aria-expanded": open,
      "aria-label": t("title") + ": " + description, title: t("open") + " · " + description,
      onClick: () => setOpen((value) => !value) },
      icon(layers), h("span", null, pillText)),
    panelNode && typeof createPortal === "function" && typeof document !== "undefined" ? createPortal(panelNode, document.body) : panelNode);
  }

  const Component = typeof React.memo === "function" ? React.memo(LiveCompactPill) : LiveCompactPill;
  const noop = () => {};
  const install = () => {
    try {
      const dispose = slots.inject("conversation.composer.dock", () => {
        const stop = slots.register({ name: "conversation.composer.dock", id: "dsh-live-compact-status", order: 2,
          locale, label: "Live Compact" }, Component);
        return typeof stop === "function" ? stop : noop;
      });
      return typeof dispose === "function" ? dispose : noop;
    } catch { return noop; }
  };
  // Subscribe to saved configuration, never unsaved form edits. Removing the
  // slot unmounts React, which aborts pending requests and clears the timer.
  const watch = () => {
    let remove;
    const update = () => {
      const snapshot = scope?.getSnapshot?.();
      const visible = snapshot?.value?.showStatusPill ?? snapshot?.user?.showStatusPill ?? snapshot?.base?.showStatusPill;
      if (visible === false || snapshot?.status === "loading") {
        remove?.();
        remove = undefined;
      } else remove ??= install();
    };
    const unsubscribe = scope?.subscribe?.(update);
    update();
    return () => { unsubscribe?.(); remove?.(); };
  };
  const dispose = typeof ctx.effect === "function" ? ctx.effect(watch, "live-compact: status dock") : watch();
  return typeof dispose === "function" ? dispose : noop;
}
