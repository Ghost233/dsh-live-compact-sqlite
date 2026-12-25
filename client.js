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
    // END GENERATED DOCK
    const NS = "compaction-spine";
    // Both plugin surfaces share these fields and one edit session.
    const CUT_THRESHOLDS = ["minTokens", "keepRounds", "pointerTokens"];
    const GROUPS = [
      { id: "archive", keys: ["ingressOffload", "ingressMinTokens", "stageFold", "penroPreset", "activeWorkHysteresis", "foldConservatism"] },
      { id: "limits", keys: ["chunkMin", "chunkMax", "turnEndMinGain", "keepRoundTokens", "bigGate", "cooldownMs"] },
      { id: "summary", keys: ["thresholdRatio", "headroomTokens", "retainTokens", "compactionRetries", "maxOverflowRetries", "forceCurrentModel"] },
    ];
    const KEYS = ["engineMode", "localCut", ...CUT_THRESHOLDS, "appendOnlyReasoningGuard", "firstStepPrefix",
      ...GROUPS.flatMap((group) => group.keys),
      "shadowMaxMiB", "precisePreview", "preciseQuery"];
    const BOOLEAN_DEFAULTS = {
      localCut: true, firstStepPrefix: false, precisePreview: false, preciseQuery: false, ingressOffload: true, stageFold: true, forceCurrentModel: false,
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
      localCut: [["启用本地确定性小切", "在本地裁剪较早的工具结果，无需调用摘要模型。"], ["Enable deterministic local cuts", "Trim older tool results locally without a summary request."]],
      firstStepPrefix: [["首轮前缀优化", "默认关闭。重载预设后，仅调整新会话和独立子代理的首轮指令顺序。缓存命中取决于服务商。"], ["First-step prefix optimization", "Off by default. After preset reload, reorders first-step instructions for new sessions and independent subagents only. Cache hits depend on the provider."]],
      precisePreview: [["精准入站预览", "默认关闭（沿用上游原版预览规则）。开启后过滤源码、路径、零计数与异常捕获噪音，去 ANSI 并优先展示真实诊断；关闭后还原原版行为（已挂载预设需重载生效）。"], ["Precise ingress preview", "Off by default (keeps upstream preview rules). When enabled, filters source, path, zero-count and exception-handler noise, strips ANSI and prioritizes concrete diagnostics; turn off to restore upstream behavior (reload mounted presets to apply)."]],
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
      turnEndMinGain: [["轮末批次净减下限", "默认 0 关闭；本地和云端均在窗口有余量且预计重写量大于净减量时推迟。"], ["Minimum turn-end token reduction", "Zero disables the floor. Local and cloud routes defer costly rewrites only with window headroom."]],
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
      upstreamSectionTag: "原版 Live Compact 设置（上游 v1.3.0）",
      forkDividerBadge: "▼ 以下为个人 SQLite 分支扩展（与上方原版完全隔离） ▼",
      forkTitle: "个人分支扩展 · Live Compact SQLite",
      forkTag: "个人分支独有 · 非上游原版",
      forkSubtitle: "以下设置仅属于你的个人 SQLite 分支，与上方上游 Live Compact v1.3.0 原版设置彻底分离。两项增强优化开关默认关闭，随时关闭或恢复继承即可完整还原上游原版行为。",
      forkStorageTitle: "SQLite 共享归档存储",
      forkOptTitle: "可选增强优化（可随时关闭还原原版）",
      precisePreviewShort: "精准入站预览",
      preciseQueryShort: "长行按列回读",
      latest: "latest", "paper-v1": "paper-v1", experimental: "experimental",
      loaded: "🟢 Live Compact v1.3.0 已加载",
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
      upstreamSectionTag: "Upstream Live Compact settings (v1.3.0)",
      forkDividerBadge: "▼ Personal SQLite Fork Extensions (Isolated From Upstream Above) ▼",
      forkTitle: "Personal Fork Extensions · Live Compact SQLite",
      forkTag: "Fork-only · Not upstream",
      forkSubtitle: "These settings belong exclusively to your personal SQLite fork and are separated from the upstream Live Compact v1.3.0 settings above. Both optimization toggles default to off and restore exact upstream behavior when turned off or reset.",
      forkStorageTitle: "SQLite shared archive storage",
      forkOptTitle: "Opt-in enhancements (reversible to upstream)",
      precisePreviewShort: "Precise preview",
      preciseQueryShort: "Anchored query",
      latest: "latest", "paper-v1": "paper-v1", experimental: "experimental",
      loaded: "🟢 Live Compact v1.3.0 loaded",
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
          h("hr", { className: "lc-fork-subsep" }),
          h("h4", { className: "lc-fork-sub" }, t("forkOptTitle")),
          renderField("precisePreview"),
          renderField("preciseQuery"))));
    }

    return {
      inject: ["slots", "locale", "configForms"],
      apply(ctx) {
        registerLiveCompactPill(ctx, require);
        const t = ctx.locale.bind("liveCompact");
        ctx.effect(() => ctx.locale.register("liveCompact", { zh, en }), "live-compact: settings dictionary");
        const scope = ctx.configForms.get(NS);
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
