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
