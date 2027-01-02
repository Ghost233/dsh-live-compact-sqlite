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
      function firstStepRate(read, input) {
        if (read === 0) return "0%";
        if (read === input) return "100%";
        // Reserve the endpoints for exact misses and full hits.
        const tenths = Math.round(read / input * 1000);
        return tenths === 0 ? "<0.1%" : tenths === 1000 ? ">99.9%" : (tenths / 10).toFixed(1) + "%";
      }
      const policy = (value) => finite(value) ? String(Number(value.toFixed(3))) : "—";
      const sameStatus = (status, id) => status && typeof status === "object" && status.sessionId === id;
      const zh = {
        title: "会话压缩", open: "查看压缩统计与设置",
        current: "当前用量", peak: "峰值", saved: "预计节省", window: "上下文窗口", hit: "缓存命中率", shortHit: "命中",
        cache: "缓存读取 / 统计输入", since: "本次接管以来", layer: "处理层", times: "次数",
        optimization: "前缀缓存优化", initialStep: "会话首步", nativeStep: "最近大压缩后首步", initialOrder: "创建会话时", stableParts: "当前前置内容",
        adopted: "压缩后已接管", firstOrdered: "首轮已前置", waiting: "等待大压缩", guarded: "保留原序",
        unchanged: "未找到稳定内容", resume: "待下次请求", history: "历史记录", pausedPrefix: "已暂停",
        firstOrderedHelp: "下次原生大压缩后会再次核对共享内容。",
        waitingHelp: "保留现有顺序，下次原生大压缩后自动尝试接管。",
        guardedHelp: "当前请求需要保留原序，未移动大压缩后的内容。",
        reorderedGuard: "本次已前置", lastParts: "本次前置内容",
        reorderedGuardHelp: "本次请求已前置。回复中发现需要保护的回放信息，后续请求将保留原序。",
        unchangedHelp: "未核实可前置的完整内容，沿用原序，等下次原生大压缩再试。",
        resumeHelp: "已有压缩记录，下次请求时核对可复用的内容。",
        pendingHelp: "大压缩已完成，等待下一次请求核对共享内容。",
        historyHelp: "仅显示已记录的数据，恢复会话后再确认接管状态。",
        pausedPrefixHelp: "会话已停用或暂停压缩，保留原有记录。",
        adoptedHelp: "只调整请求顺序，保留会话原文。", sampleScope: "读数为整次请求的缓存读取量和输入量。",
        prefixCache: "首轮前缀缓存", prefixHit: "首步命中", prefixUnreported: "未上报",
        prefixBefore: "任务前的内容", prefixRules: "工作区指令", prefixSkills: "技能目录", prefixBoth: "工作区指令、技能目录",
        prefixReads: "首步缓存读取 / 输入", prefixScope: "首步完成后按整次请求统计，无法单独衡量前缀收益。",
        childCache: "子代理首轮缓存", child: "子代理", childRate: "合计命中", childReads: "读取 / 输入", childHit: "命中率",
        childScope: "仅合计有读数的直属子代理，按首步输入量加权，不计入本会话累计。",
        childCoverage: "已统计", childInherited: "继承历史", childUnavailable: "无法读取", childPending: "等待首步",
        inheritedHint: "这个子代理继承了已有上下文，不计入独立子代理的首步命中率。",
        fetchList: "展开查看", refreshList: "刷新", reading: "正在读取…", noHistory: "暂时无法读取",
        viewOnly: "只读统计", longHistory: "历史较长，未恢复分层统计。", usageSource: "DSH 累计读取 / 输入",
        prefixPending: "待首步完成", prefixPendingHint: "首步完成后可查看任务前的内容和缓存统计。",
        prefixAbsent: "未前置", prefixAbsentHint: "首个任务前没有工作区指令或技能目录。",
        prefixUnknown: "无法确认", prefixUnknownHint: "首步记录不足或此会话不适用，无法确认前置情况。",
        prefixInactive: "当前预设未启用", prefixInactiveHint: "当前预设未开启前缀缓存优化。请检查预设覆盖，保存后重新加载预设。已有首步记录不会改变。",
        prefixMissing: "未收到统计", prefixMissingHint: "当前服务未返回首步统计。更新插件后，请完全退出 DSH 再打开。",
        cold: "待恢复", restoring: "正在恢复统计",
        coldHint: "当前只显示历史会话。发送消息后可查看累计统计和调整压缩设置。",
        restoringHint: "正在恢复累计统计，可以继续发送消息。",
        childHistory: "子代理统计", childViewOnly: "只读统计",
        hostCache: "累计缓存命中率", hostUsage: "DSH 累计用量",
        hostHint: "当前仅显示这个子代理的 DSH 统计。压缩明细可用后会自动显示。",
        continuable: "可继续", singleTask: "单次任务",
        sessionTotals: "本会话累计",
        usableWindow: "可用窗口", billingRegime: "计费类型", foldCalls: "折叠调用次数",
        local: "本地", flat: "包月", known_cloud: "按量计费", unlisted_cloud: "未列价云模型",
        breakdown: "处理次数", offloads: "入站归档", cuts: "本地小切", folds: "阶段折叠", native: "原生压缩",
        afterCompact: "最近压缩后首步", nextWaiting: "等待回复", nextUnknown: "未上报",
        nextHint: "最近一次原生压缩后首个完成请求的缓存读取和输入，不含摘要请求或本地小切。",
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
        optimization: "Prefix cache", initialStep: "First step", nativeStep: "After compaction", initialOrder: "At session start", stableParts: "Current prefix",
        adopted: "Prefix reordered", firstOrdered: "First step reordered", waiting: "Awaiting compaction",
        guarded: "Order protected", unchanged: "Original order", resume: "Awaiting request",
        history: "History", pausedPrefix: "Paused",
        firstOrderedHelp: "Shared content will be checked again after the next native compaction.",
        waitingHelp: "Keep the current order. This session can switch automatically after the next native compaction.",
        guardedHelp: "This request requires the original message order after compaction.",
        reorderedGuard: "Reordered", lastParts: "Last prefix",
        reorderedGuardHelp: "This request was reordered. The reply revealed protected replay data, so later requests will keep the original order.",
        unchangedHelp: "No shared block could be verified. Check again after the next native compaction.",
        resumeHelp: "The next request will check what can be reused.",
        pendingHelp: "Compaction finished. Shared content will be checked on the next request.",
        historyHelp: "Recorded usage only. Resume this session to check its current status.",
        pausedPrefixHelp: "This session is disabled or paused. Earlier readings are preserved.",
        adoptedHelp: "Only the request order changes. History stays intact.", sampleScope: "Reads and input cover the entire request.",
        prefixCache: "First-step prefix cache", prefixHit: "Hit rate", prefixUnreported: "Not reported",
        prefixBefore: "Before the task", prefixRules: "Workspace instructions", prefixSkills: "Skill catalog",
        prefixBoth: "Workspace instructions and skill catalog", prefixReads: "First-step cache reads / input",
        prefixScope: "Reads cover the entire completed request in step one. The gain from reordering alone is unknown.",
        childCache: "Subagent first steps", child: "Subagent", childRate: "Combined", childReads: "Reads / input", childHit: "Hit rate",
        childScope: "Weighted by first-step input. Only direct subagents with readings count. These reads stay separate from session totals.",
        childCoverage: "Measured", childInherited: "Inherited", childUnavailable: "Unavailable", childPending: "Pending",
        inheritedHint: "This subagent inherited context. Its first step is excluded from the independent subagent hit rate.",
        fetchList: "Show details", refreshList: "Refresh", reading: "Loading…", noHistory: "Temporarily unavailable",
        viewOnly: "Read-only statistics", longHistory: "History too long to restore layer totals.", usageSource: "DSH reads / total input",
        prefixPending: "Pending", prefixPendingHint: "Prefix and cache details will appear when the first step finishes.",
        prefixAbsent: "Not observed", prefixAbsentHint: "Neither workspace instructions nor a skill catalog preceded the first task.",
        prefixUnknown: "Unknown", prefixUnknownHint: "The first-step record is incomplete or this session is ineligible.",
        prefixInactive: "Off in this preset", prefixInactiveHint: "Prefix cache optimization is off in this preset. Check overrides and reload the preset after saving. Existing first steps do not change.",
        prefixMissing: "No data received", prefixMissingHint: "The service returned no first-step stats. After updating the plugin, fully quit DSH and reopen it.",
        cold: "Stored session", restoring: "Restoring statistics",
        coldHint: "This session is in history view. Send a message to load its totals and compression controls.",
        restoringHint: "Restoring session totals. You can keep sending messages.",
        childHistory: "Subagent statistics", childViewOnly: "Read-only statistics",
        hostCache: "Total cache hit rate", hostUsage: "DSH usage",
        hostHint: "Only this subagent’s DSH statistics are available. Compression details will appear when available.",
        continuable: "Continuable", singleTask: "One-shot",
        sessionTotals: "Session total",
        usableWindow: "Usable window", billingRegime: "Billing", foldCalls: "Fold calls",
        local: "Local", flat: "Flat rate", known_cloud: "Metered", unlisted_cloud: "Unlisted cloud",
        breakdown: "Operations", offloads: "Offloads", cuts: "Local cuts", folds: "Stage folds", native: "Native compactions",
        afterCompact: "First step after compaction", nextWaiting: "Pending", nextUnknown: "Not reported",
        nextHint: "Cache reads and input for the first completed request after the last native compaction. Excludes the summary request and local cuts.",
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
      // DSH exposes disjoint input buckets. Never use cumulative usage to
      // infer individual steps, compaction counts or savings.
      function hostReading(usage) {
        const parts = [usage?.uncachedInputTokens, usage?.cacheReadTokens, usage?.cacheWriteTokens];
        if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
        const input = parts[0] + parts[1] + parts[2];
        if (!Number.isSafeInteger(input) || !input) return null;
        const read = parts[1], tenths = Math.round(1000 * read / input);
        const rate = read > 0 && !tenths ? "<0.1%" : read < input && tenths === 1000 ? ">99.9%" : tenths / 10 + "%";
        return { read, input, rate };
      }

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
        .lc-dock-panel[data-lc-child] {
          background-color: var(--dsw-alias-bg-base, Canvas);
          background-image: linear-gradient(var(--dsw-specific-menu, transparent), var(--dsw-specific-menu, transparent));
          backdrop-filter: none;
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
        .lc-dock-panel .lc-counts thead th { overflow-wrap: break-word; text-wrap: balance }
        .lc-dock-panel .lc-counts td { color: var(--lc-fg); padding-left: 6px }
        .lc-dock-panel .lc-dot { display: inline-block; vertical-align: 1px; margin-right: 6px; width: 7px; height: 7px; border-radius: 50% }
        .lc-dock-panel .lc-confirm { padding: 10px; border-radius: 8px; background: var(--dsw-alias-interactive-bg-hover) }
        .lc-dock-panel .lc-confirm .lc-row { margin-top: 8px }
        .lc-dock-panel .lc-confirm button:first-child { color: var(--dsw-alias-state-warn-primary, var(--lc-fg)) }
        .lc-dock-panel .lc-controls { display: flow-root; margin-top: 8px }
        .lc-dock-panel .lc-actions { display: contents }
        .lc-dock-panel .lc-actions > button:not(:last-child) { display: flex; margin-bottom: 4px }
        .lc-dock-panel .lc-actions > button:last-child { float: inline-end; margin-inline-start: 4px }
        .lc-dock-panel .lc-controls summary { box-sizing: border-box; width: fit-content }
        @media (max-width: 280px) {
          .lc-dock-panel .lc-actions button, .lc-dock-panel .lc-controls summary { padding-inline: 3px; gap: 2px }
          .lc-dock-panel .lc-actions svg { display: none !important }
        }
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
        .lc-dock-panel .lc-cache-sections summary, .lc-dock-panel .lc-cache-sections .lc-row { flex-wrap: wrap; gap: 0 8px }
        .lc-dock-panel .lc-cache-sections summary { padding-inline-end: 0 }
        .lc-dock-panel .lc-cache-sections summary > span:first-child { display: inline-flex; align-items: center; gap: 4px }
        .lc-dock-panel .lc-cache-sections .lc-value { margin-inline-start: auto }
        .lc-dock-panel .lc-cache-sections .lc-muted { text-wrap: pretty }
        .lc-dock-panel .lc-prefix-state { display: inline-flex; gap: 5px; align-items: center }
        .lc-dock-panel .lc-prefix-state::before { content: ""; width: 6px; height: 6px; flex: none;
          border-radius: 50%; background: var(--lc-muted) }
        .lc-dock-panel .lc-prefix-state[data-active=true]::before { background: var(--lc-accent) }
        .lc-dock-panel .lc-prefix-samples { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
          padding: 8px 0; border-radius: 8px; margin: 4px 0 6px; background: var(--dsw-alias-interactive-bg-hover) }
        .lc-dock-panel .lc-prefix-samples > div { display: grid; align-content: start; gap: 1px;
          grid-row: span 3; grid-template-rows: subgrid; padding-inline: clamp(6px, 50% - 4.1em, 10px) }
        .lc-dock-panel .lc-prefix-samples > div > span { text-wrap: balance }
        .lc-dock-panel .lc-prefix-samples > div + div { border-inline-start: 1px solid var(--lc-line) }
        .lc-dock-panel .lc-prefix-samples strong { color: var(--lc-fg); font-size: 14px; font-weight: 600; line-height: 21px }
        .lc-dock-panel .lc-prefix-samples small { font: inherit; font-size: 11px }
        .lc-dock-panel .lc-prefix-note { margin-top: 5px }
        .lc-dock-panel .lc-children-scroll { max-height: 168px; overflow: auto; overscroll-behavior: contain }
        .lc-dock-panel .lc-children table { table-layout: fixed; margin: 0 }
        .lc-dock-panel .lc-children th:first-child { width: 35%; word-break: break-word }
        .lc-dock-panel .lc-children thead th:last-child { width: 22% }
        .lc-dock-panel .lc-children tbody tr + tr > * { border-top: .5px solid var(--lc-line) }
        .lc-dock-panel .lc-children .lc-muted { margin-top: 6px }
        .lc-dock-panel .lc-cache-sections details[open] { padding-bottom: 6px }
        .lc-dock-panel .lc-cache-sections details + details { border-top: .5px solid var(--lc-line) }
        .lc-dock-panel .lc-refresh { padding-inline: 6px; color: var(--lc-accent) }
        .lc-dock-panel details[open] summary { margin-bottom: 6px }
        .lc-dock-panel details[open] summary svg { transform: rotate(90deg) }
        .lc-dock-panel [role=alert] { color: var(--dsw-alias-state-error-primary); margin-top: 8px }
        .lc-dock-panel :focus-visible, .lc-dock-trigger:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: 1px }
        @media (pointer: coarse) { .lc-dock-panel button, .lc-dock-panel summary { min-height: 34px } }
      `;

      function compactCache(receipt, t, row) {
        if (!receipt) return null;
        const sample = receipt.state === "observed" && reading(receipt);
        const label = sample ? sample.rate : t(receipt.state === "pending" ? "nextWaiting" : "nextUnknown");
        return h("details", { className: "lc-after-compact" },
          h("summary", null, icon("M9 6l6 6-6 6", 12), t("afterCompact"),
            h("span", { className: "lc-value", style: { marginInlineStart: "auto" } }, label)),
          sample && row(t("cache"), sample.pair),
          h("div", { className: "lc-muted lc-policy-hint" }, t("nextHint")));
      }

      function bar(value, color) {
        if (!finite(value)) return null;
        return h("div", { className: "lc-track", "aria-hidden": true },
          h("span", { style: { width: Math.min(value, 1) * 100 + "%", backgroundColor: color } }));
      }

      function reading(sample) {
        const { cacheReadTokens: read, measuredPromptTokens: input } = sample ?? {};
        if (!Number.isSafeInteger(read) || !Number.isSafeInteger(input) || input <= 0 || read < 0 || read > input) return null;
        return { read, input, rate: firstStepRate(read, input),
          pair: read.toLocaleString("en-US") + " / " + input.toLocaleString("en-US") };
      }

      function prefixOverview(data, prefix, t, row, expansion) {
        const info = data.prefixOptimization;
        const first = prefix?.state, next = data.afterCompact;
        const ordered = first === "observed" && (prefix.instructions === true || prefix.skills === true);
        // A route guard applies to post-compaction ordering. A legacy backend may
        // already report it on a fresh session that demonstrably reordered step 1.
        const reorderedGuard = info.state === "guarded" && info.lastReordered === true;
        const initialGuard = info.state === "guarded" && !reorderedGuard && !next && data.nativeCompactions === 0;
        const known = !initialGuard && ["adopted", "guarded", "unchanged", "resume", "waiting", "history"].includes(info.state);
        const status = data.readOnly ? "history" : data.enabled === false || data.frozen || info.state === "paused"
          ? "pausedPrefix" : reorderedGuard ? "reorderedGuard" : known ? info.state : info.state === "pending" ? "pending" : ordered
            ? "firstOrdered" : first === "pending" ? "prefixPending" : "waiting";
        const active = status === "adopted" || status === "firstOrdered";
        const hasParts = value => value?.instructions === true || value?.skills === true;
        const parts = value => t(value.instructions === true ?
          value.skills === true ? "prefixBoth" : "prefixRules" : "prefixSkills");
        const firstLabel = ordered ? parts(prefix) : t(first === "absent" ? "prefixAbsent" :
          first === "inherited" ? "childInherited" : first === "pending" ? "prefixPending" : "prefixUnknown");
        const initial = ordered ? reading(prefix) : first === "absent" && reading(info.firstUsage);
        const after = next?.state === "observed" && reading(next);
        const tile = (name, sample, empty) => h("div", null,
          h("span", null, t(name)), h("strong", null, sample ? sample.rate : empty),
          sample && h("small", { title: t("cache"), "aria-label": t("cache") + " " + sample.pair }, sample.pair));
        const hint = status === "prefixPending" ? "prefixPendingHint" : status + "Help";
        return h("details", { className: "lc-prefix-cache", ...expansion },
          h("summary", null, h("span", null, icon("M9 6l6 6-6 6", 12), t("optimization")),
            h("span", { className: "lc-value lc-prefix-state", "data-active": active },
              t(status === "pending" ? "resume" : status))),
          row(t("initialOrder"), firstLabel),
          status === "adopted" && hasParts(info) && row(t("stableParts"), parts(info)),
          status === "reorderedGuard" && hasParts(info) && row(t("lastParts"), parts(info)),
          h("div", { className: "lc-prefix-samples" },
            tile("initialStep", initial, first === "pending" ? t("nextWaiting") :
              ordered || first === "absent" ? t("nextUnknown") : "—"),
            tile("nativeStep", after, !next ? "—" : t(next.state === "pending" ? "nextWaiting" : "nextUnknown"))),
          h("div", { className: "lc-muted lc-prefix-note" }, t(hint),
            (initial || after) && " " + t("sampleScope")));
      }

      function firstStepCache(prefix, enabled, t, row, expansion) {
        const disclosure = (label, ...body) => h("details", { className: "lc-prefix-cache", ...expansion },
          h("summary", null, h("span", null, icon("M9 6l6 6-6 6", 12), t("prefixCache")),
            h("span", { className: "lc-value" }, label)), ...body);
        const { state, instructions, skills } = prefix ?? {};
        if (state === "inherited") return disclosure(t("childInherited"),
          h("div", { className: "lc-muted lc-policy-hint" }, t("inheritedHint")));
        const observed = state === "observed" && (instructions === true || skills === true);
        const sample = reading(prefix);
        const before = instructions === true ? (skills === true ? "prefixBoth" : "prefixRules") : "prefixSkills";
        const status = !prefix ? (enabled === false ? "prefixInactive" : "prefixMissing") :
          state === "pending" ? "prefixPending" : state === "absent" ? "prefixAbsent" : "prefixUnknown";
        const label = !observed ? t(status) : sample ? t("prefixHit") + " " + sample.rate : t("prefixUnreported");
        return disclosure(label,
          observed && row(t("prefixBefore"), t(before)),
          observed && row(t("prefixReads"), sample?.pair ?? "—"),
          observed && enabled === false && h("div", { className: "lc-muted lc-policy-hint" }, t("prefixInactiveHint")),
          h("div", { className: "lc-muted lc-policy-hint" }, t(observed ? "prefixScope" : status + "Hint")));
      }

      function childCache(data, t, row, list) {
        if (!Number.isSafeInteger(data.childCount) || data.childCount <= 0) return null;
        const title = t("childCache") + " · " + data.childCount;
        const group = (label, ...body) => h("details", { className: "lc-children", onToggle: list.toggle },
          h("summary", null, h("span", null, icon("M9 6l6 6-6 6", 12), title),
            h("span", { className: "lc-value" }, label)), ...body);
        if (!list.open) return group(t("fetchList"));
        if (!list.result) return group(t("reading"));
        const refresh = h("button", { type: "button", className: "lc-refresh", onClick: list.refresh }, t("refreshList"));
        const children = list.result.children;
        if (!Array.isArray(children) || children.length !== data.childCount)
          return group(t("noHistory"), refresh);
        let read = 0, input = 0, measured = 0;
        const items = children.map((child, i) => {
          const sample = child?.state === "observed" && (child.instructions === true || child.skills === true) && reading(child);
          if (sample) {
            read += sample.read;
            input += sample.input;
            measured++;
          }
          const status = child?.state === "inherited" ? "childInherited" : child?.state === "pending" ? "childPending" :
            child?.state === "absent" ? "prefixAbsent" : child?.state === "observed" ? "prefixUnreported" : "childUnavailable";
          const name = typeof child?.name === "string" && child.name || t("child") + " " + (i + 1);
          return h("tr", { key: i },
            h("th", { scope: "row" }, h("bdi", null, name)),
            sample ? h("td", null, sample.pair) : h("td", { colSpan: 2 }, t(status)),
            sample && h("td", null, sample.rate));
        });
        const combined = reading({ cacheReadTokens: read, measuredPromptTokens: input });
        return group(combined ? t("childRate") + " " + combined.rate : "—",
          h("div", { className: "lc-children-scroll" }, h("table", { className: "lc-counts", "aria-label": title },
            h("thead", null, h("tr", null, ["child", "childReads", "childHit"].map(key => h("th", { key, scope: "col" }, t(key))))),
            h("tbody", null, items))),
          row(t("childCoverage") + " " + measured + " / " + data.childCount, combined?.pair ?? "—"),
          h("div", { className: "lc-row lc-muted" }, h("span", null, t("childScope")), refresh));
      }

      // Detail reads are user-driven snapshots, separate from the ordinary poll.
      // Failure must never bounce the poll between the header and the full log.
      // Unconsumed response bodies hold their fetch stream (and its shared-memory pipe) open in the page.
      async function discardBody(response) {
        try {
          if (response.body) await response.body.cancel();
          else if (typeof response.text === "function") await response.text();
        } catch { /* An aborted or already-consumed body needs no further cleanup. */ }
      }

      function useInspection(id, selector, revision, deny) {
        const [snapshot, setSnapshot] = useState(null);
        useEffect(() => {
          setSnapshot(null);
          if (!selector) return;
          let active = true;
          const abort = typeof AbortController === "function" ? new AbortController() : null;
          const finish = value => { if (active) setSnapshot({ id, selector, revision, value }); };
          (async () => {
            try {
              const response = await fetch("/api/live-compact/status?sessionId=" + encodeURIComponent(id) + "&details=" + selector, {
                credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" },
                ...(abort && { signal: abort.signal }),
              });
              if (!response.ok || !active) {
                await discardBody(response);
                if (active && (response.status === 401 || response.status === 403)) return deny();
                return finish({});
              }
              const value = await response.json();
              if (!active) return;
              if (sameStatus(value, id) && value.showStatusPill === false) return deny(value);
              finish(sameStatus(value, id) ? value : {});
            } catch { finish({}); }
          })();
          return () => { active = false; abort?.abort(); };
        }, [id, selector, revision, deny]);
        if (selector && snapshot?.id === id && snapshot.selector === selector && snapshot.revision === revision)
          return snapshot.value;
      }

      function savedSetting(key, snapshot = scope?.getSnapshot?.()) {
        const value = snapshot?.value?.[key] ?? snapshot?.user?.[key] ?? snapshot?.base?.[key];
        return key === "firstStepPrefix" && value == null
          ? snapshot?.value?.compactPrefix ?? snapshot?.user?.compactPrefix ?? snapshot?.base?.compactPrefix
          : value;
      }

      function abortRequest(slot) {
        slot.current?.controller?.abort();
        slot.current = null;
      }

      function LiveCompactPill(props) {
        const running = typeof props?.useSession === "function" ? Boolean(props.useSession((s) => s?.running)) : false;
        const address = typeof props?.useSession === "function" ? props.useSession((s) => s?.subagent?.address) : null;
        const selectedId = typeof props?.useSession === "function" ? props.useSession(s => s?.sessionId) : null;
        const identity = typeof props?.useProjection === "function" ? props.useProjection("subagent") : undefined;
        // During a navigation neither an outgoing address nor its pending reply
        // may be used for the incoming composer (including embedded conversations).
        const id = typeof props?.sessionId === "string" && (!selectedId || selectedId === props.sessionId) &&
          (!address?.childSessionId || address.childSessionId === props.sessionId) &&
          address?.parentSessionId !== props.sessionId ? props.sessionId : "";
        const mode = address?.mode ?? identity?.mode;
        const child = mode === "continuable" || mode === "one-shot" || mode === "unknown";
        const oneShot = mode === "one-shot" || mode === "unknown";
        const instance = React.useId?.() ?? "";
        const [seat, setSeat] = useState(null);
        // Read-only subagents replace the composer. DSH keeps the original dock
        // mounted but hidden there. Use only that conversation's own composer seat.
        const anchor = useCallback((node) => {
          const here = node?.closest?.("[data-composer-seat]");
          const owner = here?.closest?.("[data-conversation-session]");
          setSeat(owner?.getAttribute("data-conversation-session") === id ? here : null);
        }, [id]);
        const usage = typeof props?.useProjection === "function" ? props.useProjection("tokenUsage") : undefined;
        const pressure = typeof props?.useProjection === "function" ? props.useProjection("contextPressure") : undefined;
        const usageKey = [usage?.uncachedInputTokens ?? usage?.inputTokens, usage?.outputTokens,
          usage?.cacheReadTokens, usage?.cacheWriteTokens, pressure?.projectedTokens].join(":");
        const [header, setData] = useState(null);
        const [open, setOpen] = useState(false);
        // A completed child can release its Agent before the history snapshot arrives.
        // Keep only the disclosure choice across this gap, never its prior readings.
        const [prefixOpen, setPrefixOpen] = useState(false);
        const [listing, setListing] = useState(false);
        const [revision, refresh] = useState(0);
        const [historyRevision, refreshHistory] = useState(0);
        const currentId = useRef(id), generation = useRef(0);
        const poll = useRef(null), action = useRef(null);
        currentId.current = id;

        const cancelPoll = useCallback(() => {
          ++generation.current;
          abortRequest(poll);
        }, []);

        // A details read can be denied after a poll or an action was dispatched.
        // Retire their replies. Only an explicit handover to another engine
        // keeps the idle ownership probe, exactly as for a hidden header.
        const deny = useCallback((status) => {
          if (currentId.current !== id) return;
          cancelPoll();
          abortRequest(action);
          setBusy(false);
          setOpen(false);
          setData({ sessionId: id, showStatusPill: false, managed: status?.managed });
        }, [id, cancelPoll]);
        const inspect = open && sameStatus(header, id) && header.inspectStored && header.showStatusPill !== false;
        const stored = useInspection(id, inspect ? "history" : "", historyRevision, deny);
        const data = stored?.readOnly ? { ...stored, cold: false,
          activeTokens: pressure?.projectedTokens ?? pressure?.pressureTokens, window: pressure?.contextWindow } :
          inspect && stored ? { ...header, inspectStored: false } : header;
        const restoring = sameStatus(data, id) && data.restoring === true;
        const preview = restoring || (sameStatus(data, id) && data.cold === true);
        const childView = child || data?.subagent === true || data?.storedChild === true;
        const hostOnly = childView && data?.cold === true && !data.inspectStored;
        const restrictChild = childView && mode !== "continuable";
        const denied = useRef(null);
        const hidden = !!sameStatus(data, id) && data.showStatusPill === false;
        const unmanaged = hidden && data.managed === false;
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState("");
        const [position, setPosition] = useState(null);
        const [confirming, setConfirming] = useState(false);
        const [savedPrefix, setSavedPrefix] = useState(savedSetting("firstStepPrefix"));
        useEffect(() => {
          const sync = () => setSavedPrefix(savedSetting("firstStepPrefix"));
          const unsubscribe = scope?.subscribe?.(sync);
          sync();
          return () => unsubscribe?.();
        }, []);
        const showPrefix = !(data?.firstStepPrefixEnabled === false && savedPrefix === false);
        const receipt = data?.firstStepPrefix;
        const prefix = receipt && typeof receipt === "object" && !Array.isArray(receipt) ? receipt : null;
        const showFirst = !preview && showPrefix && (!!prefix || savedPrefix === true || data?.firstStepPrefixEnabled === true);
        const overview = showFirst && data?.firstStepPrefixEnabled === true && !!data?.prefixOptimization;
        const keepFirst = open && !hidden && (showFirst || (inspect && !stored));
        useEffect(() => { if (!keepFirst) setPrefixOpen(false); }, [keepFirst]);
        const canList = open && showPrefix && sameStatus(data, id) && !hidden && data.childCount > 0;
        useEffect(() => { if (!canList) setListing(false); }, [canList]);
        const listed = useInspection(id, listing && canList ? "1" : "",
          [revision, data?.childCount, running].join(":"), deny);
        const list = {
          open: listing, result: listed, toggle: e => setListing(e.currentTarget.open),
          refresh: () => refresh(n => n + 1),
        };
        const trigger = useRef(null), panel = useRef(null), freezeButton = useRef(null), cancelButton = useRef(null);
        const returnToFreeze = useRef(false);
        const enableButton = useRef(null), advanced = useRef(null), focusAfterToggle = useRef(null);
        const visibility = useRef(null);
        visibility.current = { hidden, unmanaged };
        const readOnly = useRef(false);
        readOnly.current = !!data?.readOnly;

        useEffect(() => {
          denied.current = null;
          setData(null);
          setOpen(false);
          setPrefixOpen(false);
          setListing(false);
          setConfirming(false);
          setBusy(false);
          setError("");
          setPosition(null);
          return () => {
            cancelPoll();
            abortRequest(action);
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
          const current = () => poll.current === request && generation.current === request.generation && currentId.current === id;
          const missing = () => {
            // A failed probe is not evidence that this plugin owns the child again.
            if (!current() || unmanaged) return;
            setData(child && denied.current !== id ? { sessionId: id, cold: true, projectionOnly: true } : null);
          };
          try {
            const response = await fetch("/api/live-compact/status?sessionId=" + encodeURIComponent(id), {
              credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" },
              ...(request.controller ? { signal: request.controller.signal } : {}),
            });
            if (!response.ok) {
              await discardBody(response);
              if (current() && [401, 403].includes(response.status)) {
                denied.current = id;
                setData(null);
                setOpen(false);
              } else if (response.status === 404 || (child && response.status >= 500)) missing();
              return;
            }
            const status = await response.json();
            if (current() && sameStatus(status, id)) {
              denied.current = null;
              setData(status);
            }
          } catch { if (child && !request.controller?.signal.aborted) missing(); }
          finally { if (poll.current === request) poll.current = null; }
        }, [id, child]);

        useEffect(() => cancelPoll, [child, cancelPoll]);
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
          if (!id || action.current || restrictChild || preview) return;
          cancelPoll();
          if (readOnly.current) return;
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
        }, [id, cancelPoll, restrictChild, preview]);

        if (!id || hidden || !sameStatus(data, id) || (data.projectionOnly && !child)) return null;
        const disabled = data.enabled === false;
        const t = props.t ?? ((key) => en[key]);
        const alert = error && !data.readOnly ? h("div", { role: "alert" }, t(error.key)) : null;
        const inlineError = !data.readOnly && error?.action === "disable" && !disabled && !confirming;
        const preset = PRESETS.includes(data.preset) ? data.preset : "latest";
        const source = data.presetOverride === true ? t("pinned") : data.presetOverride === false ? t("following") : "";
        const activeTokens = preview ? pressure?.projectedTokens ?? pressure?.pressureTokens : data.activeTokens;
        const windowSize = preview ? pressure?.contextWindow : data.window;
        const windowTokens = finite(windowSize) && windowSize > 0 ? windowSize : null;
        const usageRatio = finite(activeTokens) && windowTokens ? activeTokens / windowTokens : null;
        const title = t(childView ? "childHistory" : "title");
        const host = hostOnly && hostReading(usage);
        const previewLabel = t(restoring ? "restoring" : childView ? "childHistory" : "cold");
        const pillText = preview ? (finite(activeTokens) ? tokens(activeTokens) + " · " : childView ? "" : t("title") + " · ") + previewLabel :
          tokens(data.activeTokens) + " / " + tokens(data.peakTokens) + " · −" + tokens(data.savedTokens) +
          " · " + t("shortHit") + " " + ratio(data.cacheHitRate) + (disabled ? " · " + t("disabled") : data.frozen ? " · " + t("frozen") : "");
        const label = data.readOnly ? (finite(activeTokens) ? tokens(activeTokens) + " · " : "") + t("viewOnly") : pillText;
        const description = preview || data.readOnly ? label : [t("current") + " " + tokens(data.activeTokens), t("peak") + " " + tokens(data.peakTokens),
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
        const panelId = "dsh-live-compact-popover-" + encodeURIComponent(id) + instance;
        const prefixExpansion = {
          open: prefixOpen, onToggle: e => {
            if (currentId.current === id && e.currentTarget.isConnected !== false) setPrefixOpen(e.currentTarget.open);
          },
        };
        const row = (label, value) => h("div", { className: "lc-row" },
          h("span", null, label), h("span", { className: "lc-value" }, value));
        const tokenValue = (value) => h("span", { title: count(value) }, tokens(value));
        const partial = data.partial && hostReading(usage);
        const waiting = inspect && !stored;
        const historyNotice = !inspect || stored?.readOnly ? null :
          h("div", { className: "lc-row", role: "status" }, t(waiting ? "reading" : "noHistory"),
            !waiting && h("button", { type: "button", className: "lc-refresh", onClick: () => refreshHistory(n => n + 1) }, t("refreshList")));
        const panelNode = open && position ? h("div", {
          ref: panel, id: panelId, role: "dialog", tabIndex: -1, "aria-label": title, className: "lc-dock-panel",
          "data-live-compact-popover": "true", "data-lc-child": childView ? "" : undefined, style: position,
        },
        childView && h("div", { className: "lc-row", style: { marginBottom: 9 } },
          h("span", { className: "lc-heading" }, title),
          h("span", { className: "lc-muted" }, t(hostOnly ? "hostUsage" : mode === "one-shot" ? "singleTask" :
            restrictChild || preview || data.readOnly ? "childViewOnly" : "continuable"))),
        preview ? h("div", { className: "lc-section lc-section-first" },
          historyNotice,
          finite(activeTokens) && row(t("window"), h("span", null, tokenValue(activeTokens),
            windowTokens && h("span", { className: "lc-muted" }, " / ", tokenValue(windowTokens)))),
          bar(usageRatio, "var(--lc-accent)"),
          host && h("div", { style: { marginTop: 8 } },
            row(t("cache"), h("span", null, tokenValue(host.read), " / ", tokenValue(host.input))),
            row(t("hostCache"), host.rate)),
          h("div", { className: "lc-muted", role: "status", style: { marginTop: 8 } },
            t(hostOnly ? "hostHint" : restoring ? "restoringHint" : "coldHint"))) : h(React.Fragment ?? "div", null,
        data.frozen ? h("div", { role: "status", style: { marginTop: 8 } }, t("paused")) : null,
        !inlineError && alert,
        h("div", { className: "lc-section lc-section-first" },
          row(t("window"), h("span", null, tokenValue(data.activeTokens),
            h("span", { className: "lc-muted" }, " / ", tokenValue(windowTokens)))),
          bar(usageRatio, "var(--lc-accent)"),
          !data.partial && h("div", { className: "lc-row lc-muted", style: { marginTop: 5, flexWrap: "wrap" } },
            h("span", null, t("peak"), " ", tokenValue(data.peakTokens)),
            h("span", null, t("saved"), " ", tokenValue(data.savedTokens))),
          partial && row(t("usageSource"), tokens(partial.read) + " / " + tokens(partial.input)),
          !data.partial && h("div", { style: { marginTop: 8 } }, row(t("cache"), hasCacheSample
            ? h("span", null, tokenValue(data.cacheReadTokens), " / ", tokenValue(data.measuredPromptTokens)) : "—")),
          showPrefix && h("div", { className: "lc-cache-sections" },
            overview ? prefixOverview(data, prefix, t, row, prefixExpansion) :
              showFirst && firstStepCache(prefix, data.firstStepPrefixEnabled, t, row, prefixExpansion),
            childCache(data, t, row, list))),
        !data.partial && h("div", { className: "lc-section" },
          h("div", { className: "lc-row" },
            h("span", { className: "lc-heading" }, t("breakdown"), h("span", { className: "lc-value" }, count(total))),
            t(data.sessionTotals ? "sessionTotals" : "since")),
          total > 0 ? h("div", { className: "lc-track lc-parts", "aria-hidden": true },
            layersByCount.map(([key, n, color]) => n > 0 ? h("span", { key, style: { flex: n, backgroundColor: color } }) : null)) : null,
          !overview && compactCache(data.afterCompact, t, row),
          h("table", { className: "lc-counts" },
            h("thead", null, h("tr", null, ["layer", "times", "saved"].map((key) =>
              h("th", { key, scope: "col" }, t(key))))),
            h("tbody", null, layersByCount.map(([key, n, color], index) =>
              h("tr", { key },
                h("th", { scope: "row" }, h("span", { className: "lc-dot", style: { backgroundColor: color } }),
                  key === "native" ? null : "L" + (index + 1) + " ", t(key)),
                h("td", null, count(n)), h("td", null, key === "native" ? "—" : tokenValue(data.savedByLayer?.[key]))))))),
        data.readOnly ? h("div", { className: "lc-section lc-muted" }, t(data.partial ? "longHistory" : "viewOnly")) :
        h("div", { className: "lc-section" },
          restrictChild ? h("span", { className: "lc-muted" }, t("childViewOnly")) :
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
            h("div", { className: "lc-controls" },
              h("div", { className: "lc-actions" },
                disabled && h("button", { ref: enableButton, type: "button", disabled: busy,
                  onClick: () => sendAction({ action: "enable" }) }, t("enable")),
                h("button", { ref: freezeButton, type: "button", disabled: busy,
                  onClick: () => data.frozen ? sendAction({ action: "unfreeze" }) : setConfirming(true) },
                icon(data.frozen ? "M6 4l13 8-13 8z" : "M8 5v14M16 5v14", 13), t(data.frozen ? "unfreeze" : "freeze"))),
              h("details", null,
                h("summary", { ref: advanced }, icon("M9 6l6 6-6 6", 12), t("parameters")),
                finite(data.usableWindow) && row(t("usableWindow"), tokenValue(data.usableWindow)),
                ["local", "flat", "known_cloud", "unlisted_cloud"].includes(data.billingRegime) &&
                  row(t("billingRegime"), t(data.billingRegime)),
                finite(data.foldCallCount) && row(t("foldCalls"), data.foldCallCount),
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

        const pill = h("span", { "data-composer-stat": "dsh-live-compact", "data-live-compact-status": "true",
          style: { display: "inline-flex", minWidth: 0, maxWidth: "100%",
            fontSize: "calc(var(--dsh-content-font-size-secondary, 13px) - 1px)",
            lineHeight: "calc(20px + var(--dsh-content-font-delta-secondary, 0px))" } },
        h("style", null, styles),
        h("button", { ref: trigger, type: "button", className: "lc-dock-trigger", "data-frozen": disabled || !!data.frozen,
          "aria-haspopup": "dialog", "aria-controls": panelId, "aria-expanded": open,
          "aria-label": title + ": " + description, title: (childView ? title : t("open")) + " · " + description,
          onClick: () => setOpen((value) => !value) },
          icon(layers), h("span", null, label)),
        panelNode && typeof createPortal === "function" && typeof document !== "undefined" ? createPortal(panelNode, document.body) : panelNode);
        if (!oneShot || typeof createPortal !== "function") return pill;
        const local = seat?.closest?.("[data-conversation-session]")?.getAttribute("data-conversation-session") === id;
        return h(React.Fragment ?? "div", null, h("span", { hidden: true, ref: anchor }),
          local ? createPortal(h("div", { style: { display: "flex", justifyContent: "center", paddingBlock: 4 } }, pill), seat) : pill);
      }

      const Component = typeof React.memo === "function" ? React.memo(LiveCompactPill) : LiveCompactPill;
      // DS Bot mounts the composer dock but hides it with CSS. Wait for the
      // first measurement so even a hidden composer never starts a second poll.
      const dockState = { composerMounted: false, composerHidden: false, listeners: new Set() };
      const subscribeDock = listener => {
        dockState.listeners.add(listener);
        return () => dockState.listeners.delete(listener);
      };
      const setDock = (mounted, hidden) => {
        if (dockState.composerMounted === mounted && dockState.composerHidden === hidden) return;
        dockState.composerMounted = mounted;
        dockState.composerHidden = hidden;
        for (const listener of dockState.listeners) listener();
      };
      function ComposerDockSlot(props) {
        const probeRef = useRef(null);
        const visible = React.useSyncExternalStore(subscribeDock, () => dockState.composerMounted && !dockState.composerHidden);
        React.useLayoutEffect(() => {
          const measure = () => {
            const dock = probeRef.current?.closest?.("[data-composer-dock]");
            setDock(true, !!dock && getComputedStyle(dock).display === "none");
          };
          measure();
          const observer = new MutationObserver(measure);
          observer.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });
          for (let node = probeRef.current?.parentElement; node; node = node.parentElement)
            observer.observe(node, { attributes: true, attributeFilter: ["class", "style", "hidden", "data-composer-dock"] });
          window.addEventListener("resize", measure);
          return () => {
            observer.disconnect();
            window.removeEventListener("resize", measure);
            setDock(false, false);
          };
        }, []);
        return h(React.Fragment, null, h("span", { hidden: true, ref: probeRef }), visible && h(Component, props));
      }
      function InputDockFallback(props) {
        const visible = React.useSyncExternalStore(subscribeDock, () => dockState.composerMounted && dockState.composerHidden);
        return visible ? h(Component, props) : null;
      }

      const noop = () => {};
      const register = (name, id, order, component) => {
        try {
          const dispose = slots.inject(name, () => {
            const stop = slots.register({ name, id, order, locale, label: "Live Compact" }, component);
            return typeof stop === "function" ? stop : noop;
          });
          return typeof dispose === "function" ? dispose : noop;
        } catch { return noop; }
      };
      const install = () => {
        const composer = register("conversation.composer.dock", "dsh-live-compact-status", 2, ComposerDockSlot);
        const fallback = register("conversation.input.dock", "dsh-live-compact-status-fallback", 14, InputDockFallback);
        return () => { fallback(); composer(); };
      };
      // Subscribe to saved configuration, never unsaved form edits. Removing the
      // slot unmounts React, which aborts pending requests and clears the timer.
      const watch = () => {
        let remove;
        const update = () => {
          const snapshot = scope?.getSnapshot?.();
          const visible = savedSetting("showStatusPill", snapshot);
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
    const ROUTES = "statelessResponsesRoutes";
    const SUMMARY_IDS = ["summarizationProvider", "summarizationModel"];
    // Both plugin surfaces share these fields and one edit session.
    const GROUPS = [
      { id: "basic", keys: ["engineMode", "billingMode", "takeoverPresets", "showStatusPill", "localCut", "appendOnlyReasoningGuard", ROUTES, "firstStepPrefix"] },
      { id: "archive", keys: ["ingressOffload", "ingressMinTokens", "stageFold", "penroUsableWindow", "penroPreset", "activeWorkHysteresis", "foldConservatism"] },
      { id: "limits", keys: ["minTokens", "keepRounds", "chunkMin", "chunkMax", "pointerTokens", "keepRoundTokens", "bigGate", "cooldownMs", "turnEndMinGain"] },
      { id: "summary", keys: ["thresholdRatio", "headroomTokens", "retainTokens", "compactionRetries", "maxOverflowRetries", ...SUMMARY_IDS, "forceCurrentModel"] },
    ];
    const FORK_KEYS = ["shadowMaxMiB", "sqliteZstd", "sqliteReclaim", "precisePreview", "preciseQuery", "mixedPreview", "extendedReads", "multiDiagnostics", "queryDetails", "adaptivePreview"];
    const KEYS = [...GROUPS.flatMap(group => group.keys), ...FORK_KEYS];
    const BOOLEAN_DEFAULTS = {
      showStatusPill: true, localCut: true, firstStepPrefix: false, precisePreview: false, preciseQuery: false, mixedPreview: false, extendedReads: false, multiDiagnostics: false, queryDetails: false, adaptivePreview: false, sqliteZstd: false, sqliteReclaim: false, ingressOffload: true, stageFold: true, forceCurrentModel: false,
    };
    const SELECT_DEFAULTS = { ...BOOLEAN_DEFAULTS, takeoverPresets: true, engineMode: "auto", billingMode: "auto", appendOnlyReasoningGuard: "auto", penroPreset: "latest", foldConservatism: "auto" };
    const OPTIONS = {
      billingMode: ["auto", "metered", "local", "flat"],
      engineMode: ["auto", "cloud", "local"],
      takeoverPresets: ["true", "false", "list"],
      appendOnlyReasoningGuard: ["auto", "on", "off"],
      penroPreset: ["latest", "paper-v1", "experimental"],
      foldConservatism: ["auto", "light", "standard"],
    };
    const OPTION_LABELS = {
      takeoverPresets: { true: "allPresets", false: "noPresets", list: "somePresets" },
      billingMode: { auto: "auto", metered: "billMetered", local: "billLocal", flat: "billFlat" },
      engineMode: { auto: "engineAuto", cloud: "engineCloud", local: "engineLocal" },
      appendOnlyReasoningGuard: { auto: "guardAuto", on: "guardOn", off: "guardOff" },
    };
    const NUMBER_MIN = {
      shadowMaxMiB: 1, penroUsableWindow: 4096, minTokens: 1, pointerTokens: 0, keepRounds: 1, ingressMinTokens: 0, chunkMin: 0, chunkMax: 1,
      turnEndMinGain: 0, keepRoundTokens: 0, bigGate: 1, cooldownMs: 0, headroomTokens: 0,
      retainTokens: 0, compactionRetries: 0, maxOverflowRetries: 0,
    };
    function presetIds(text) {
      try {
        const ids = JSON.parse(text);
        if (Array.isArray(ids) && ids.every(id => typeof id === "string")) return ids;
      } catch {}
    }

    // Keep raw strings in the shared draft, including incomplete rows. Only
    // complete, exact provider/model pairs may cross the host write boundary.
    function readRoutes(text) {
      try {
        const rows = JSON.parse(text);
        if (Array.isArray(rows) && rows.every(row => typeof row?.provider === "string" &&
            typeof row.model === "string" && Object.keys(row).length === 2)) return rows;
      } catch {}
    }

    function checkRoutes(rows) {
      const seen = new Set();
      return rows.map(({ provider, model }) => {
        const value = { provider: provider.trim(), model: model.trim() };
        const key = JSON.stringify(value);
        const issue = id => !id ? "routeRequired" : /[?*]/.test(id) ? "routeExact" : undefined;
        const errors = { provider: issue(value.provider), model: issue(value.model) };
        if (!errors.provider && !errors.model && seen.has(key)) errors.provider = errors.model = "routeDuplicate";
        seen.add(key);
        return { value, errors, error: errors.provider || errors.model };
      });
    }

    function parseSelection(name, text) {
      const value = text.trim();
      if (!value) return { kind: "clear" };
      if (name === ROUTES) {
        const rows = readRoutes(value);
        if (!rows) return;
        const checked = checkRoutes(rows);
        if (!checked.some(row => row.error)) return { kind: "set", value: checked.map(row => row.value) };
      } else if (name === "takeoverPresets") {
        if (value === "true" || value === "false") return { kind: "set", value: value === "true" };
        const ids = presetIds(value);
        if (ids?.length && ids.every(id => id.trim())) return { kind: "set", value: ids.map(id => id.trim()) };
      } else if (Object.hasOwn(BOOLEAN_DEFAULTS, name)) {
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
        format(value) {
          if (!Object.hasOwn(scope.getSnapshot().user ?? {}, name)) return "";
          if ((name === ROUTES || name === "takeoverPresets") && Array.isArray(value)) return JSON.stringify(value);
          return ["boolean", "string", "number"].includes(typeof value) ? String(value) : "";
        },
        parse: (text) => parseSelection(name, text),
      };
    }

    function summaryField(field) {
      return {
        field,
        format: value => typeof value === "string" ? value : "",
        parse: text => text.trim() ? { kind: "set", value: text.trim() } : { kind: "clear" },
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
          if (name === "penroUsableWindow" && value === 0) return parsed;
          if (name === "thresholdRatio") return typeof value === "number" && value > 0 && value < 1 ? parsed : undefined;
          return Number.isSafeInteger(value) && value >= NUMBER_MIN[name] ? parsed : undefined;
        },
      };
    }

    const COPY = {
      takeoverPresets: [["接管预设", "选择哪些 Agent 预设使用 Live Compact。"], ["Preset scope", "Choose which presets use Live Compact the next time they load."]],
      showStatusPill: [["显示压缩状态", "在输入栏显示压缩状态。关闭后停止轮询，压缩照常运行。"], ["Show status pill", "Hide the composer indicator to stop polling without stopping compression."]],
      localCut: [["本地小切", "按可用窗口大小裁剪旧工具结果。高频调试建议开启，排障时可关闭以保留原文。"], ["Local cuts", "Trim older tool results as the available window fills. Useful for frequent tests. Turn off to keep more detail during investigations."]],
      statelessResponsesRoutes: [
        ["无状态 Responses 路由", "仅添加每次都能完整重放历史的路由，不确定时请留空。自动模式仅允许对同一路由的纯文本和工具调用历史进行小切或折叠。"],
        ["Stateless Responses routes", "If unsure, leave this list empty. Add only routes that accept the full history on every request. Auto mode allows cuts and folding only for plain text and tool calls from the same route."],
      ],
      firstStepPrefix: [["首轮前缀优化", "新会话和独立子代理先保存共享指令。命中率取决于服务商。"], ["First-step prefix optimization", "Move shared instructions first in new sessions and independent subagents. Cache hits depend on the provider."]],
      ingressOffload: [["入站归档", "在大型工具结果进入上下文前归档原文。"], ["Archive on ingress", "Archive large tool outputs before they enter the context."]],
      ingressMinTokens: [["工具结果归档下限", "在动态阈值之上再设一个下限。默认 0，仅使用动态阈值。"], ["Additional ingress token floor", "Default 0 lets Penro calculate the threshold dynamically."]],
      precisePreview: [["精准入站预览", "默认关闭（沿用上游原版预览规则）。开启后过滤源码、路径、零计数与异常捕获噪音，去 ANSI 并优先展示真实诊断；关闭后还原原版行为（已挂载预设需重载生效）。"], ["Precise ingress preview", "Off by default (keeps upstream preview rules). When enabled, filters source, path, zero-count and exception-handler noise, strips ANSI and prioritizes concrete diagnostics; turn off to restore upstream behavior (reload mounted presets to apply)."]],
      sqliteZstd: [["SQLite 原文压缩","只压缩新写入的原文和归档。关闭后仍能读取，降级前请离线导出。配额按原文计算。"],["SQLite zstd compression","New raw and archive writes only. Reads still work when off. Export before downgrade. Quota counts original bytes."]],
      sqliteReclaim: [["增量回收空闲页","新库启用增量模式，每次删除后最多回收 32 页。旧库需先离线转换。"],["Incremental reclamation","New databases use incremental mode. Release up to 32 pages per deletion transaction. Convert older databases offline first."]],
      mixedPreview: [["混合 JSON 与补丁预览","列出日志中 JSON 的键、错误字段及补丁文件与区块位置。"],["Mixed JSON and patch preview","Show JSON keys, error fields, patch files and hunk locations."]],
      extendedReads: [["扩展只读保护","保护成功完成的 PTC 搜索、OpenViking 查询和指定 OPS 读取。"],["Extended read protection","Protect completed PTC searches, OpenViking lookups and selected OPS reads."]],
      multiDiagnostics: [["多条诊断","统计强诊断行，最多展示三条不同的诊断。"],["Multiple diagnostics","Count strong diagnostic lines and show up to three distinct examples."]],
      queryDetails: [["回读命中详情","按列定位并统计本页命中，提示下一处位置。仅传入 ignoreCase 时忽略大小写。"],["Query details","Anchor matches, count page hits and locate the next match. Pass ignoreCase for case-insensitive reads."]],
      adaptivePreview: [["自适应预览","依据已归档内容的回读概率和缓存写入倍率调整摘录长度，保留诊断和终端状态。默认关闭。"],["Adaptive preview","Adjust excerpt length using archive rereads and cache write prices. Keep diagnostics and terminal status. Off by default."]],
      preciseQuery: [["长行关键词按列回读", "默认关闭（沿用上游从第 0 列分页）。开启后按关键词回读超长行时首屏直接定位命中列并返回 column 偏移；关闭后还原原版行为（已挂载预设需重载生效）。"], ["Anchored long-line query", "Off by default (keeps upstream column-0 pagination). When enabled, query reads jump directly to the first matching column on long lines and return column offsets; turn off to restore upstream behavior (reload mounted presets to apply)."]],
      penroUsableWindow: [["Penro 可用窗口上限", "留空或填 0 跟随宿主。正整数至少 4,096，只能缩小窗口。"], ["Penro window cap", "Leave blank or use 0 to follow the host. A cap of 4,096 tokens or more can only lower the limit."]],
      billingMode: [["计费模式", "本地和包月保留 KV 缓存，仅在接近窗口上限时压缩。"], ["Billing mode", "Local and flat-rate modes preserve the KV cache until the context approaches its limit."]],
      penroPreset: [["Penro 预设", "默认 latest。会话预设优先于此设置。"], ["Penro preset", "Defaults to latest. A session override takes precedence."]],
      activeWorkHysteresis: [["活跃工作触发倍率", "输入正数，默认 2。paper-v1 固定为 2。"], ["Active work hysteresis", "Enter a positive number. Defaults to 2 and is fixed at 2 for paper-v1."]],
      stageFold: [["阶段折叠", "根据缓存收益，提示折叠已完成的工作阶段。"], ["Stage folding", "Suggest folding completed stages when the cache savings justify it."]],
      foldConservatism: [["折叠保守程度", "选择自动、轻度、标准，或输入大于 0 的自定义倍率。"], ["Fold conservatism", "Choose auto, light, standard, or a custom multiplier greater than 0."]],
      engineMode: [["运行模式", "按模型部署方式选择缓存策略，各层压缩开关保持不变。"], ["Engine mode", "Choose how to handle caching without changing individual compression layers."]],
      appendOnlyReasoningGuard: [["追加式推理保护", "保护已发送的推理历史。生效时暂停小切和折叠，入站归档仍可用。"], ["Append-only reasoning guard", "Protect prior reasoning by pausing local cuts and folding. Ingress archival stays available."]],
      minTokens: [["轮末起切阈值", "留空时根据可用窗口自动计算起切点。"], ["Turn-end cut threshold", "Leave blank to calculate the start from the usable window."]],
      pointerTokens: [["仅保留指针的阈值", "超过此 token 数只留指针。默认 0，跟随单次上限。"], ["Pointer-only threshold", "Keep only a pointer above this token count. Zero follows the maximum cut size."]],
      keepRounds: [["保留原文轮数", "保留最近完成的工具轮，默认 3 轮。"], ["Rounds kept verbatim", "Keep the most recent completed tool rounds. Defaults to 3."]],
      chunkMin: [["单次小切下限", "不足此值不裁剪，默认 1,000 token。"], ["Minimum cut size", "Skip smaller cuts. Defaults to 1,000 tokens."]],
      chunkMax: [["单次小切上限", "每次最多裁剪的量，默认 32,000 token。"], ["Maximum cut size", "Limit each cut to this many tokens. Defaults to 32,000."]],
      shadowMaxMiB: [["自定义容量（MiB）", "所有会话共用。填正整数，如 2048 表示 2 GiB。保存后优先于环境变量，留空保存恢复继承。调低后可能回收旧归档。"], ["Custom capacity (MiB)", "Shared by all sessions. Enter a positive integer, e.g. 2048 for 2 GiB. Save to override the environment or clear and save to inherit. Lowering may evict old archives."]],
      turnEndMinGain: [["轮末批次净减下限", "留空时，缓存路由在有余量时推迟重写量超过净减量 8 倍的批次。显式 0 关闭，正数指定净减下限。"], ["Minimum turn-end token reduction", "Blank defers cached rewrites above 8× savings when there is headroom. Zero disables deferral. Positive values set the gain floor."]],
      keepRoundTokens: [["轮末停止线", "降到此值以下停止裁剪，默认 32,000 token。"], ["Turn-end stop threshold", "Stop cutting below this size. Defaults to 32,000 tokens."]],
      bigGate: [["绝对停切线", "达到此值后停止小切。留空时跟随可用窗口。"], ["Absolute cut ceiling", "Stop cuts at this size. Defaults to the usable window."]],
      cooldownMs: [["大压缩后冷却时间", "单位为毫秒。默认 0，仅跳过一次。"], ["Cooldown after compaction", "In milliseconds. Zero skips just one cut."]],
      thresholdRatio: [["大压缩触发比例", "取值在 0 和 1 之间，默认 0.8（80%）。"], ["Compaction trigger ratio", "Between 0 and 1, excluding both. Defaults to 0.8 (80%)."]],
      headroomTokens: [["大压缩预留空间", "为后续请求预留，默认 65,536 token。"], ["Compaction headroom", "Leave room for subsequent requests. Defaults to 65,536 tokens."]],
      retainTokens: [["大压缩保留量", "默认保留 8,192 token。"], ["Tokens to retain", "Keep 8,192 tokens by default."]],
      compactionRetries: [["摘要校验重试", "0.2 / 0.3 单独生效。0.4 作为兼容项，以 maxOverflowRetries 为先。"], ["Summary validation retries", "Independent on 0.2 / 0.3. On 0.4 this is an alias and maxOverflowRetries takes precedence."]],
      maxOverflowRetries: [["上下文溢出重试", "0.2 / 0.3 与摘要校验重试分别生效。0.4 使用此原生字段，默认 1。"], ["Maximum overflow retries", "Independent of summary validation retries on 0.2 / 0.3. Native on 0.4, with a default of 1."]],
      summarizationProvider: [["摘要服务商 ID", "与摘要模型 ID 一起填写。两项都留空时默认使用当前会话模型。"], ["Summary provider ID", "Enter this with the summary model ID. Leave both blank to use the current session model by default."]],
      summarizationModel: [["摘要模型 ID", "填写该服务商下用于大压缩的模型 ID。摘要所需的历史会发给该服务商。"], ["Summary model ID", "Enter the provider’s model ID for compaction. This provider receives the history to summarize."]],
      forceCurrentModel: [["大压缩使用当前模型", "开启后忽略摘要服务商 ID 和摘要模型 ID，历史会发给当前模型的服务商。按模型配置的 modelPolicies 请在 cordis.patch.yml 中设置。"], ["Use the current model for compaction", "Overrides the summary provider and model IDs and sends history to the current provider. Configure per-model policies (modelPolicies) in cordis.patch.yml."]],
    };
    // The two older labels remain searchable. Display and save one field.
    const PREFIX_ALIASES = [...COPY.firstStepPrefix.map(([label]) => label),
      "compactPrefix", "大压缩前缀复用", "Reuse prefix after compaction"];
    COPY.firstStepPrefix = [
      ["前缀缓存优化", "新会话和独立子代理首轮先保存共享指令。旧会话在下次原生大压缩后自动尝试前置稳定内容，不改写历史。命中取决于服务商。"],
      ["Prefix cache optimization", "Save shared instructions first in new sessions and independent subagents. Existing sessions can reuse verified context after the next native compaction without rewriting history. Hits depend on the provider."],
    ];
    function dictionary(language, copy) {
      const index = language === "zh" ? 0 : 1;
      return Object.assign(copy, Object.fromEntries(Object.entries(COPY).flatMap(([name, values]) => [
        [`${name}Label`, values[index][0]], [`${name}Hint`, values[index][1]],
      ])));
    }
    const packageVersion = "10.5.1", upstreamVersion = "1.4.4";
    const zh = dictionary("zh", {
      capTitle: "共享归档容量", capCurrent: "当前生效", capDefault: "内置默认", capEnv: "环境变量", capOverride: "已保存设置", notSet: "未设置", capRefresh: "刷新", capLoading: "正在读取…", capFailed: "无法读取生效值，请刷新重试。",
      upstreamSectionTag: `原版 Live Compact 设置（上游 v${upstreamVersion}）`,
      forkDividerBadge: "▼ 以下为个人 SQLite 分支扩展（与上方原版完全隔离） ▼",
      forkTitle: "个人分支扩展 · Live Compact SQLite",
      forkTag: "个人分支独有 · 非上游原版",
      forkSubtitle: "个人增强默认关闭。保存后请重载已挂载的预设。关闭压缩只影响新写入，旧数据仍可回读。",
      forkStorageTitle: "SQLite 共享归档存储",
      forkOptTitle: "可选增强优化（可随时关闭还原原版）",
      precisePreviewShort: "精准入站预览",
      preciseQueryShort: "长行按列回读",
      latest: "latest", "paper-v1": "paper-v1", experimental: "experimental",
      loaded: `🟢 Live Compact SQLite v${packageVersion} 已加载`,
      currentMode: "当前模式预览", modeHybrid: "三层融合模式（入站归档 + 本地小切 + 阶段折叠）", modePenro: "Pure Penro 模式（入站归档 + 阶段折叠）", modeIngress: "仅入站归档模式", modeCustom: "自定义模式",
      appendReady: "GPT-6.2+ append-only 已就绪", appendOn: "GPT-6.2+ append-only 已强制开启", appendOff: "GPT-6.2+ append-only 已关闭", preSlim: "官方大压缩路径：自动 pre-slim 已开启",
      previewHint: "保存后请重载预设，已有会话可能仍沿用原配置。", reviewHint: "查看压缩审查报告：",
      allPresets: "全部预设", noPresets: "不接管", somePresets: "指定预设", suggestions: "可选预设", presetId: "预设 ID", presetExample: "预设 ID，如 standard", addPreset: "添加预设", removePreset: "移除预设",
      advanced: "高级", routesEmpty: "未配置", routesCount: "已配置 {n} 条", routesDraft: "待保存 {n} 条", routesBase: "继承 {n} 条", routesCleared: "已清空", routesInactiveShort: "仅自动模式使用",
      routeProvider: "服务商 ID", routeModel: "模型 ID", addRoute: "添加路由", removeRoute: "移除路由",
      routesInactive: "当前保护模式为「{mode}」。可保存列表，切回「自动」后才会使用。",
      routeRequired: "请填写服务商 ID 和模型 ID，或移除此行。", routeExact: "请填写完整 ID，不支持通配符。", routeDuplicate: "这组服务商和模型已在列表中。",
      routesInvalid: "无法读取路由列表，请检查原配置。", routesMatch: "按完整 ID 匹配，区分大小写。",
      takeoverInvalid: "请选择预设或填写 ID，移除多余的空行。", basic: "常用", archive: "归档与折叠", limits: "小切参数", summary: "大压缩",
      search: "搜索设置或参数名", none: "没有找到匹配的设置", clear: "清空搜索", sections: "设置分类",
      draftLabel: "有未保存的改动", badInput: "去修正「{name}」", policy: "配置预览", localShort: "本地小切", ingressShort: "入站归档", foldShort: "阶段折叠",
      savedValue: "已保存", pendingValue: "待保存", inheritShort: "继承", discard: "放弃更改",
      groupError: "有设置需要修正", moreInfo: "策略详情", cutsOff: "本地小切已关闭。这些参数将在重新开启后使用。",
      modeHybridShort: "三层融合", modePenroShort: "Pure Penro", modeIngressShort: "仅入站归档", modeCustomShort: "自定义组合",
      save: "保存", saving: "保存中…",
      summaryPairInvalid: "请同时填写摘要服务商 ID 和摘要模型 ID，或同时留空。",
      integerInvalid: "请输入不小于 {min} 的安全整数，留空清除覆盖。", ratioInvalid: "请输入大于 0 且小于 1 的数字，留空清除覆盖。",
      selectionInvalid: "请选择有效选项。自定义倍率必须为大于 0 的有限数字。",
      unavailable: "当前配置不可写", saveFailed: "保存失败，修改已保留，请检查后重试。",
      overridden: "已覆盖", reset: "恢复继承", unavailableHost: "宿主没有提供这一项配置",
      inherit: "继承 · {value}", automatic: "留空继承",
      auto: "自动", on: "开启", off: "关闭", light: "轻度", standard: "标准", custom: "自定义", multiplier: "自定义正数倍率",
      billMetered: "按量付费", billLocal: "本地或免费", billFlat: "包月或固定费率",
      engineAuto: "自动选择", engineCloud: "云端缓存计费", engineLocal: "纯本地", guardAuto: "自动（GPT-6.2+ / Responses / 带签名的 thinking）", guardOn: "强制开启", guardOff: "关闭",
    });
    const en = dictionary("en", {
      capTitle: "Shared archive capacity", capCurrent: "Effective", capDefault: "Built-in default", capEnv: "Environment", capOverride: "Saved override", notSet: "Not set", capRefresh: "Refresh", capLoading: "Loading…", capFailed: "Unable to read capacity. Try refreshing.",
      upstreamSectionTag: `Upstream Live Compact settings (v${upstreamVersion})`,
      forkDividerBadge: "▼ Personal SQLite Fork Extensions (Isolated From Upstream Above) ▼",
      forkTitle: "Personal Fork Extensions · Live Compact SQLite",
      forkTag: "Fork-only · Not upstream",
      forkSubtitle: "Personal enhancements default to off. Reload mounted presets after saving. Disabling compression affects new writes only.",
      forkStorageTitle: "SQLite shared archive storage",
      forkOptTitle: "Opt-in enhancements (reversible to upstream)",
      precisePreviewShort: "Precise preview",
      preciseQueryShort: "Anchored query",
      latest: "latest", "paper-v1": "paper-v1", experimental: "experimental",
      loaded: `🟢 Live Compact SQLite v${packageVersion} loaded`,
      currentMode: "Current mode preview", modeHybrid: "3-layer fusion mode (ingress archival + local cuts + stage folding)", modePenro: "Pure Penro Loop mode (ingress archival + stage folding)", modeIngress: "Ingress-only mode", modeCustom: "Custom mode",
      appendReady: "GPT-6.2+ append-only ready", appendOn: "GPT-6.2+ append-only forced on", appendOff: "GPT-6.2+ append-only disabled", preSlim: "Official summary path: auto pre-slim enabled",
      previewHint: "Reload presets after saving. Existing sessions may still use their previous settings.", reviewHint: "Review compaction statistics:",
      allPresets: "All presets", noPresets: "No presets", somePresets: "Selected presets", suggestions: "Available presets", presetId: "Preset ID", presetExample: "Preset ID, e.g. standard", addPreset: "Add preset", removePreset: "Remove preset",
      advanced: "Advanced", routesEmpty: "Not configured", routesCount: "Configured · {n}", routesDraft: "Pending · {n}", routesBase: "Inherited · {n}", routesCleared: "Cleared", routesInactiveShort: "Auto mode only",
      routeProvider: "Provider ID", routeModel: "Model ID", addRoute: "Add route", removeRoute: "Remove route",
      routesInactive: "The guard is set to “{mode}”. You can save this list. It applies only in Auto mode.",
      routeRequired: "Enter both IDs or remove this row.", routeExact: "Enter full IDs without wildcards.", routeDuplicate: "This provider and model are already listed.",
      routesInvalid: "Cannot read this list. Check the original configuration.", routesMatch: "IDs must match exactly, including case.",
      takeoverInvalid: "Choose a preset or enter its ID. Remove unused rows.", basic: "General", archive: "Archive & fold", limits: "Cut limits", summary: "Compaction",
      search: "Search settings or keys", none: "No matching settings", clear: "Clear search", sections: "Settings categories",
      draftLabel: "Unsaved changes", badInput: "Fix {name}", policy: "Configuration preview", localShort: "Local cuts", ingressShort: "Ingress", foldShort: "Stage folding",
      savedValue: "Saved", pendingValue: "Pending", inheritShort: "Inherited", discard: "Discard changes",
      groupError: "Check the highlighted settings", moreInfo: "Policy details", cutsOff: "Local cuts are off. These limits apply when you turn them back on.",
      modeHybridShort: "3-layer fusion", modePenroShort: "Pure Penro", modeIngressShort: "Ingress only", modeCustomShort: "Custom",
      save: "Save", saving: "Saving…",
      summaryPairInvalid: "Enter both summary provider and model IDs, or leave both blank.",
      integerInvalid: "Enter a safe whole number of at least {min}. Leave blank to clear the override.", ratioInvalid: "Enter a number greater than 0 and less than 1. Leave blank to clear the override.",
      selectionInvalid: "Choose a valid option. A custom multiplier must be a finite number greater than 0.",
      unavailable: "Configuration is not writable", saveFailed: "Save failed. Your edits have been kept.",
      overridden: "Overridden", reset: "Restore inheritance", unavailableHost: "The host does not serve this namespace",
      inherit: "Inherit · {value}", automatic: "Inherit when blank",
      auto: "Auto", on: "On", off: "Off", light: "Light", standard: "Standard", custom: "Custom", multiplier: "Custom positive multiplier",
      billMetered: "Metered", billLocal: "Local or free", billFlat: "Flat rate or subscription",
      engineAuto: "Auto routing", engineCloud: "Cloud cache billing", engineLocal: "Purely local", guardAuto: "Auto (GPT-6.2+ / Responses / signed thinking)", guardOn: "Force on", guardOff: "Off",
    });

    // Scope layout and colors to the two Live Compact form surfaces.
    const styles = `
      /* Keep DSH's save action next to the draft controls without replacing it. */
      div:has(> #live-compact-status) { flex-flow: row wrap; column-gap: 16px }
      div:has(> #live-compact-status) > :is(p, .lc-settings) { flex: 0 0 100% }
      div:has(> #live-compact-status) > .lc-foot { flex: 1 1 10rem }
      .lc-foot + div { margin-inline-start: auto; justify-content: flex-end; max-width: 100% }
      .lc-foot + div > button { flex: none }
      .lc-settings {
        --lc-line: color-mix(in srgb, currentColor 12%, transparent);
        --lc-muted: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 72%, transparent));
        --lc-soft: color-mix(in srgb, currentColor 5%, transparent);
        --lc-teal: color-mix(in srgb, currentColor 35%, #08a68d);
        --lc-plane: color-mix(in srgb, var(--lc-teal) 24%, var(--dsw-alias-bg-layer-1, Canvas));
        --lc-error: var(--dsw-alias-label-error, color-mix(in srgb, currentColor 30%, #ef4657));
        --lc-focus: var(--dsw-alias-state-business-primary, #528aff);
        --lc-pending: color-mix(in srgb, currentColor 36%, #df8814);
        container: lc-form / inline-size; min-width: 0; font: inherit; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere;
      }
      .lc-settings *, .lc-settings *::before, .lc-settings *::after { box-sizing: border-box; min-width: 0 }
      .lc-settings .lc-overview {
        position: relative; border: 1px solid color-mix(in srgb, var(--lc-teal) 21%, transparent); border-radius: 14px; padding: 16px 20px;
        background: linear-gradient(105deg,color-mix(in srgb, var(--lc-teal) 9%, transparent),var(--lc-soft));
      }
      .lc-settings .lc-heading { display: flex; gap: 16px; align-items: center; margin-inline-end: 110px }
      .lc-settings .lc-heading > svg { flex: none; color: var(--lc-teal) }
      .lc-settings .lc-title { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 10px; font-weight: 550 }
      .lc-settings .lc-title > span { font-size: 12px }
      .lc-settings .lc-title strong { font-size: 17px; font-weight: 620; letter-spacing: .01em }
      .lc-settings .lc-title span:not([class]) { font-weight: 400; color: var(--lc-muted) }
      .lc-settings .lc-layers { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 18px; margin-top: 4px; font-size: 12px }
      .lc-settings .lc-layer { display: inline-flex; align-items: center; gap: 6px }
      .lc-settings .lc-layer[data-on=false] { color: var(--lc-muted) }
      .lc-settings .lc-layer::before, .lc-settings .lc-select[data-enabled]::before {
        content: ""; width: 7px; height: 7px; border-radius: 50%; border: 1px solid currentColor; pointer-events: none;
      }
      .lc-settings .lc-layer[data-on=true]::before, .lc-settings .lc-select[data-enabled=true]::before {
        background: var(--lc-teal); border-color: var(--lc-teal);
      }
      .lc-settings .lc-more { color: var(--lc-muted); font-size: 12px }
      .lc-settings summary { cursor: pointer; list-style: none; display: flex; gap: 10px; align-items: center; width: fit-content; padding: 5px 2px; position: absolute; inset-inline-end: 20px; top: 15px }
      .lc-settings summary::-webkit-details-marker { display: none }
      .lc-settings summary::after, .lc-settings .lc-select::after {
        content: ""; width: 7px; height: 7px; border: solid currentColor; border-width: 0 1.5px 1.5px 0;
        transform: translateY(-2px) rotate(45deg); pointer-events: none;
      }
      .lc-settings .lc-line, .lc-settings .lc-pills { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px }
      .lc-settings .lc-split { justify-content: space-between }
      .lc-settings .lc-box { padding: 12px; background: var(--lc-soft); border-radius: 10px }
      .lc-settings .lc-origin-bar { display: inline-flex; align-items: center; gap: 6px; margin: 10px 0 2px; padding: 3px 10px; border-radius: 999px; font-size: .84em; font-weight: 600; opacity: .82; background: var(--lc-soft); border: 1px solid var(--lc-line) }
      .lc-settings .lc-fork-divider { display: flex; align-items: center; gap: 14px; margin: 36px 0 20px; padding: 10px 0 }
      .lc-settings .lc-fork-divider::before, .lc-settings .lc-fork-divider::after { content: ""; flex: 1 1 0; height: 4px; border-radius: 999px; background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--lc-teal) 75%, transparent)) }
      .lc-settings .lc-fork-divider::after { background: linear-gradient(90deg, color-mix(in srgb, var(--lc-teal) 75%, transparent), transparent) }
      .lc-settings .lc-fork-divider-badge { padding: 7px 18px; border-radius: 999px; font-size: .92em; font-weight: 700; letter-spacing: .03em; color: var(--lc-teal); border: 2px solid color-mix(in srgb, var(--lc-teal) 60%, transparent); background: color-mix(in srgb, var(--lc-teal) 12%, transparent); text-align: center }
      .lc-settings .lc-fork-zone { display: grid; gap: 14px; padding: 20px 22px; border-radius: 16px; border: 2px solid color-mix(in srgb, var(--lc-teal) 42%, transparent); border-inline-start: 6px solid var(--lc-teal); background: color-mix(in srgb, var(--lc-teal) 6%, transparent) }
      .lc-settings .lc-fork-head { display: grid; gap: 6px; padding-bottom: 12px; border-bottom: 1px solid color-mix(in srgb, var(--lc-teal) 25%, transparent) }
      .lc-settings .lc-fork-title { margin: 0; font-size: 1.12em; font-weight: 700 }
      .lc-settings .lc-fork-tag { padding: 2px 10px; border-radius: 999px; font-size: .82em; font-weight: 600; color: var(--lc-teal); border: 1px solid color-mix(in srgb, var(--lc-teal) 45%, transparent); background: color-mix(in srgb, var(--lc-teal) 12%, transparent) }
      .lc-settings .lc-fork-sub { margin: 4px 0 0; font-size: .95em; font-weight: 650; opacity: .92 }
      .lc-settings .lc-fork-subsep { border: 0; border-top: 1px dashed color-mix(in srgb, var(--lc-teal) 32%, transparent); margin: 4px 0 }
      .lc-settings details[open] summary::after { transform: translateY(2px) rotate(225deg) }
      .lc-settings .lc-more div { margin-top: 6px }
      .lc-settings .lc-more div:first-of-type { border-top: 1px solid var(--lc-line); margin-top: 14px; padding-top: 12px }
      .lc-settings .lc-tools { display: flex; gap: 12px; justify-content: space-between; align-items: center; margin: 18px 0 4px }
      .lc-settings .lc-nav, .lc-settings .lc-search { display: flex; align-items: center; border-radius: 10px; background: var(--lc-soft) }
      .lc-settings .lc-nav { gap: 2px; padding: 3px }
      .lc-settings .lc-nav button, .lc-settings .lc-link, .lc-settings .lc-remove, .lc-settings .lc-picker button {
        font: inherit; color: inherit; border: 0; padding: 0; background: none; cursor: pointer;
      }
      .lc-settings .lc-nav button { padding: 6px 15px; border-radius: 8px; font-size: 13px; color: var(--lc-muted); line-height: 20px }
      .lc-settings .lc-nav button[aria-pressed=true] {
        background: var(--dsw-alias-bg-layer-3, Canvas); color: var(--lc-teal); font-weight: 600;
        box-shadow: 0 1px 4px #00000012, 0 0 0 1px #00000008;
      }
      .lc-settings .lc-nav span { margin-inline-start: 5px; font-weight: 700 }
      .lc-settings .lc-search { color: var(--lc-muted); gap: 8px; padding: 0 11px; width: 205px }
      .lc-settings .lc-search svg { flex-shrink: 0 }
      .lc-settings .lc-search input { background: none; color: inherit; height: 36px; padding: 0; border: none; width: 100%; font: inherit }
      .lc-settings .lc-search input::placeholder { color: var(--lc-muted) }
      .lc-settings .lc-search:focus-within { outline: 2px solid var(--lc-focus); outline-offset: 1px }
      .lc-settings .lc-search input:focus { outline: none }
      .lc-settings [hidden] { display: none }
      .lc-settings h4 { margin: 18px 0 0; font-size: 13px; color: var(--lc-teal) }
      .lc-settings .lc-fields > * { border-bottom: 1px solid var(--lc-line) }
      .lc-settings .lc-row, .lc-settings .lc-number > div {
        display: grid; grid-template-columns: minmax(0, 1fr) clamp(188px, 31%, 256px);
        gap: 4px 24px; align-items: center; padding: 14px 0;
      }
      .lc-settings .lc-number > div > input { grid-area: 1 / 2 / 3 / 3; height: 36px; width: 100%; font-variant-numeric: tabular-nums }
      .lc-settings .lc-number > div > div { flex-wrap: wrap; gap: 4px 10px }
      .lc-settings .lc-number > div > div > div { flex: 0 1 auto }
      .lc-settings .lc-number button { color: var(--lc-teal) }
      .lc-settings .lc-number input::placeholder { color: var(--lc-muted) }
      .lc-settings .lc-fields label { font-weight: 550; font-size: 14px }
      .lc-settings .lc-ids { display: block; margin-top: 4px; font-family: monospace }
      @container lc-form (min-width: 720px) {
        .lc-settings .lc-pairs { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 0 26px }
        .lc-settings .lc-pairs > :last-child { grid-column: 1 / -1 }
        .lc-settings .lc-pairs > :not(:last-child) > div { display: flex; align-items: stretch; gap: 6px; padding: 12px 0 }
      }
      .lc-settings .lc-hint { font-size: 12px; color: var(--lc-muted); margin: 4px 0 0; line-height: 1.6 }
      .lc-settings .lc-link { font-weight: 500; font-size: 12px; color: var(--lc-teal); padding: 2px 0 }
      .lc-settings .lc-error, .lc-settings .lc-hint.lc-error, .lc-settings .lc-link.lc-error { color: var(--lc-error) }
      .lc-settings .lc-change, .lc-settings .lc-pending { color: var(--lc-pending); font-weight: 500 }
      .lc-settings .lc-change { margin-top: 5px; font-size: 12px }
      .lc-settings .lc-inputs, .lc-settings .lc-presets { display: grid; gap: 7px }
      .lc-settings .lc-picker { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; max-height: 120px; overflow: auto; padding: 4px; margin-inline-start: -4px }
      .lc-settings .lc-picker button { overflow-wrap: anywhere; font-size: 12px; padding: 3px 9px; border: 1px solid var(--lc-line); border-radius: 8px }
      .lc-settings .lc-picker button[aria-pressed=true] { color: var(--lc-teal); background: color-mix(in srgb, currentColor 9%, transparent); border-color: currentColor }
      .lc-settings .lc-presets > div { display: flex; align-items: center; gap: 5px }
      .lc-settings .lc-remove { font-size: 19px; line-height: 1; padding: 6px }
      .lc-settings .lc-presets .lc-link { justify-self: start }
      .lc-settings .lc-row:has(+ .lc-routes) { border: none; padding-bottom: 10px }
      .lc-settings .lc-routes { padding-bottom: 12px }
      .lc-settings .lc-disclosure {
        display: flex; align-items: center; gap: 10px; padding: 10px 15px 10px 12px; border: 0; border-radius: 9px;
        width: 100%; cursor: pointer; text-align: start; color: inherit; background: var(--lc-soft); font: inherit; font-size: 12px;
      }
      .lc-settings .lc-disclosure > svg { color: var(--lc-teal); flex: none }
      .lc-settings .lc-disclosure[aria-expanded=true] { border-radius: 9px 9px 0 0 }
      .lc-settings .lc-disclosure::after {
        content: ""; flex: none; width: 7px; height: 7px; border: solid var(--lc-muted); border-width: 0 1.5px 1.5px 0;
        transform: translateY(-2px) rotate(45deg);
      }
      .lc-settings .lc-disclosure[aria-expanded=true]::after { transform: translateY(2px) rotate(225deg) }
      .lc-settings .lc-route-title { flex: 1; font-size: 13px; font-weight: 550; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px }
      .lc-settings .lc-route-title span { font-size: 11px; font-weight: 450; padding: 0 6px; border: 1px solid var(--lc-line); border-radius: 5px; color: var(--lc-muted) }
      .lc-settings .lc-route-count { color: var(--lc-muted) }
      .lc-settings .lc-route-panel { background: var(--lc-soft); border-radius: 0 0 9px 9px; padding: 0 16px 12px }
      .lc-settings .lc-route-panel p { margin: 0 }
      .lc-settings .lc-route { display: grid; grid-template-columns: 1fr 1.3fr auto; gap: 5px 10px; align-items: end; padding-top: 4px }
      .lc-settings .lc-route label { display: block; font-size: 12px; margin-bottom: 5px }
      .lc-settings .lc-route .lc-remove { height: 36px; width: 32px; color: var(--lc-muted); border-radius: 8px }
      .lc-settings .lc-route .lc-error { grid-column: 1 / -1 }
      .lc-settings .lc-route-actions { display: flex; align-items: center; gap: 6px 16px; flex-wrap: wrap; font-size: 12px; color: var(--lc-muted) }
      .lc-settings .lc-route-actions .lc-link { white-space: nowrap }
      .lc-settings .lc-route-actions span { flex: 1 1 12rem }
      .lc-settings .lc-route .lc-remove:hover:enabled { background: var(--lc-soft); color: var(--lc-error) }
      .lc-settings .lc-disclosure:hover { background: color-mix(in srgb, currentColor 8%, transparent) }
      .lc-settings .lc-select { position: relative; display: flex; align-items: center }
      .lc-settings .lc-select::after { position: absolute; inset-inline-end: 14px; color: var(--lc-muted) }
      .lc-settings .lc-select[data-enabled]::before { position: absolute; inset-inline-start: 13px; color: var(--lc-muted) }
      .lc-settings .lc-inputs :is(select,input) {
        width: 100%; font: inherit; color: inherit; padding: 0 11px; height: 36px; border-radius: 8px; text-overflow: ellipsis;
        background: var(--dsw-alias-bg-layer-3, var(--lc-soft)); border: 1px solid var(--dsw-alias-border-l4, var(--lc-line));
      }
      .lc-settings .lc-inputs select { cursor: pointer; appearance: none; padding-inline-end: 32px }
      .lc-settings .lc-select[data-enabled] select { padding-inline-start: 29px }
      .lc-settings option { color: CanvasText; background: Canvas }
      .lc-settings .lc-inputs [aria-invalid=true] { border-color: var(--lc-error) }
      .lc-settings :is(select,input,summary,button):focus-visible { outline: 2px solid var(--lc-focus); outline-offset: 2px }
      .lc-settings .lc-inputs :disabled, .lc-settings button:disabled { cursor: not-allowed; opacity: .55 }
      .lc-settings .lc-empty, .lc-settings.lc-foot { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; color: var(--lc-muted); font-size: 12px; padding-top: 16px }
      .lc-settings.lc-foot { justify-content: space-between }
      .lc-settings.lc-foot > span { flex: 1 1 11rem }
      .lc-settings.lc-foot button + button { margin-inline-start: auto }
      .lc-settings .lc-empty { justify-content: center; padding: 32px 0 }
      @media (hover: hover) {
        .lc-settings .lc-link:hover:not(:disabled), .lc-settings summary:hover { text-decoration: underline }
        .lc-settings button[aria-pressed=false]:hover { background: var(--lc-soft) }
        .lc-settings .lc-inputs select:hover:enabled { border-color: var(--lc-muted) }
      }
      @container lc-form (max-width: 680px) {
        .lc-settings .lc-nav button { padding: 6px 9px }
        .lc-settings .lc-search { width: min(188px, 33%) }
        .lc-settings .lc-row, .lc-settings .lc-number > div { column-gap: 14px; padding: 12px 0 }
      }
      @container lc-form (max-width: 560px) {
        .lc-settings .lc-tools { flex-direction: column; align-items: stretch; gap: 8px; margin-top: 14px }
        .lc-settings .lc-search { width: auto }
        .lc-settings .lc-nav button { flex: 1; padding: 6px 3px }
        .lc-settings .lc-overview { padding: 14px }
        .lc-settings .lc-heading { gap: 10px; margin-inline-end: 90px }
        .lc-settings .lc-layers { column-gap: 12px }
        .lc-settings summary { inset-inline-end: 14px; top: 11px }
      }
      @container lc-form (max-width: 440px) {
        .lc-settings .lc-row, .lc-settings .lc-number > div { grid-template-columns: minmax(0,1fr); row-gap: 9px }
        .lc-settings .lc-number > div > input { grid-area: 3 / 1 }
        .lc-settings .lc-heading { margin-inline-end: 0 }
        .lc-settings summary { position: static; margin-top: 4px; padding-bottom: 0 }
        .lc-settings .lc-disclosure { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 4px 10px }
        .lc-settings .lc-disclosure > svg { display: none }
        .lc-settings .lc-disclosure::after { grid-column: 2; grid-row: 1 / 3 }
        .lc-settings .lc-route-panel { padding-inline: 12px }
        .lc-settings .lc-route-actions span { flex-basis: 100%; order: 1 }
        .lc-settings .lc-route-actions { justify-content: space-between }
        .lc-settings .lc-route { grid-template-columns: minmax(0,1fr) auto; gap: 8px }
        .lc-settings .lc-route > div { grid-column: 1 }
        .lc-settings .lc-route .lc-remove { grid-column: 2; grid-row: 1 / 3; align-self: center }
        .lc-settings .lc-route + .lc-route { margin-top: 6px; padding-top: 10px; border-top: 1px solid var(--lc-line) }
        .lc-settings .lc-nav { display: grid; grid-template-columns: 1fr 1fr }
        .lc-settings .lc-fork-zone { padding: 14px }
        .lc-settings .lc-fork-divider { gap: 8px; margin: 28px 0 16px }
      }
    `;

    function optionText(t, name, value) {
      if (name === "takeoverPresets") {
        if (Array.isArray(value)) return value.length ? t("somePresets") + " · " + value.join(", ") : t("noPresets");
        return t(OPTION_LABELS[name][value]);
      }
      if (typeof value === "boolean") return t(value ? "on" : "off");
      if (typeof value === "number") return String(value);
      if (name === "penroPreset" && value === "vnext") return t("latest");
      if (name === "appendOnlyReasoningGuard" && value === "auto") return t("auto");
      return t(OPTION_LABELS[name]?.[value] ?? value);
    }

    // An explicit choice can equal the inherited value and still be a real change.
    function selectionChange(t, state, name) {
      const field = state[name];
      if (!state.dirty || field.invalid) return;
      const saved = state.savedSelections[name];
      const draft = field.overridden ? parseSelection(name, field.text)?.value : undefined;
      if (JSON.stringify(saved) === JSON.stringify(draft)) return;
      const format = value => value === undefined
        ? t("inheritShort") + " (" + optionText(t, name, state.inherited[name]) + ")"
        : optionText(t, name, value);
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

    function focusAfterEdit(event, selector) {
      const form = event.currentTarget.closest(".lc-settings");
      requestAnimationFrame(() => form.querySelector(selector)?.focus());
    }

    function PresetSuggestions({ ids, disabled, load, onEdit, t }) {
      const [presets, setPresets] = React.useState([]);
      React.useEffect(() => {
        let active = true;
        load().then(list => { if (active) setPresets(list); });
        return () => { active = false; };
      }, [load]);
      if (!presets.length) return null;
      const toggle = id => {
        const selected = ids.filter(value => value.trim() && value.trim() !== id);
        if (!ids.some(value => value.trim() === id)) selected.push(id);
        onEdit(JSON.stringify(selected.length ? selected : [""]));
      };
      return h("div", { className: "lc-picker", role: "group", "aria-label": t("suggestions") },
        presets.map(({ id, name }) => {
          const checked = ids.some(value => value.trim() === id);
          return h("button", { key: id, type: "button", title: name ? name + " · " + id : id, disabled,
            "aria-pressed": checked, onClick: () => toggle(id) },
            checked && h("span", { "aria-hidden": true }, "✓ "), name || id);
        }));
    }

    // Keep the host's single array draft. An unfinished ID blocks save across both slots.
    function presetEditor(props, ids) {
      const { t, id, disabled, onEdit } = props;
      const edit = list => onEdit(JSON.stringify(list));
      return h("div", { className: "lc-presets" },
        ids.map((value, i) => h("div", { key: i },
          h("input", {
            id: id + "-" + i, type: "text", value, disabled, autoComplete: "off", placeholder: t("presetExample"),
            "aria-label": t("presetId") + " " + (i + 1), "aria-invalid": !value.trim(), "aria-describedby": id + "-hint",
            onChange: event => edit(ids.map((v, j) => i === j ? event.target.value : v)),
          }),
          ids.length > 1 && h("button", {
            type: "button", className: "lc-remove", disabled, "aria-label": t("removePreset") + " " + (i + 1),
            onClick: event => {
              edit(ids.filter((_, j) => i !== j));
              focusAfterEdit(event, "#" + id + "-" + Math.min(i, ids.length - 2));
            },
          }, "×"))),
        h("button", { type: "button", className: "lc-link", disabled: disabled || props.invalid,
          onClick: event => {
            edit([...ids, ""]);
            focusAfterEdit(event, "#" + id + "-" + ids.length);
          } }, "+ " + t("addPreset")));
    }

    function SettingsSelectField(props) {
      const { t, name, id, disabled, invalid, overridden, changeText } = props;
      const raw = name === "penroPreset" && props.text === "vnext" ? "latest" : props.text.trim();
      const custom = name === "foldConservatism" && (raw.startsWith("custom:") || (raw !== "" && Number.isFinite(Number(raw))));
      const ids = name === "takeoverPresets" && (overridden || invalid) ? presetIds(raw) : undefined;
      const value = !overridden && !invalid ? "" : custom ? "custom" : ids ? (ids.length ? "list" : "false") : raw;
      const customText = raw.startsWith("custom:") ? raw.slice(7) : custom ? raw : "";
      const describedBy = id + "-hint" + (changeText ? " " + id + "-change" : "");
      const change = event => {
        const next = event.target.value;
        if (!next) props.onReset();
        else if (next === "list") {
          props.onEdit(JSON.stringify(props.presetList?.length ? props.presetList : [""]));
          focusAfterEdit(event, "#" + id + "-0");
        } else if (next === "custom") {
          props.onEdit("custom:" + customText);
          focusAfterEdit(event, "#" + id + "-custom");
        } else props.onEdit(next);
      };
      return h("div", { className: "lc-row" },
        h("div", null,
          h("div", { className: "lc-title" },
            h("label", { htmlFor: id }, props.label),
            (overridden || invalid) && h("button", { type: "button", className: "lc-link", disabled,
              "aria-label": props.resetLabel + " · " + props.label, onClick: props.onReset }, props.resetLabel)),
          h("p", { id: id + "-hint", className: invalid ? "lc-error lc-hint" : "lc-hint", role: invalid ? "alert" : undefined },
            invalid ? props.invalidLabel : props.hint,
            !overridden && !invalid && props.inheritedIds?.length > 0 && h("span", { className: "lc-ids" }, props.inheritedIds.join(" · "))),
          value === "list" && !props.readOnly && h(PresetSuggestions, { t, ids, disabled, load: props.loadPresets, onEdit: props.onEdit }),
          changeText && h("div", { id: id + "-change", className: "lc-change", role: "status" }, changeText)),
        h("div", { className: "lc-inputs" },
          h("div", { className: "lc-select", "data-enabled": props.enabled },
            h("select", { id, value, disabled, "aria-invalid": invalid, "aria-describedby": describedBy, onChange: change },
              props.options.map(option => h("option", { key: option.value, value: option.value }, option.label)))),
          value === "list" && presetEditor(props, ids),
          value === "custom" && h("input", {
            id: id + "-custom", type: "number", min: 0, step: "any", value: customText, disabled, placeholder: props.customLabel,
            "aria-label": props.customLabel, "aria-invalid": invalid, "aria-describedby": describedBy,
            onChange: event => props.onEdit("custom:" + event.target.value),
          })));
    }

    function SettingsRoutesField(props) {
      const { t, id, open, disabled, inherited, guard, invalid, overridden } = props;
      const draft = overridden || invalid;
      const rows = readRoutes(draft ? props.text : JSON.stringify(inherited));
      const checked = rows && checkRoutes(rows);
      const status = !rows ? "routesInvalid" : invalid ? "groupError"
        : !rows.length ? (overridden && inherited.length ? "routesCleared" : "routesEmpty")
        : !draft ? "routesBase" : props.changed ? "routesDraft" : "routesCount";
      const edit = list => {
        // An empty override must mask inherited routes. With no base, removing
        // the last row should leave an unconfigured installation untouched.
        const text = JSON.stringify(list);
        if ((!list.length && !inherited.length && props.saved?.length !== 0) ||
            (props.saved === undefined && text === JSON.stringify(inherited))) props.onReset();
        else props.onEdit(text);
      };
      const reset = draft && h("button", {
        type: "button", className: "lc-link", disabled, "aria-label": props.resetLabel + " · " + props.label,
        onClick: event => { props.onReset(); focusAfterEdit(event, "#" + id); },
      }, props.resetLabel);
      const rowId = i => id + "-" + i;
      const input = (i, key, label) => {
        const value = rows[i][key];
        const error = checked[i].error;
        const bad = !!checked[i].errors[key];
        const inputId = rowId(i) + "-" + key;
        return h("div", null,
          h("label", { htmlFor: inputId }, t(label)),
          h("input", {
            id: inputId, type: "text", value, disabled, autoComplete: "off", spellCheck: false, autoCapitalize: "none",
            "aria-invalid": bad, "aria-describedby": error ? rowId(i) + "-error" : id + "-match",
            onChange: event => edit(rows.map((row, j) => i === j ? { ...row, [key]: event.target.value } : row)),
          }));
      };
      return h("div", { className: "lc-routes" },
        h("button", {
          type: "button", id, className: "lc-disclosure", "aria-expanded": open, "aria-controls": id + "-panel",
          onClick: () => props.setOpen(!open),
        },
        h("svg", { width: 17, height: 17, viewBox: "0 0 20 20", stroke: "currentColor", strokeWidth: 1.6, fill: "none", "aria-hidden": true },
          h("circle", { cx: 5, cy: 5, r: 2.3 }), h("circle", { cx: 15, cy: 5, r: 2.3 }),
          h("circle", { cx: 5, cy: 15, r: 2.3 }), h("path", { d: "M5 7.3v5.4M15 7.3c0 5-10 1-10 5.4" })),
        h("span", { className: "lc-route-title" }, props.label, h("span", null, t("advanced"))),
        h("span", { className: invalid || !rows ? "lc-error" : props.changed ? "lc-pending" : "lc-route-count" },
          t(status).replace("{n}", String(rows?.length ?? 0)),
          !open && rows?.length > 0 && !invalid && guard !== "auto" && " · " + t("routesInactiveShort"))),
        h("div", { id: id + "-panel", hidden: !open, className: "lc-route-panel" },
          open && rows && h("div", { className: "lc-inputs" },
            h("p", { className: "lc-hint", id: id + "-hint" }, props.hint),
            guard !== "auto" && h("p", { className: "lc-hint lc-pending", role: "status" },
              t("routesInactive").replace("{mode}", optionText(t, "appendOnlyReasoningGuard", guard))),
            checked.map(({ error }, i) => h("div", { key: i, className: "lc-route" },
              input(i, "provider", "routeProvider"), input(i, "model", "routeModel"),
              h("button", {
                type: "button", className: "lc-remove", disabled, title: t("removeRoute"), "aria-label": t("removeRoute") + " " + (i + 1),
                onClick: event => {
                  edit(rows.filter((_, j) => i !== j));
                  focusAfterEdit(event, "#" + (rows.length === 1 ? id + "-add" : rowId(Math.min(i, rows.length - 2)) + "-provider"));
                },
              }, "×"),
              error && h("p", { className: "lc-hint lc-error", id: rowId(i) + "-error", role: "alert" }, t(error)))),
            h("div", { className: "lc-route-actions" },
              h("button", {
                type: "button", id: id + "-add", className: "lc-link", disabled: disabled || invalid,
                onClick: event => {
                  edit([...rows, { provider: "", model: "" }]);
                  focusAfterEdit(event, "#" + rowId(rows.length) + "-provider");
                },
              }, "+ " + t("addRoute")),
              h("span", { id: id + "-match" }, t("routesMatch")), reset)),
          open && !rows && reset));
    }

    function SettingsPage(props) {
      const { t } = props;
      const state = props.useLiveCompact(snapshot => snapshot);
      const [section, setSection] = React.useState("basic");
      const [query, setQuery] = React.useState("");
      const [routesOpen, setRoutesOpen] = React.useState(false);
      if (props.view === "summary") return t("currentMode") + ": " + t(state.preview.mode);

      function renderField(name) {
        const common = {
          id: "live-compact-" + name, label: t(name + "Label"), hint: t(name + "Hint"),
          disabled: !state.writable || state.saving, resetLabel: t("reset"), ...state[name],
          onEdit: text => props.edit(name, text), onReset: () => props.resetField(name),
        };
        if (SUMMARY_IDS.includes(name)) return h(SettingsValueField, {
          ...common, key: name, numeric: false, placeholder: t("automatic"),
          overriddenLabel: t("overridden"), invalidLabel: t("summaryPairInvalid"),
        });
        if (name === ROUTES) return h(SettingsRoutesField, {
          ...common, key: name, t, numeric: false, open: routesOpen, setOpen: setRoutesOpen,
          inherited: state.inherited[name], saved: state.savedSelections[name],
          guard: state.preview.appendOnlyReasoningGuard, changed: state.changed.includes(name),
        });
        if (!Object.hasOwn(SELECT_DEFAULTS, name)) {
          const invalidLabel = name === "activeWorkHysteresis" ? t("activeWorkHysteresisHint")
            : name === "thresholdRatio" ? t("ratioInvalid") : t("integerInvalid").replace("{min}", String(NUMBER_MIN[name]));
          return h("div", { key: name, className: "lc-number" },
            h(SettingsValueField, { ...common, numeric: true, placeholder: t("automatic"), overriddenLabel: t("overridden"), invalidLabel }));
        }
        const toggle = Object.hasOwn(BOOLEAN_DEFAULTS, name);
        const inherited = state.inherited[name];
        const options = toggle ? ["true", "false"] : OPTIONS[name];
        const saved = state.savedSelections[name];
        return h(SettingsSelectField, {
          ...common, key: name, name, t, numeric: false, customLabel: t("multiplier"),
          changeText: selectionChange(t, state, name),
          loadPresets: props.loadPresets, readOnly: !state.writable,
          presetList: Array.isArray(saved) ? saved : Array.isArray(inherited) ? inherited : undefined,
          inheritedIds: Array.isArray(inherited) ? inherited : undefined,
          enabled: toggle ? String(state[name].overridden ? state[name].text === "true" : inherited) : undefined,
          invalidLabel: t(name === "takeoverPresets" ? "takeoverInvalid" : "selectionInvalid"),
          options: [
            { value: "", label: t("inherit").replace("{value}", () => optionText(t, name, inherited)) },
            ...options.map(value => ({ value, label: toggle ? t(value === "true" ? "on" : "off") : optionText(t, name, value) })),
            ...(name === "foldConservatism" ? [{ value: "custom", label: t("custom") }] : []),
          ],
        });
      }

      const search = query.trim().toLowerCase();
      const matches = (name, term) => [name, ...COPY[name].map(([label]) => label),
        ...(name === "firstStepPrefix" ? PREFIX_ALIASES : [])].some(s => s.toLowerCase().includes(term));
      const visibleKey = name => !search || matches(name, search);
      const searchFor = value => {
        setQuery(value);
        const term = value.trim().toLowerCase();
        if (term && matches(ROUTES, term) && !KEYS.some(name => name !== ROUTES && matches(name, term))) setRoutesOpen(true);
      };
      const forkVisible = FORK_KEYS.some(visibleKey);
      const firstError = [...GROUPS, { id: "fork", keys: FORK_KEYS }].find(group => group.keys.some(name => state[name].invalid));
      const show = id => { setQuery(""); setSection(id); };
      const revealError = event => {
        const root = event.currentTarget.closest(".lc-foot").parentElement;
        show(firstError.id === "fork" ? section : firstError.id);
        if (state[ROUTES].invalid) setRoutesOpen(true);
        requestAnimationFrame(() => {
          const group = root.querySelector("#live-compact-group-" + firstError.id);
          (group?.querySelector('input[aria-invalid="true"]') ?? group?.querySelector('[aria-invalid="true"]'))?.focus();
        });
      };
      const preview = state.preview;
      const layer = (label, on) => h("span", { className: "lc-layer", "data-on": String(on) },
        t(label), " · ", t(on ? "on" : "off"));
      const notice = state.saving ? "saving" : state.failed ? "saveFailed" : state.invalid ? "groupError"
        : !state.writable ? "unavailable" : state.dirty ? "draftLabel" : null;
      return h(SettingsForm, {
        state,
        labels: { unavailable: t("unavailableHost"), readOnly: t("unavailable"), saveFailed: t("saveFailed"), save: t("save"), saving: t("saving") },
        onSave: props.save, onDiscard: props.discard,
      },
      h("div", { id: "live-compact-status", role: "status", className: "lc-settings" },
        h("div", { className: "lc-overview" },
          h("div", { className: "lc-heading" },
            h("svg", { viewBox: "0 0 40 40", width: 40, height: 40, "aria-hidden": true, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinejoin: "round" },
              [preview.fold, preview.local, preview.ingress].map((on, i) =>
                h("path", { key: i, d: "M3 11 20 3 37 11 20 19Z", transform: "translate(0 " + (2 - i) * 9 + ")",
                  fill: "var(--lc-plane)", strokeOpacity: on ? 1 : 0.35, strokeDasharray: on ? undefined : "3 3" }))),
            h("div", null,
              h("div", { className: "lc-title" }, h("strong", null, t(preview.mode + "Short")), h("span", null, t("policy")), notice && h("span", {
                className: state.failed || state.invalid ? "lc-error" : "lc-pending",
              }, t(notice))),
              h("div", { className: "lc-layers" }, layer("ingressShort", preview.ingress), layer("localShort", preview.local), layer("foldShort", preview.fold)))),
          h("details", { className: "lc-more" },
            h("summary", null, t("moreInfo")),
            h("div", null, t("loaded")),
            h("div", null, t("currentMode") + ": " + t(preview.mode)),
            h("div", null, t("engineModeLabel") + ": " + t(OPTION_LABELS.engineMode[preview.engineMode])),
            h("div", null, t(preview.appendOnlyReasoningGuard === "off" ? "appendOff" : preview.appendOnlyReasoningGuard === "on" ? "appendOn" : "appendReady"),
              " · ", t("appendOnlyReasoningGuardLabel") + ": " + t(OPTION_LABELS.appendOnlyReasoningGuard[preview.appendOnlyReasoningGuard])),
            h("div", null, t("preSlim")),
            h("div", null, t("reviewHint"), " ", h("code", null, "npx dsh-live-compact stats --review"))))),
      h("style", null, styles),
      h("div", { id: "live-compact-upstream-header", className: "lc-settings" },
        h("span", { className: "lc-origin-bar" }, t("upstreamSectionTag"))),
      h("div", { className: "lc-settings" },
        h("div", { className: "lc-tools" },
          h("div", { className: "lc-nav", role: "group", "aria-label": t("sections") },
            GROUPS.map(({ id, keys }) => {
              const invalid = keys.some(name => state[name].invalid);
              return h("button", { key: id, type: "button", "aria-pressed": !search && id === section,
                "aria-controls": "live-compact-group-" + id, onClick: () => show(id) },
                t(id), (invalid || keys.some(name => state.changed.includes(name))) &&
                  h("span", { className: invalid ? "lc-error" : "lc-pending", "aria-label": t(invalid ? "groupError" : "draftLabel") }, invalid ? "!" : "•"));
            })),
          h("div", { className: "lc-search" },
            h("svg", { width: 16, height: 16, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.65, "aria-hidden": true },
              h("circle", { cx: 8.5, cy: 8.5, r: 5.75 }), h("path", { d: "m13 13 4.5 4.5", strokeLinecap: "round" })),
            h("input", { type: "search", "aria-label": t("search"), placeholder: t("search"), value: query,
              onChange: event => searchFor(event.target.value), onKeyDown: event => { if (event.key === "Escape") setQuery(""); } }))),
        GROUPS.map(({ id, keys }) => {
          const filtered = keys.filter(visibleKey);
          const visible = search ? filtered.length > 0 : id === section;
          return h("section", { key: id, id: "live-compact-group-" + id, hidden: !visible, "aria-label": t(id) },
            search && h("h4", null, t(id)),
            id === "limits" && !preview.local && h("p", { className: "lc-hint" }, t("cutsOff")),
            h("div", { className: !search && id === "limits" ? "lc-fields lc-pairs" : "lc-fields" }, filtered.map(renderField)));
        }),
        search && !KEYS.some(visibleKey) && h("div", { className: "lc-empty", role: "status" }, t("none"),
          h("button", { type: "button", className: "lc-link", onClick: () => setQuery("") }, t("clear")))),
      h("div", { id: "live-compact-fork-divider", hidden: !forkVisible, role: "separator", "aria-label": t("forkDividerBadge"), className: "lc-settings" },
        h("div", { className: "lc-fork-divider" },
          h("span", { className: "lc-fork-divider-badge" }, t("forkDividerBadge")))),
      h("div", { hidden: !forkVisible, id: "live-compact-group-fork", className: "lc-settings" },
        h("section", { id: "live-compact-fork-section", "aria-labelledby": "live-compact-fork-title", className: "lc-fork-zone" },
          h("div", { className: "lc-fork-head" },
            h("div", { className: "lc-line lc-split" },
              h("h3", { id: "live-compact-fork-title", className: "lc-fork-title" }, t("forkTitle")),
              h("span", { className: "lc-fork-tag" }, t("forkTag"))),
            h("div", { className: "lc-pills", style: { margin: "4px 0 2px" } },
              layer("precisePreviewShort", state.preview.precisePreview),
              layer("preciseQueryShort", state.preview.preciseQuery)),
            h("p", { className: "lc-hint", style: { margin: 0 } }, t("forkSubtitle"))),
          h("h4", { className: "lc-fork-sub" }, t("forkStorageTitle")),
          h(CapacityStatus, { t, revision: state.capacityRevision }),
          visibleKey("shadowMaxMiB") && renderField("shadowMaxMiB"),
          visibleKey("sqliteZstd") && renderField("sqliteZstd"),
          visibleKey("sqliteReclaim") && renderField("sqliteReclaim"),
          h("hr", { className: "lc-fork-subsep" }),
          h("h4", { className: "lc-fork-sub" }, t("forkOptTitle")),
          visibleKey("precisePreview") && renderField("precisePreview"),
          visibleKey("preciseQuery") && renderField("preciseQuery"),
          visibleKey("mixedPreview") && renderField("mixedPreview"),
          visibleKey("extendedReads") && renderField("extendedReads"),
          visibleKey("multiDiagnostics") && renderField("multiDiagnostics"),
          visibleKey("queryDetails") && renderField("queryDetails"),
          visibleKey("adaptivePreview") && renderField("adaptivePreview"))),
      h("div", { className: "lc-settings lc-foot" },
        firstError ? h("button", { type: "button", className: "lc-link lc-error", onClick: revealError }, t("badInput").replace("{name}", t(firstError.keys.find(name => state[name].invalid) + "Label")) + " →")
          : h("span", null, t("previewHint")),
        state.dirty && h("button", { type: "button", className: "lc-link", disabled: state.saving, onClick: props.discard }, t("discard"))));
    }

    return {
      inject: ["slots", "locale", "configForms"],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register("liveCompact", { zh, en }), "live-compact: settings dictionary");
        const scope = ctx.configForms.get(NS);
        registerLiveCompactPill(ctx, require, scope);
        // Older hosts can still edit preset IDs without the optional roster service.
        let readRoster;
        ctx.inject?.(["remote", "remote:agentPresets"], child => {
          child.effect(() => {
            readRoster = () => child.remote.agentPresets.list();
            return () => { readRoster = undefined; };
          }, "live-compact: preset roster");
        });
        async function loadPresets() {
          try {
            const result = await readRoster?.();
            if (result?.ok) return result.value.presets
              .filter(preset => preset.broken === undefined && typeof preset.id === "string" && preset.id.trim())
              .map(({ id, name }) => ({ id, name }));
          } catch {
            // Suggestions are optional. Keep unknown and manually entered IDs editable.
          }
          return [];
        }
        const specs = KEYS.map(name => SUMMARY_IDS.includes(name) ? summaryField(name)
          : name === ROUTES || Object.hasOwn(SELECT_DEFAULTS, name) ? selectionField(scope, name) : numberField(name));
        const model = new SettingsFormModel(scope, specs);
        const store = model.bind(() => {
          const fields = Object.fromEntries(KEYS.map(name => [name, model.field(name)]));
          const snapshot = scope.getSnapshot();
          const inherited = Object.fromEntries(Object.entries(SELECT_DEFAULTS).map(([name, fallback]) => [name, snapshot.base?.[name] ?? fallback]));
          inherited[ROUTES] = snapshot.base?.[ROUTES] ?? [];
          const effective = (name) => fields[name].overridden && !fields[name].invalid ? parseSelection(name, fields[name].text)?.value ?? inherited[name] : inherited[name];
          // An older trial may have saved just compactPrefix. Reflect the
          // server's fallback without writing an override during page load.
          const legacyPrefix = snapshot.user?.compactPrefix ?? snapshot.base?.compactPrefix;
          if (snapshot.base?.firstStepPrefix == null && typeof legacyPrefix === "boolean")
            inherited.firstStepPrefix = legacyPrefix;
          const local = effective("localCut"), ingress = effective("ingressOffload"), fold = effective("stageFold");
          const mode = local && ingress && fold ? "modeHybrid" : !local && ingress && fold ? "modePenro" : !local && ingress && !fold ? "modeIngress" : "modeCustom";
          const savedSelections = Object.fromEntries(Object.keys(inherited).map(name => [name, snapshot.user?.[name]]));
          const shell = model.shell();
          // Validate the pair on every draft projection, including the untouched partner.
          const incomplete = SUMMARY_IDS.filter(name => fields[name].text.trim()).length === 1;
          if (incomplete) {
            for (const name of SUMMARY_IDS) fields[name] = { ...fields[name], invalid: true };
          }
          const changed = shell.dirty ? specs.filter(({ field, format }) => {
            const draft = fields[field];
            return draft.invalid || (draft.overridden
              ? draft.text !== format(snapshot.value?.[field])
              : Object.hasOwn(snapshot.user ?? {}, field));
          }).map(spec => spec.field) : [];
          return { ...shell, invalid: shell.invalid || incomplete, ...fields, inherited, savedSelections, changed, capacityRevision: snapshot.revision,
            preview: { precisePreview: effective("precisePreview"), preciseQuery: effective("preciseQuery"), mode, local, ingress, fold, engineMode: effective("engineMode"), appendOnlyReasoningGuard: effective("appendOnlyReasoningGuard") } };
        });
        const actions = model.actions();
        const resetField = name => {
          if (SUMMARY_IDS.includes(name)) SUMMARY_IDS.forEach(id => actions.resetField(id));
          else actions.resetField(name);
        };
        const save = () => { if (!store.getSnapshot().invalid) return actions.save(); };
        ctx.effect(() => () => model.dispose(), "live-compact: form subscription");
        // Register independently so hosts without a bundle slot keep the component page.
        for (const [name, key] of [
          ["plugins.row.config", "dsh-live-compact#" + NS],
          ["plugins.bundle.config", "dsh-live-compact"],
        ]) {
          ctx.effect(() => ctx.configForms.whileServed([NS], () =>
            ctx.slots.inject(name, () => ctx.slots.register({
              name, key, locale: "liveCompact",
              inject: () => ({ hooks: { liveCompact: store }, ...actions, save, resetField, loadPresets }),
            }, SettingsPage))), "live-compact: " + name);
        }
      },
    };
  },
});
