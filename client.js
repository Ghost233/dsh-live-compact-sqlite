window.__ModuleLoader__.load({
  id: "dsh-live-compact",
  factory(require) {
    const React = require("react");
    const { SettingsFormModel, settingsNumberField, SettingsForm, SettingsValueField } = require("@deepseek-ai/dsh-client-ui-primitives");
    const h = React.createElement;
    // BEGIN GENERATED DOCK — npm run build:client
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
        title: "会话压缩", close: "关闭压缩面板", open: "查看压缩统计与设置",
        current: "当前用量", peak: "峰值", saved: "预计节省", window: "上下文窗口", hit: "缓存命中率", shortHit: "命中",
        cache: "缓存读取 / 统计输入", since: "本次接管以来", layer: "处理层", times: "次数",
        sessionTotals: "本会话累计",
        breakdown: "处理次数", offloads: "入站归档", cuts: "本地小切", folds: "阶段折叠", native: "原生压缩",
        preset: "压缩策略", latest: "自动调节", "paper-v1": "论文基准", experimental: "实验功能",
        following: "跟随设置", pinned: "仅本会话", inherit: "恢复跟随设置", choose: "指定本会话策略",
        latestHint: "根据剩余空间、压缩成本和回读情况决定何时折叠。",
        "paper-v1Hint": "固定关键参数，供复现论文结果。",
        experimentalHint: "允许纠正和覆盖折叠结果，供测试。",
        parameters: "高级设置", reuse: "复用间隔（步）", reread: "预计回读概率",
        scope: "缓存统计只包含上报缓存读取量的请求。节省量按层估算，原生压缩只统计次数。",
        enable: "启用本会话", disable: "禁用本会话", disabled: "已禁用",
        freeze: "暂停压缩", unfreeze: "恢复压缩", frozen: "已暂停", cancel: "取消", confirm: "确认暂停",
        prompt: "暂停本会话的入站归档、本地小切和阶段折叠？仍可回读原文和使用原生压缩。",
        paused: "归档、小切和折叠已暂停，仍可回读原文和使用原生压缩。",
        retry: "更新失败，请重试。", unavailable: "会话已不可用。", denied: "仅会话所有者可更改设置。",
      };
      const en = {
        title: "Live Compact", close: "Close Live Compact controls", open: "View compression statistics and controls",
        current: "Current usage", peak: "Peak", saved: "Estimated savings", window: "Context window", hit: "KV cache hit", shortHit: "KV",
        cache: "Cache reads / measured input", since: "Since takeover", layer: "Layer", times: "Count",
        sessionTotals: "Session total",
        breakdown: "Operations", offloads: "Offloads", cuts: "Local cuts", folds: "Stage folds", native: "Native compactions",
        preset: "Policy", latest: "Automatic", "paper-v1": "Paper baseline", experimental: "Experimental",
        following: "Using defaults", pinned: "This session", inherit: "Use defaults", choose: "Set a policy for this session",
        latestHint: "Balances space, compression cost and rereads when deciding when to fold.",
        "paper-v1Hint": "Fixes key parameters to reproduce the paper’s results.",
        experimentalHint: "Enables corrections and overrides for testing.",
        parameters: "Advanced settings", reuse: "Reuse interval (steps)", reread: "Est. reread probability",
        scope: "Only requests with reported cache reads count toward cache metrics. Savings are estimates. Native compactions are counted only.",
        enable: "Enable for session", disable: "Disable for session", disabled: "disabled",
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
          background-color: var(--dsw-alias-bg-layer-2, Canvas); box-shadow: var(--dsw-elevation-prominent);
          color: var(--dsw-alias-label-secondary); font: 12px/18px var(--dsw-font-family, sans-serif);
          font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
        }
        .lc-dock-panel .lc-row { display: flex; align-items: center; justify-content: space-between; gap: 8px }
        .lc-dock-panel .lc-heading { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; color: var(--lc-fg) }
        .lc-dock-panel button { min-height: 28px; padding: 4px 8px }
        .lc-dock-panel button:disabled { cursor: wait; opacity: .65 }
        .lc-dock-panel button[aria-label] { padding: 4px; width: 28px; margin: -4px -5px -4px 0 }
        .lc-dock-panel .lc-section { margin-top: 12px; border-top: .5px solid var(--lc-line); padding-top: 12px }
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
        .lc-dock-panel .lc-actions { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px }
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
        const hidden = !!sameStatus(data, id) && data.showStatusPill === false;
        const [open, setOpen] = useState(false);
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState("");
        const [position, setPosition] = useState(null);
        const [confirming, setConfirming] = useState(false);
        const trigger = useRef(null), panel = useRef(null), freezeButton = useRef(null), cancelButton = useRef(null);
        const returnToFreeze = useRef(false);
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

        const load = useCallback(async () => {
          if (!id || hidden || poll.current || action.current || (typeof document !== "undefined" && document.hidden)) return;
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
        }, [id, hidden]);

        useEffect(() => { load(); }, [load, running, usageKey]);
        useEffect(() => {
          if (!id || hidden) return;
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
          if (!open || !data) {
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
        }, [open, confirming, data?.frozen, busy]);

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
            if (response.ok && sameStatus(status, id)) setData(status);
            else setError(response.status === 401 || response.status === 403 ? "denied" :
              response.status === 404 ? "unavailable" : "retry");
          } catch {
            if (action.current === request && currentId.current === id && !request.controller?.signal.aborted) {
              setError("retry");
            }
          } finally {
            if (action.current === request) { action.current = null; setBusy(false); }
          }
        }, [id, cancelPoll]);

        if (!id || hidden || !sameStatus(data, id)) return null;
        const disabled = data.enabled === false;
        const t = props.t ?? ((key) => en[key]);
        const preset = PRESETS.includes(data.preset) ? data.preset : "latest";
        const source = data.presetOverride === true ? t("pinned") : data.presetOverride === false ? t("following") : "";
        const pillText = tokens(data.activeTokens) + " / " + tokens(data.peakTokens) + " · −" + tokens(data.savedTokens) +
          " · " + t("shortHit") + " " + ratio(data.cacheHitRate) + (disabled ? " · " + t("disabled") : data.frozen ? " · " + t("frozen") : "");
        const windowTokens = finite(data.window) && data.window > 0 ? data.window : null;
        const usageRatio = finite(data.activeTokens) && windowTokens ? data.activeTokens / windowTokens : null;
        const description = [t("current") + " " + tokens(data.activeTokens), t("peak") + " " + tokens(data.peakTokens),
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
        const dismiss = () => { setOpen(false); trigger.current?.focus(); };
        const row = (label, value) => h("div", { className: "lc-row" },
          h("span", null, label), h("span", { className: "lc-value" }, value));
        const tokenValue = (value) => h("span", { title: count(value) }, tokens(value));
        const panelNode = open && position ? h("div", {
          ref: panel, id: panelId, role: "dialog", tabIndex: -1, "aria-label": t("title"), className: "lc-dock-panel",
          "data-live-compact-popover": "true", style: position,
        },
        h("div", { className: "lc-row" },
          h("span", { className: "lc-heading" }, icon(layers), t("title")),
          h("button", { type: "button", "aria-label": t("close"), onClick: dismiss }, icon("M6 6l12 12M18 6 6 18", 16))),
        data.frozen ? h("div", { role: "status", style: { marginTop: 8 } }, t("paused")) : null,
        error ? h("div", { role: "alert" }, t(error)) : null,
        h("div", { className: "lc-section" },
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
                h("button", { type: "button", disabled: busy,
                  onClick: () => sendAction({ action: disabled ? "enable" : "disable" }) },
                t(disabled ? "enable" : "disable")),
                h("button", { ref: freezeButton, type: "button", disabled: busy,
                  onClick: () => data.frozen ? sendAction({ action: "unfreeze" }) : setConfirming(true) },
                icon(data.frozen ? "M6 4l13 8-13 8z" : "M8 5v14M16 5v14", 13), t(data.frozen ? "unfreeze" : "freeze"))),
              h("details", null,
                h("summary", null, icon("M9 6l6 6-6 6", 12), t("parameters")),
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
                h("div", { className: "lc-muted", style: { marginTop: 6 } }, t("scope"))))))) : null;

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
    // END GENERATED DOCK
    const NS = "compaction-spine";
    // Both plugin surfaces share these fields and one edit session.
    const CUT_THRESHOLDS = ["minTokens", "keepRounds", "pointerTokens"];
    const GROUPS = [
      { id: "archive", keys: ["ingressOffload", "ingressMinTokens", "stageFold", "penroPreset", "activeWorkHysteresis", "foldConservatism"] },
      { id: "limits", keys: ["chunkMin", "chunkMax", "turnEndMinGain", "keepRoundTokens", "bigGate", "cooldownMs"] },
      { id: "summary", keys: ["thresholdRatio", "headroomTokens", "retainTokens", "compactionRetries", "maxOverflowRetries", "forceCurrentModel"] },
    ];
    const KEYS = ["engineMode", "showStatusPill", "localCut", ...CUT_THRESHOLDS, "appendOnlyReasoningGuard", "firstStepPrefix",
      ...GROUPS.flatMap((group) => group.keys),
      "shadowMaxMiB", "sqliteZstd", "sqliteReclaim", "precisePreview", "preciseQuery", "mixedPreview", "extendedReads", "multiDiagnostics", "queryDetails", "adaptivePreview"];
    const BOOLEAN_DEFAULTS = {
      showStatusPill: true, localCut: true, firstStepPrefix: false, precisePreview: false, preciseQuery: false, mixedPreview: false, extendedReads: false, multiDiagnostics: false, queryDetails: false, adaptivePreview: false, sqliteZstd: false, sqliteReclaim: false, ingressOffload: true, stageFold: true, forceCurrentModel: false,
    };
    const SELECT_DEFAULTS = { ...BOOLEAN_DEFAULTS, engineMode: "auto", appendOnlyReasoningGuard: "auto", penroPreset: "latest", foldConservatism: "auto" };
    const OPTIONS = {
      engineMode: ["auto", "cloud", "local"],
      appendOnlyReasoningGuard: ["auto", "on", "off"],
      penroPreset: ["latest", "paper-v1", "experimental"],
      foldConservatism: ["auto", "light", "standard"],
    };
    const OPTION_LABELS = {
      engineMode: { auto: "engineAuto", cloud: "engineCloud", local: "engineLocal" },
      appendOnlyReasoningGuard: { auto: "guardAuto", on: "guardOn", off: "guardOff" },
    };
    const NUMBER_MIN = {
      shadowMaxMiB: 1, minTokens: 1, pointerTokens: 0, keepRounds: 1, ingressMinTokens: 0, chunkMin: 0, chunkMax: 1,
      turnEndMinGain: 0, keepRoundTokens: 0, bigGate: 1, cooldownMs: 0, headroomTokens: 0,
      retainTokens: 0, compactionRetries: 0, maxOverflowRetries: 0,
    };
    const PRESET_FIELD = {
      field: "takeoverPresets",
      format: (value) => value === undefined || value === null ? "" : Array.isArray(value) ? JSON.stringify(value) : String(value),
      parse(text) {
        const raw = String(text ?? "").trim();
        if (!raw) return { kind: "clear" };
        if (raw === "true" || raw === "false") return { kind: "set", value: raw === "true" };
        try {
          const value = JSON.parse(raw);
          if (Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && id.trim().length > 0)) {
            return { kind: "set", value };
          }
        } catch {}
      },
    };

    function parseSelection(name, text) {
      const value = text.trim();
      if (!value) return { kind: "clear" };
      if (Object.hasOwn(BOOLEAN_DEFAULTS, name)) {
        if (value === "true" || value === "false") return { kind: "set", value: value === "true" };
      } else if (OPTIONS[name].includes(value)) {
        return { kind: "set", value };
      } else if (name === "foldConservatism") {
        const number = Number(value.startsWith("custom:") ? value.slice(7).trim() : value);
        if (Number.isFinite(number) && number > 0) return { kind: "set", value: number };
      }
    }

    function selectionField(scope, name) {
      return {
        field: name,
        // Keep inheritance distinct from an explicit choice equal to the resolved default.
        format: (value) => Object.hasOwn(scope.getSnapshot().user ?? {}, name) && (typeof value === "boolean" || typeof value === "string" || typeof value === "number") ? String(value) : "",
        parse: (text) => parseSelection(name, text),
      };
    }

    function numberField(name) {
      const field = settingsNumberField(name);
      return {
        ...field,
        parse(text) {
          const parsed = field.parse(text);
          if (!parsed || parsed.kind === "clear") return parsed;
          const value = parsed.value;
          if (name === "shadowMaxMiB" && !Number.isSafeInteger(value * 1048576)) return undefined;
          if (name === "activeWorkHysteresis") return Number.isFinite(value) && value > 0 ? parsed : undefined;
          if (name === "thresholdRatio") return typeof value === "number" && value > 0 && value < 1 ? parsed : undefined;
          return Number.isSafeInteger(value) && value >= NUMBER_MIN[name] ? parsed : undefined;
        },
      };
    }

    const COPY = {
      showStatusPill: [["显示压缩状态", "在输入栏显示状态。关闭后停止轮询，不影响压缩或命令。"], ["Show status pill", "Show compression in the composer. Hiding it stops status polling and leaves compression and commands available."]],
      localCut: [["启用本地确定性小切", "在本地裁剪较早的工具结果，无需调用摘要模型。"], ["Enable deterministic local cuts", "Trim older tool results locally without a summary request."]],
      firstStepPrefix: [["首轮前缀优化", "默认关闭。重载预设后，仅调整新会话和独立子代理的首轮指令顺序。缓存命中取决于服务商。"], ["First-step prefix optimization", "Off by default. After preset reload, reorders first-step instructions for new sessions and independent subagents only. Cache hits depend on the provider."]],
      precisePreview: [["精准入站预览", "默认关闭（沿用上游原版预览规则）。开启后过滤源码、路径、零计数与异常捕获噪音，去 ANSI 并优先展示真实诊断；关闭后还原原版行为（已挂载预设需重载生效）。"], ["Precise ingress preview", "Off by default (keeps upstream preview rules). When enabled, filters source, path, zero-count and exception-handler noise, strips ANSI and prioritizes concrete diagnostics; turn off to restore upstream behavior (reload mounted presets to apply)."]],
      sqliteZstd: [["SQLite 原文压缩","只压缩新写入的原文和归档。关闭后仍能读取，降级前请离线导出。配额按原文计算。"],["SQLite zstd compression","New raw and archive writes only. Reads still work when off. Export before downgrade. Quota counts original bytes."]],
      sqliteReclaim: [["增量回收空闲页","新库启用增量模式，每次删除后最多回收 32 页。旧库需先离线转换。"],["Incremental reclamation","New databases use incremental mode. Release up to 32 pages per deletion transaction. Convert older databases offline first."]],
      mixedPreview: [["混合 JSON 与补丁预览","列出日志中 JSON 的键、错误字段及补丁文件与区块位置。"],["Mixed JSON and patch preview","Show JSON keys, error fields, patch files and hunk locations."]],
      extendedReads: [["扩展只读保护","保护成功完成的 PTC 搜索、OpenViking 查询和指定 OPS 读取。"],["Extended read protection","Protect completed PTC searches, OpenViking lookups and selected OPS reads."]],
      multiDiagnostics: [["多条诊断","统计强诊断行，最多展示三条不同的诊断。"],["Multiple diagnostics","Count strong diagnostic lines and show up to three distinct examples."]],
      queryDetails: [["回读命中详情","按列定位并统计本页命中，提示下一处位置。仅传入 ignoreCase 时忽略大小写。"],["Query details","Anchor matches, count page hits and locate the next match. Pass ignoreCase for case-insensitive reads."]],
      adaptivePreview: [["自适应预览","依据已归档内容的回读概率和缓存写入倍率调整摘录长度，保留诊断和终端状态。默认关闭。"],["Adaptive preview","Adjust excerpt length using archive rereads and cache write prices. Keep diagnostics and terminal status. Off by default."]],
      preciseQuery: [["长行关键词按列回读", "默认关闭（沿用上游从第 0 列分页）。开启后按关键词回读超长行时首屏直接定位命中列并返回 column 偏移；关闭后还原原版行为（已挂载预设需重载生效）。"], ["Anchored long-line query", "Off by default (keeps upstream column-0 pagination). When enabled, query reads jump directly to the first matching column on long lines and return column offsets; turn off to restore upstream behavior (reload mounted presets to apply)."]],
      ingressOffload: [["大结果入站归档", "独立控制大工具结果的入站归档。"], ["Archive large results on ingress", "Controls archival of large tool results independently."]],
      ingressMinTokens: [["工具结果归档附加下限", "默认 0，由 Penro 动态计算。"], ["Additional ingress token floor", "Default 0 lets Penro calculate the threshold dynamically."]],
      penroPreset: [["Penro 预设", "默认 latest。会话预设优先于此设置。"], ["Penro preset", "Defaults to latest. A session override takes precedence."]],
      activeWorkHysteresis: [["活跃工作触发倍率", "输入正数，默认 2。paper-v1 固定为 2。"], ["Active work hysteresis", "Enter a positive number. Defaults to 2 and is fixed at 2 for paper-v1."]],
      stageFold: [["阶段折叠", "独立控制 Penro 阶段折叠。"], ["Stage folding", "Controls Penro stage folding independently."]],
      foldConservatism: [["折叠保守程度", "选择自动、轻度、标准，或输入大于 0 的自定义倍率。"], ["Fold conservatism", "Choose auto, light, standard, or a custom multiplier greater than 0."]],
      engineMode: [["运行模式", "按部署方式选择缓存策略。切换模式会保留三个压缩开关的设置。"], ["Engine mode", "Choose a cache policy for your deployment. The three compression switches keep their values."]],
      appendOnlyReasoningGuard: [["Append-only 推理保护", "自动模式适用于 GPT-6.2+、Responses 或带签名的 thinking。"], ["Append-only reasoning guard", "Auto applies to GPT-6.2+, Responses, or signed thinking."]],
      minTokens: [["起切 token 数", "默认 20000，至少为 1。"], ["Minimum tokens before cutting", "Default 20000; at least 1."]],
      pointerTokens: [["大结果只留指针", "默认 0，跟随单刀上限。"], ["Pointer-only result threshold", "Default 0 follows the maximum cut size."]],
      shadowMaxMiB: [["自定义容量（MiB）", "所有会话共用。填正整数，如 2048 表示 2 GiB。保存后优先于环境变量，留空保存恢复继承。调低后可能回收旧归档。"], ["Custom capacity (MiB)", "Shared by all sessions. Enter a positive integer, e.g. 2048 for 2 GiB. Save to override the environment or clear and save to inherit. Lowering may evict old archives."]],
      keepRounds: [["保留原文轮数", "至少 1 轮，默认 3。"], ["Rounds kept verbatim", "At least 1 round; default 3."]],
      chunkMin: [["一刀最小 token", "默认 1000。"], ["Minimum tokens per cut", "Default 1000."]],
      chunkMax: [["一刀最大 token", "至少为 1，默认 32000。"], ["Maximum tokens per cut", "At least 1; default 32000."]],
      turnEndMinGain: [["轮末批次净减下限", "留空时，缓存路由在有余量时推迟重写量超过净减量 8 倍的批次。显式 0 关闭，正数指定净减下限。"], ["Minimum turn-end token reduction", "Blank defers cached rewrites above 8× savings when there is headroom. Zero disables deferral. Positive values set the gain floor."]],
      keepRoundTokens: [["收尾停止线", "默认 32000。"], ["Turn-end stop threshold", "Default 32000."]],
      bigGate: [["绝对停切线", "默认 650000。"], ["Absolute cut ceiling", "Default 650000."]],
      cooldownMs: [["官方压缩后冷却 ms", "默认 0，仅跳过一次。"], ["Cooldown after official compaction (ms)", "Default 0 skips once."]],
      thresholdRatio: [["官方大压缩触发比例", "默认 0.8，必须大于 0 且小于 1。"], ["Official compaction trigger ratio", "Default 0.8; must be greater than 0 and less than 1."]],
      headroomTokens: [["官方大压缩预留", "默认 65536。"], ["Official compaction headroom", "Default 65536."]],
      retainTokens: [["官方大压缩保留", "默认 8192。"], ["Tokens retained by official compaction", "Default 8192."]],
      compactionRetries: [["摘要校验重试 / 旧宿主兼容项", "0.2 / 0.3 为独立摘要校验重试；0.4 为兼容别名，显式 maxOverflowRetries 优先。原生默认 1。"], ["Summary validation retries / legacy compatibility", "Independent summary validation retries on 0.2 / 0.3; a compatibility alias on 0.4, where explicit maxOverflowRetries takes precedence. Native default 1."]],
      maxOverflowRetries: [["上溢重试次数", "0.2 / 0.3 与摘要校验重试分别生效；0.4 使用此原生字段。原生默认 1。"], ["Maximum overflow retries", "Independent of summary validation retries on 0.2 / 0.3; the native retry field on 0.4. Native default 1."]],
      forceCurrentModel: [["大压缩强制跟随当前模型", "开启后覆盖专用摘要模型，历史内容发送给当前模型的供应商；默认 false。"], ["Force compaction to use the selected model", "When enabled, overrides a dedicated summary model and sends history to the selected provider; default false."]],
    };
    function dictionary(language, copy) {
      const index = language === "zh" ? 0 : 1;
      return Object.assign(copy, Object.fromEntries(Object.entries(COPY).flatMap(([name, values]) => [
        [`${name}Label`, values[index][0]], [`${name}Hint`, values[index][1]],
      ])));
    }
    const zh = dictionary("zh", {
      capTitle: "共享归档容量", capCurrent: "当前生效", capDefault: "内置默认", capEnv: "环境变量", capOverride: "已保存设置", notSet: "未设置", capRefresh: "刷新", capLoading: "正在读取…", capFailed: "无法读取生效值，请刷新重试。",
      upstreamSectionTag: "原版 Live Compact 设置（上游 v1.3.1）",
      forkDividerBadge: "▼ 以下为个人 SQLite 分支扩展（与上方原版完全隔离） ▼",
      forkTitle: "个人分支扩展 · Live Compact SQLite",
      forkTag: "个人分支独有 · 非上游原版",
      forkSubtitle: "个人增强默认关闭。保存后请重载已挂载的预设。关闭压缩只影响新写入，旧数据仍可回读。",
      forkStorageTitle: "SQLite 共享归档存储",
      forkOptTitle: "可选增强优化（可随时关闭还原原版）",
      precisePreviewShort: "精准入站预览",
      preciseQueryShort: "长行按列回读",
      latest: "latest", "paper-v1": "paper-v1", experimental: "experimental",
      loaded: "🟢 Live Compact v1.3.1 已加载",
      currentMode: "当前模式预览", modeHybrid: "三层融合模式（入站归档 + 本地小切 + 阶段折叠）", modePenro: "Pure Penro 模式（入站归档 + 阶段折叠）", modeIngress: "仅入站归档模式", modeCustom: "自定义模式",
      appendReady: "GPT-6.2+ append-only 已就绪", appendOn: "GPT-6.2+ append-only 已强制开启", appendOff: "GPT-6.2+ append-only 已关闭", preSlim: "官方大压缩路径：自动 pre-slim 已开启",
      previewHint: "保存后请重载预设，已有会话可能仍沿用原配置。", reviewHint: "查看压缩审查报告：",
      localCutScenario: "默认 true 适合前端 UI 调试和频繁测试，默认从 20K token 开始裁剪。设为 false 可为架构重构和长链排障保留更多原文。",
      takeoverPresets: "接管官方预设", takeoverHint: "填 true 或 false，也可指定预设，如 [\"standard\"]。留空恢复继承。",
      takeoverInvalid: "请输入 true、false 或由非空预设 ID 组成的非空 JSON 数组；留空清除覆盖。",
      basic: "常用", advanced: "高级设置",
      archive: "入站归档与阶段折叠", limits: "小切限制与冷却", summary: "大压缩与重试",
      draftLabel: "有未保存的改动", badInput: "请检查标记项", policy: "当前配置预览", localShort: "本地小切", ingressShort: "入站归档", foldShort: "阶段折叠",
      entryCount: "项", savedValue: "已保存", pendingValue: "待保存", inheritShort: "继承",
      groupError: "有无效值", moreInfo: "查看运行策略与审查命令",
      save: "保存", saving: "保存中…",
      integerInvalid: "请输入不小于 {min} 的安全整数；留空清除覆盖。", ratioInvalid: "请输入大于 0 且小于 1 的数字；留空清除覆盖。",
      selectionInvalid: "请选择有效选项；自定义倍率必须为大于 0 的有限数字。",
      unavailable: "当前配置不可写", saveFailed: "保存失败，修改已保留，请检查后重试。",
      overridden: "已覆盖", reset: "恢复继承", unavailableHost: "宿主没有提供这一项配置",
      inherit: "继承（实际默认：{value}）", forceTrue: "开启", forceFalse: "关闭",
      auto: "自动", cloud: "云端", local: "本地", on: "开启", off: "关闭", light: "轻度", standard: "标准", custom: "自定义", multiplier: "自定义正数倍率",
      engineAuto: "自动选择", engineCloud: "云端缓存计费", engineLocal: "纯本地", guardAuto: "自动（GPT-6.2+ / Responses / 带签名的 thinking）", guardOn: "强制开启", guardOff: "关闭",
    });
    const en = dictionary("en", {
      capTitle: "Shared archive capacity", capCurrent: "Effective", capDefault: "Built-in default", capEnv: "Environment", capOverride: "Saved override", notSet: "Not set", capRefresh: "Refresh", capLoading: "Loading…", capFailed: "Unable to read capacity. Try refreshing.",
      upstreamSectionTag: "Upstream Live Compact settings (v1.3.1)",
      forkDividerBadge: "▼ Personal SQLite Fork Extensions (Isolated From Upstream Above) ▼",
      forkTitle: "Personal Fork Extensions · Live Compact SQLite",
      forkTag: "Fork-only · Not upstream",
      forkSubtitle: "Personal enhancements default to off. Reload mounted presets after saving. Disabling compression affects new writes only.",
      forkStorageTitle: "SQLite shared archive storage",
      forkOptTitle: "Opt-in enhancements (reversible to upstream)",
      precisePreviewShort: "Precise preview",
      preciseQueryShort: "Anchored query",
      latest: "latest", "paper-v1": "paper-v1", experimental: "experimental",
      loaded: "🟢 Live Compact v1.3.1 loaded",
      currentMode: "Current mode preview", modeHybrid: "3-layer fusion mode (ingress archival + local cuts + stage folding)", modePenro: "Pure Penro Loop mode (ingress archival + stage folding)", modeIngress: "Ingress-only mode", modeCustom: "Custom mode",
      appendReady: "GPT-6.2+ append-only ready", appendOn: "GPT-6.2+ append-only forced on", appendOff: "GPT-6.2+ append-only disabled", preSlim: "Official summary path: auto pre-slim enabled",
      previewHint: "Reload presets after saving. Existing sessions may still use their previous settings.", reviewHint: "Review compaction statistics:",
      localCutScenario: "Default true suits UI/test loops, with trimming starting at 20K tokens by default. Set false to retain more context for architectural refactors and long investigations.",
      takeoverPresets: "Take over official presets", takeoverHint: "Enter true, false, or a nonempty list of preset IDs such as [\"standard\"]. Leave blank to inherit.",
      takeoverInvalid: "Enter true, false, or a nonempty JSON array of nonempty preset IDs; leave blank to clear the override.",
      basic: "Common", advanced: "Advanced",
      archive: "Ingress and stage folding", limits: "Cut limits and cooldown", summary: "Compaction and retries",
      draftLabel: "Unsaved changes", badInput: "Check highlighted fields", policy: "Configuration preview", localShort: "Local cuts", ingressShort: "Ingress", foldShort: "Stage folding",
      entryCount: "settings", savedValue: "Saved", pendingValue: "Pending", inheritShort: "Inherited",
      groupError: "Invalid value", moreInfo: "View policy and review command",
      save: "Save", saving: "Saving…",
      integerInvalid: "Enter a safe whole number of at least {min}; leave blank to clear the override.", ratioInvalid: "Enter a number greater than 0 and less than 1; leave blank to clear the override.",
      selectionInvalid: "Choose a valid option; a custom multiplier must be a finite number greater than 0.",
      unavailable: "Configuration is not writable", saveFailed: "Save failed; your edits have been kept.",
      overridden: "Overridden", reset: "Restore inheritance", unavailableHost: "The host does not serve this namespace",
      inherit: "Inherit (effective default: {value})", forceTrue: "On", forceFalse: "Off",
      auto: "Auto", cloud: "Cloud", local: "Local", on: "On", off: "Off", light: "Light", standard: "Standard", custom: "Custom", multiplier: "Custom positive multiplier",
      engineAuto: "Auto routing", engineCloud: "Cloud cache billing", engineLocal: "Purely local", guardAuto: "Auto (GPT-6.2+ / Responses / signed thinking)", guardOn: "Force on", guardOff: "Off",
    });

    // This sheet is limited to the plugin's own controls in both settings slots.
    const styles = `
      .lc-settings {
        --line: color-mix(in srgb, currentColor 15%, transparent);
        --soft: color-mix(in srgb, currentColor 4%, transparent);
        font: inherit; line-height: 1.55; min-width: 0; color: inherit;
        container: livecompact / inline-size; overflow-wrap: anywhere;
        --accent: color-mix(in srgb, currentColor 40%, #528aff);
        --active: color-mix(in srgb, currentColor 35%, #16a37c);
        --warning: color-mix(in srgb, currentColor 38%, #e88d17);
        --error: color-mix(in srgb, currentColor 38%, #ef4657);
      }
      .lc-settings *, .lc-settings *::before { box-sizing: border-box }
      .lc-settings .lc-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px }
      .lc-settings .lc-box { padding: 15px 17px; background: var(--soft); border: 1px solid var(--line); border-radius: 12px }
      .lc-settings .lc-split { justify-content: space-between }
      .lc-settings .lc-pills { display: flex; gap: 6px; flex-wrap: wrap; margin: 11px 0 }
      .lc-settings .lc-pill { border: 1px solid var(--line); padding: 2px 9px; border-radius: 20px; font-size: .88em; font-weight: 500 }
      .lc-settings .lc-pill[data-on="true"] { border-color: color-mix(in srgb, var(--active) 30%, transparent); background: color-mix(in srgb, var(--active) 10%, transparent) }
      .lc-settings .lc-ok { color: var(--active) }
      .lc-settings .lc-pending { color: var(--warning); font-weight: 600 }
      .lc-settings .lc-error, .lc-settings .lc-hint.lc-error { color: var(--error); font-weight: 600 }
      .lc-settings .lc-change { font-size: .88em; color: var(--warning); margin-top: 4px }
      .lc-settings .lc-hint { display: block; margin: 4px 0 0; font-size: .9em; color: color-mix(in srgb, currentColor 80%, transparent) }
      .lc-settings .lc-more { margin-top: 8px; font-size: .9em }
      .lc-settings summary { cursor: pointer; list-style: none }
      .lc-settings summary::-webkit-details-marker { display: none }
      .lc-settings summary::before { content: ""; width: 7px; height: 7px; display: inline-block; flex: 0 0 7px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); margin: 0 9px 2px 2px; opacity: .75 }
      .lc-settings details[open] > summary::before { transform: rotate(45deg); margin-bottom: 4px }
      .lc-settings .lc-more summary, .lc-settings .lc-link { color: var(--accent) }
      .lc-settings .lc-more div { margin: 5px 0; overflow-wrap: anywhere }
      .lc-settings .lc-row { display: grid; grid-template-columns: minmax(0,1fr) minmax(240px,39%); gap: 5px 20px; align-items: center; padding: 9px 0 }
      .lc-settings .lc-row > * { min-width: 0 }
      .lc-settings .lc-title { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 9px; font-weight: 550 }
      .lc-settings .lc-row select, .lc-settings .lc-row input {
        width: 100%; min-width: 0; font: inherit; color: inherit; padding: 7px 9px;
        background: var(--soft); border: 1px solid var(--line); border-radius: 7px; text-overflow: ellipsis;
      }
      .lc-settings .lc-row select { cursor: pointer }
      .lc-settings .lc-row option { background: Canvas; color: CanvasText }
      .lc-settings .lc-row [aria-invalid="true"] { border-color: var(--error) }
      .lc-settings :is(select,input,summary,button):focus-visible { outline: 2px solid var(--accent); outline-offset: 3px }
      .lc-settings :disabled { opacity: .58; cursor: not-allowed }
      .lc-settings .lc-link { padding: 2px; background: none; border: 0; font: inherit; font-size: .87em; cursor: pointer }
      .lc-settings .lc-link:hover { text-decoration: underline }
      .lc-settings .lc-count { margin-inline-start: auto; font-size: .86em; font-weight: 400; opacity: .8 }
      .lc-settings .lc-group { border: 1px solid var(--line); border-radius: 10px; padding: 0 14px }
      .lc-settings .lc-group > summary { padding: 12px 0; display: flex; align-items: center; flex-wrap: wrap; gap: 3px 6px; font-weight: 600 }
      .lc-settings .lc-group[open] > summary { border-bottom: 1px solid var(--line); margin-bottom: 9px }
      .lc-settings .lc-group[open] { padding-bottom: 12px }
      .lc-settings .lc-fields { display: grid; gap: 12px; min-width: 0; grid-template-columns: repeat(2,minmax(0,1fr)) }
      .lc-settings .lc-fields > * { min-width: 0 }
      .lc-settings .lc-fields > .lc-settings { grid-column: 1/-1 }
      .lc-settings .lc-fields .lc-row { grid-column: 1/-1; padding: 3px 0 }
      .lc-settings .lc-thresholds { grid-template-columns: repeat(3,minmax(0,1fr)); gap: 16px }
      .lc-settings .lc-origin-bar { display: inline-flex; align-items: center; gap: 6px; margin: 10px 0 2px; padding: 3px 10px; border-radius: 999px; font-size: .84em; font-weight: 600; opacity: .82; background: var(--soft); border: 1px solid var(--line) }
      .lc-settings .lc-fork-divider { display: flex; align-items: center; gap: 14px; margin: 36px 0 20px; padding: 10px 0 }
      .lc-settings .lc-fork-divider::before, .lc-settings .lc-fork-divider::after { content: ""; flex: 1 1 0; height: 4px; border-radius: 999px; background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 75%, transparent)) }
      .lc-settings .lc-fork-divider::after { background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 75%, transparent), transparent) }
      .lc-settings .lc-fork-divider-badge { padding: 7px 18px; border-radius: 999px; font-size: .92em; font-weight: 700; letter-spacing: .03em; color: var(--accent); border: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); background: color-mix(in srgb, var(--accent) 12%, transparent); text-align: center }
      .lc-settings .lc-fork-zone { display: grid; gap: 14px; padding: 20px 22px; border-radius: 16px; border: 2px solid color-mix(in srgb, var(--accent) 42%, transparent); border-inline-start: 6px solid var(--accent); background: color-mix(in srgb, var(--accent) 6%, transparent) }
      .lc-settings .lc-fork-head { display: grid; gap: 6px; padding-bottom: 12px; border-bottom: 1px solid color-mix(in srgb, var(--accent) 25%, transparent) }
      .lc-settings .lc-fork-title { margin: 0; font-size: 1.12em; font-weight: 700 }
      .lc-settings .lc-fork-tag { padding: 2px 10px; border-radius: 999px; font-size: .82em; font-weight: 600; color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent); background: color-mix(in srgb, var(--accent) 12%, transparent) }
      .lc-settings .lc-fork-sub { margin: 4px 0 0; font-size: .95em; font-weight: 650; opacity: .92 }
      .lc-settings .lc-fork-subsep { border: 0; border-top: 1px dashed color-mix(in srgb, var(--accent) 32%, transparent); margin: 4px 0 }
      @container livecompact (max-width: 600px) {
        .lc-settings .lc-row, .lc-settings .lc-fields { grid-template-columns: minmax(0,1fr); gap: 9px }
        .lc-settings .lc-box { padding: 12px }
        .lc-settings .lc-fork-zone { padding: 14px }
        .lc-settings .lc-fork-divider { gap: 8px; margin: 28px 0 16px }
        .lc-settings .lc-row { padding: 10px 0 }
      }
    `;

    function SettingsSelectField(props) {
      const raw = props.text.trim();
      const custom = props.custom && (raw.startsWith("custom:") || (raw !== "" && Number.isFinite(Number(raw))));
      const value = !props.overridden && !props.invalid ? "" : custom ? "custom" : raw;
      const customText = raw.startsWith("custom:") ? raw.slice(7) : custom ? raw : "";
      const hintId = props.id + "-hint";
      const changeId = props.id + "-change";
      const describedBy = props.changeText ? hintId + " " + changeId : hintId;
      const change = (event) => {
        const next = event.target.value;
        if (!next) props.onReset();
        else props.onEdit(next === "custom" ? "custom:" + customText : next);
      };
      return h("div", { className: "lc-settings" },
        h("div", { className: "lc-row" },
          h("div", null,
            h("div", { className: "lc-title" },
              h("label", { htmlFor: props.id }, props.label),
              props.overridden && h("span", { className: "lc-pill", "data-overridden": true }, props.overriddenLabel),
              props.overridden && h("button", { type: "button", className: "lc-link", disabled: props.disabled,
                "aria-label": props.resetLabel + " · " + props.label, onClick: props.onReset }, props.resetLabel)),
            h("p", { id: hintId, className: props.invalid ? "lc-error lc-hint" : "lc-hint", role: props.invalid ? "alert" : undefined },
              props.invalid ? props.invalidLabel : props.hint),
            props.changeText && h("div", { id: changeId, className: "lc-change", role: "status" }, props.changeText)),
          h("div", { style: { display: "grid", gap: 6, minWidth: 0 } },
            h("select", { id: props.id, value, disabled: props.disabled, "aria-invalid": props.invalid,
              "aria-describedby": describedBy, onChange: change },
              props.options.map((option) => h("option", { key: option.value, value: option.value }, option.label))),
            value === "custom" && h("input", {
              id: props.id + "-custom", type: "number", min: 0, step: "any", value: customText, disabled: props.disabled,
              "aria-label": props.customLabel, "aria-invalid": props.invalid, "aria-describedby": describedBy,
              onChange: (event) => props.onEdit("custom:" + event.target.value),
            }))));
    }

    // Compare user overrides, including an explicit value equal to the inherited default.
    function selectionChange(t, state, name) {
      const field = state[name];
      if (!state.dirty || field.invalid) return;
      const saved = state.savedSelections[name];
      const draft = field.overridden ? parseSelection(name, field.text)?.value : undefined;
      if (saved === draft) return;
      function format(value) {
        if (value === undefined) return t("inheritShort") + " (" + format(state.inherited[name]) + ")";
        if (typeof value === "boolean") return t(value ? "on" : "off");
        if (typeof value === "number") return String(value);
        return t(OPTION_LABELS[name]?.[value] ?? value);
      }
      return t("savedValue") + " · " + format(saved) + " → " + t("pendingValue") + " · " + format(draft);
    }

    function CapacityStatus({ t, revision }) {
      const [data, setData] = React.useState(null);
      const [retry, refresh] = React.useState(0);
      React.useEffect(() => {
        const request = new AbortController();
        setData(null);
        fetch("/api/live-compact/capacity", { credentials: "same-origin", cache: "no-store", signal: request.signal })
          .then(response => response.ok ? response.json() : false)
          .then(value => { if (!request.signal.aborted) setData(value || false); })
          .catch(() => { if (!request.signal.aborted) setData(false); });
        return () => request.abort();
      }, [revision, retry]);
      const size = bytes => bytes == null ? t("notSet") : bytes % 1048576 === 0
        ? `${bytes / 1048576} MiB` : `${bytes} B`;
      const source = data?.overrideMiB ? "capOverride" : data?.environmentKey ? "capEnv" : "capDefault";
      return h("div", { className: "lc-settings" },
        h("div", { className: "lc-box" },
          h("div", { className: "lc-line lc-split" }, h("strong", null, t("capTitle")),
            h("button", { type: "button", className: "lc-link", onClick: () => refresh(n => n + 1) }, t("capRefresh"))),
          h("div", { role: "status" }, data ? [
            h("div", { key: "current", className: "lc-line" }, t("capCurrent"),
              h("strong", null, size(data.effectiveBytes)), " · ", t(source)),
            h("div", { key: "values", className: "lc-pills" },
              h("span", null, t("capDefault"), " · ", size(data.defaultBytes)),
              h("span", null, t("capEnv"), " · ", size(data.environmentBytes)),
              h("span", null, t("capOverride"), " · ", data.overrideMiB ? `${data.overrideMiB} MiB` : t("notSet"))),
            data.environmentKey && h("code", { key: "env", style: { overflowWrap: "anywhere" } }, data.environmentKey),
          ] : t(data === null ? "capLoading" : "capFailed"))));
    }

    function SettingsPage(props) {
      const { t } = props;
      const state = props.useLiveCompact((snapshot) => snapshot);
      if (props.view === "summary") return `${t("currentMode")}: ${t(state.preview.mode)}`;
      function renderField(name) {
        const select = Object.hasOwn(SELECT_DEFAULTS, name);
        const options = select ? [
          { value: "", label: t("inherit").replace("{value}", String(state.inherited[name])) },
          ...(Object.hasOwn(BOOLEAN_DEFAULTS, name)
            ? [{ value: "true", label: t("forceTrue") }, { value: "false", label: t("forceFalse") }]
            : [...OPTIONS[name], ...(name === "foldConservatism" ? ["custom"] : [])].map(value => ({ value, label: t(name === "appendOnlyReasoningGuard" && value === "auto" ? "auto" : OPTION_LABELS[name]?.[value] ?? value) }))),
        ] : undefined;
        return h(select ? SettingsSelectField : SettingsValueField, {
          key: name, id: `live-compact-${name}`, label: t(`${name}Label`), hint: t(`${name}Hint`),
          numeric: !select, options, changeText: select ? selectionChange(t, state, name) : undefined,
          custom: name === "foldConservatism", customLabel: t("multiplier"),
          disabled: !state.writable || state.saving,
          overriddenLabel: t("overridden"), resetLabel: t("reset"),
          invalidLabel: name === "activeWorkHysteresis" ? t("activeWorkHysteresisHint") : select ? t("selectionInvalid") : name === "thresholdRatio" ? t("ratioInvalid") : t("integerInvalid").replace("{min}", String(NUMBER_MIN[name])),
          ...state[name],
          onEdit: (text) => props.edit(name, text), onReset: () => props.resetField(name),
        });
      }
      const pill = (label, on) => h("span", { key: label, className: "lc-pill", "data-on": String(on) },
        on && h("span", { className: "lc-ok", "aria-hidden": true }, "✓ "),
        t(label), " · ", t(on ? "on" : "off"));
      const notice = state.saving ? "saving" : state.failed ? "saveFailed" : state.invalid ? "badInput"
        : !state.writable ? "unavailable" : state.dirty ? "draftLabel" : null;
      const advanced = GROUPS.map((group) => {
        const invalid = group.keys.some((name) => state[name].invalid);
        const overrides = group.keys.filter((name) => state[name].overridden).length;
        return h("div", { key: group.id, className: "lc-settings" },
          h("details", { id: "live-compact-group-" + group.id, className: "lc-group" },
            h("summary", null, t(group.id),
              invalid && h("span", { className: "lc-error", role: "alert" }, " · " + t("groupError")),
              h("span", { className: "lc-count" }, group.keys.length, " ", t("entryCount"),
                overrides > 0 && " · " + t("overridden") + " " + overrides)),
            h("div", { className: "lc-fields" }, group.keys.map(renderField))));
      });
      return h(SettingsForm, {
        state,
        labels: { unavailable: t("unavailableHost"), readOnly: t("unavailable"), saveFailed: t("saveFailed"), save: t("save"), saving: t("saving") },
        onSave: props.save, onDiscard: props.discard,
      },
      h("div", { id: "live-compact-status", role: "status", "aria-live": "polite", className: "lc-settings" },
        h("div", { className: "lc-box" },
          h("div", { className: "lc-line lc-split" },
            h("strong", null, t("policy")),
            notice && h("span", { className: state.failed || state.invalid ? "lc-error" : "lc-pending" }, t(notice))),
          h("div", { className: "lc-pills" },
            pill("ingressShort", state.preview.ingress), pill("localShort", state.preview.local), pill("foldShort", state.preview.fold)),
          h("small", { className: "lc-hint" }, t("previewHint")),
          h("details", { className: "lc-more" },
            h("summary", null, t("moreInfo")),
            h("div", null, t("loaded")),
            h("div", null, t("currentMode") + ": " + t(state.preview.mode)),
            h("div", null, t("engineModeLabel") + ": " + t(OPTION_LABELS.engineMode[state.preview.engineMode])),
            h("div", null, t(state.preview.appendOnlyReasoningGuard === "off" ? "appendOff" : state.preview.appendOnlyReasoningGuard === "on" ? "appendOn" : "appendReady"),
              " · ", t("appendOnlyReasoningGuardLabel") + ": " + t(OPTION_LABELS.appendOnlyReasoningGuard[state.preview.appendOnlyReasoningGuard])),
            h("div", null, t("preSlim")),
            h("div", null, t("reviewHint"), " ", h("code", null, "npx dsh-live-compact stats --review"))))),
      h("style", null, styles),
      h("div", { id: "live-compact-upstream-header", className: "lc-settings" },
        h("span", { className: "lc-origin-bar" }, t("upstreamSectionTag"))),
      h("h4", { style: { margin: "8px 0 0" } }, t("basic")),
      renderField("engineMode"),
      h(SettingsValueField, {
        id: "live-compact-takeoverPresets", label: t("takeoverPresets"), hint: t("takeoverHint"), numeric: false,
        disabled: !state.writable || state.saving, overriddenLabel: t("overridden"), resetLabel: t("reset"), invalidLabel: t("takeoverInvalid"),
        ...state.takeoverPresets,
        onEdit: (text) => props.edit("takeoverPresets", text), onReset: () => props.resetField("takeoverPresets"),
      }),
      renderField("showStatusPill"),
      renderField("localCut"),
      h("p", { style: { margin: 0, fontSize: ".9em", opacity: .8 } }, t("localCutScenario")),
      h("div", { className: "lc-settings" },
        h("div", { className: "lc-fields lc-thresholds" }, CUT_THRESHOLDS.map(renderField))),
      renderField("appendOnlyReasoningGuard"),
      renderField("firstStepPrefix"),
      h("h4", { style: { margin: "12px 0 0" } }, t("advanced")), ...advanced,
      h("div", { id: "live-compact-fork-divider", role: "separator", "aria-label": t("forkDividerBadge"), className: "lc-settings" },
        h("div", { className: "lc-fork-divider" },
          h("span", { className: "lc-fork-divider-badge" }, t("forkDividerBadge")))),
      h("div", { className: "lc-settings" },
        h("section", { id: "live-compact-fork-section", "aria-labelledby": "live-compact-fork-title", className: "lc-fork-zone" },
          h("div", { className: "lc-fork-head" },
            h("div", { className: "lc-line lc-split" },
              h("h3", { id: "live-compact-fork-title", className: "lc-fork-title" }, t("forkTitle")),
              h("span", { className: "lc-fork-tag" }, t("forkTag"))),
            h("div", { className: "lc-pills", style: { margin: "4px 0 2px" } },
              pill("precisePreviewShort", state.preview.precisePreview),
              pill("preciseQueryShort", state.preview.preciseQuery)),
            h("p", { className: "lc-hint", style: { margin: 0 } }, t("forkSubtitle"))),
          h("h4", { className: "lc-fork-sub" }, t("forkStorageTitle")),
          h(CapacityStatus, { t, revision: state.capacityRevision }),
          renderField("shadowMaxMiB"),
          renderField("sqliteZstd"),
          renderField("sqliteReclaim"),
          h("hr", { className: "lc-fork-subsep" }),
          h("h4", { className: "lc-fork-sub" }, t("forkOptTitle")),
          renderField("precisePreview"),
          renderField("preciseQuery"),
          renderField("mixedPreview"),
          renderField("extendedReads"),
          renderField("multiDiagnostics"),
          renderField("queryDetails"),
          renderField("adaptivePreview"))));
    }

    return {
      inject: ["slots", "locale", "configForms"],
      apply(ctx) {
        const t = ctx.locale.bind("liveCompact");
        ctx.effect(() => ctx.locale.register("liveCompact", { zh, en }), "live-compact: settings dictionary");
        const scope = ctx.configForms.get(NS);
        registerLiveCompactPill(ctx, require, scope);
        const names = KEYS;
        const specs = [PRESET_FIELD, ...names.map(name => Object.hasOwn(SELECT_DEFAULTS, name) ? selectionField(scope, name) : numberField(name))];
        const model = new SettingsFormModel(scope, specs);
        const store = model.bind(() => {
          const fields = Object.fromEntries(names.map(name => [name, model.field(name)]));
          const snapshot = scope.getSnapshot();
          const inherited = Object.fromEntries(Object.entries(SELECT_DEFAULTS).map(([name, fallback]) => [name, snapshot.base?.[name] ?? fallback]));
          const effective = (name) => fields[name].overridden && !fields[name].invalid ? parseSelection(name, fields[name].text)?.value ?? inherited[name] : inherited[name];
          const local = effective("localCut"), ingress = effective("ingressOffload"), fold = effective("stageFold");
          const mode = local && ingress && fold ? "modeHybrid" : !local && ingress && fold ? "modePenro" : !local && ingress && !fold ? "modeIngress" : "modeCustom";
          const savedSelections = Object.fromEntries(Object.keys(SELECT_DEFAULTS).map(name => [name, snapshot.user?.[name]]));
          return { ...model.shell(), ...fields, takeoverPresets: model.field("takeoverPresets"), inherited, savedSelections,
            capacityRevision: snapshot.revision,
            preview: { mode, local, ingress, fold, engineMode: effective("engineMode"), appendOnlyReasoningGuard: effective("appendOnlyReasoningGuard"),
              precisePreview: effective("precisePreview"), preciseQuery: effective("preciseQuery") } };
        });
        ctx.effect(() => () => model.dispose(), "live-compact: form subscription");
        // Register independently so hosts without a bundle slot keep the component page.
        for (const [name, key] of [
          ["plugins.row.config", "dsh-live-compact#" + NS],
          ["plugins.bundle.config", "dsh-live-compact"],
        ]) {
          ctx.effect(() => ctx.configForms.whileServed([NS], () =>
            ctx.slots.inject(name, () => ctx.slots.register({
              name, key, locale: "liveCompact",
              inject: () => ({ hooks: { liveCompact: store }, ...model.actions() }),
            }, SettingsPage))), "live-compact: " + name);
        }
      },
    };
  },
});
