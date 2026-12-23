window.__ModuleLoader__.load({
  id: "dsh-live-compact",
  factory(require) {
    const React = require("react");
    const { SettingsFormModel, settingsNumberField, SettingsForm, SettingsValueField } = require("@deepseek-ai/dsh-client-ui-primitives");
    const h = React.createElement;
    const NS = "compaction-spine";
    const GROUPS = [
      { id: "basic", keys: ["localCut", "minTokens", "pointerTokens", "keepRounds", "engineMode"] },
      {
        id: "advanced",
        keys: [
          "firstStepPrefix", "appendOnlyReasoningGuard",
          "ingressOffload", "ingressMinTokens", "stageFold", "foldConservatism",
          "chunkMin", "chunkMax", "turnEndMinGain", "keepRoundTokens", "bigGate", "cooldownMs",
          "thresholdRatio", "headroomTokens", "retainTokens", "compactionRetries", "maxOverflowRetries",
        ],
      },
    ];
    const KEYS = GROUPS.flatMap((group) => group.keys);
    const BOOLEAN_DEFAULTS = {
      localCut: true, firstStepPrefix: false, ingressOffload: true, stageFold: true, forceCurrentModel: false,
    };
    const SELECT_DEFAULTS = { ...BOOLEAN_DEFAULTS, engineMode: "auto", appendOnlyReasoningGuard: "auto", foldConservatism: "auto" };
    const OPTIONS = {
      engineMode: ["auto", "cloud", "local"],
      appendOnlyReasoningGuard: ["auto", "on", "off"],
      foldConservatism: ["auto", "light", "standard"],
    };
    const OPTION_LABELS = {
      engineMode: { auto: "engineAuto", cloud: "engineCloud", local: "engineLocal" },
      appendOnlyReasoningGuard: { auto: "guardAuto", on: "guardOn", off: "guardOff" },
    };
    const NUMBER_MIN = {
      minTokens: 1, pointerTokens: 0, keepRounds: 1, ingressMinTokens: 0, chunkMin: 0, chunkMax: 1,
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
          if (name === "thresholdRatio") return typeof value === "number" && value > 0 && value < 1 ? parsed : undefined;
          return Number.isSafeInteger(value) && value >= NUMBER_MIN[name] ? parsed : undefined;
        },
      };
    }

    const COPY = {
      localCut: [["启用本地确定性小切", "独立控制本地裁剪；继承项显示实际默认值。"], ["Enable deterministic local cuts", "Controls local trimming independently; inheritance shows the effective default."]],
      firstStepPrefix: [["首轮前缀优化", "默认关闭；启用后会调整首轮指令顺序。"], ["First-step prefix optimization", "Disabled by default; enabling changes the order of first-turn instructions."]],
      ingressOffload: [["大结果入站归档", "独立控制大工具结果的入站归档。"], ["Archive large results on ingress", "Controls archival of large tool results independently."]],
      ingressMinTokens: [["工具结果归档附加下限", "默认 0，由 Penro 动态计算。"], ["Additional ingress token floor", "Default 0 lets Penro calculate the threshold dynamically."]],
      stageFold: [["阶段折叠", "独立控制 Penro 阶段折叠。"], ["Stage folding", "Controls Penro stage folding independently."]],
      foldConservatism: [["折叠保守程度", "选择自动、轻度、标准，或输入大于 0 的自定义倍率。"], ["Fold conservatism", "Choose auto, light, standard, or a custom multiplier greater than 0."]],
      engineMode: [["运行模式", "自动选择、云端缓存计费或纯本地策略；三项独立开关保持当前选择。"], ["Engine mode", "Auto routing, cloud cache billing, or a purely local policy; the three independent switches stay as selected."]],
      appendOnlyReasoningGuard: [["Append-only 推理保护", "自动适配 GPT-6.2+、Responses 或带签名的 thinking；也可显式开启或关闭。"], ["Append-only reasoning guard", "Auto adapts to GPT-6.2+, Responses, or signed thinking; it can also be explicitly enabled or disabled."]],
      minTokens: [["起切 token 数", "默认 20000，至少为 1。"], ["Minimum tokens before cutting", "Default 20000; at least 1."]],
      pointerTokens: [["大结果只留指针", "默认 0，跟随单刀上限。"], ["Pointer-only result threshold", "Default 0 follows the maximum cut size."]],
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
      loaded: "🟢 Live Compact v1.2.4 已加载",
      currentMode: "当前模式预览", modeHybrid: "三层融合模式（入站归档 + 本地小切 + 阶段折叠）", modePenro: "Pure Penro 模式（入站归档 + 阶段折叠）", modeIngress: "仅入站归档模式", modeCustom: "自定义模式",
      appendReady: "GPT-6.2+ append-only 已就绪", appendOn: "GPT-6.2+ append-only 已强制开启", appendOff: "GPT-6.2+ append-only 已关闭", preSlim: "官方大压缩路径：自动 pre-slim 已开启",
      previewHint: "预览随当前编辑更新；保存后生效。", reviewHint: "查看压缩审查报告：",
      localCutScenario: "默认 true（三层融合）：适合前端 UI 构建调试、高频命令/测试循环与轻量 Flash 模型，20K 起零模型自动修剪旧工具轮，零摘要开销。设为 false（原生 Penro Loop 模式）：适合跨多轮深度架构重构、长链排障调研或希望保留更多前序推理原文的场景，完全由 Penro 信息流缓存经济学动态决定入站归档与阶段折叠。",
      takeoverPresets: "接管官方预设", takeoverHint: "填 true / false 或非空 JSON 数组（例如 [\"standard\"]）；留空恢复继承。保存后仅影响新加载的预设，已有会话需重建。",
      takeoverInvalid: "请输入 true、false 或由非空预设 ID 组成的非空 JSON 数组；留空清除覆盖。",
      basic: "常用", advanced: "高级设置", save: "保存", saving: "保存中…",
      integerInvalid: "请输入不小于 {min} 的安全整数；留空清除覆盖。", ratioInvalid: "请输入大于 0 且小于 1 的数字；留空清除覆盖。",
      selectionInvalid: "请选择有效选项；自定义倍率必须为大于 0 的有限数字。",
      unavailable: "当前配置不可写", saveFailed: "保存失败，修改已保留，请检查后重试。",
      overridden: "已覆盖", reset: "恢复继承", unavailableHost: "宿主没有提供这一项配置",
      inherit: "继承（实际默认：{value}）", forceTrue: "强制 true（开启）", forceFalse: "强制 false（关闭）",
      auto: "自动", cloud: "云端", local: "本地", on: "开启", off: "关闭", light: "轻度", standard: "标准", custom: "自定义", multiplier: "自定义正数倍率",
      engineAuto: "自动选择", engineCloud: "云端缓存计费", engineLocal: "纯本地", guardAuto: "自动（GPT-6.2+ / Responses / 带签名的 thinking）", guardOn: "强制开启", guardOff: "关闭",
    });
    const en = dictionary("en", {
      loaded: "🟢 Live Compact v1.2.4 loaded",
      currentMode: "Current mode preview", modeHybrid: "3-layer fusion mode (ingress archival + local cuts + stage folding)", modePenro: "Pure Penro Loop mode (ingress archival + stage folding)", modeIngress: "Ingress-only mode", modeCustom: "Custom mode",
      appendReady: "GPT-6.2+ append-only ready", appendOn: "GPT-6.2+ append-only forced on", appendOff: "GPT-6.2+ append-only disabled", preSlim: "Official summary path: auto pre-slim enabled",
      previewHint: "The preview follows your edits; save to apply them.", reviewHint: "Review compaction statistics:",
      localCutScenario: "Default true (3-layer hybrid): best for iterative UI/test loops and lightweight Flash models, trimming older tool rounds locally with zero LLM summary turns. Set false (Pure Penro Loop mode): best for multi-turn architectural refactors, deep investigations, or preserving longer raw reasoning chains under Penro's dynamic KV-cache economics.",
      takeoverPresets: "Take over official presets", takeoverHint: "Enter true / false or a nonempty JSON array such as [\"standard\"]; leave blank to inherit. Applies to newly loaded presets after saving; recreate existing sessions.",
      takeoverInvalid: "Enter true, false, or a nonempty JSON array of nonempty preset IDs; leave blank to clear the override.",
      basic: "Common", advanced: "Advanced", save: "Save", saving: "Saving…",
      integerInvalid: "Enter a safe whole number of at least {min}; leave blank to clear the override.", ratioInvalid: "Enter a number greater than 0 and less than 1; leave blank to clear the override.",
      selectionInvalid: "Choose a valid option; a custom multiplier must be a finite number greater than 0.",
      unavailable: "Configuration is not writable", saveFailed: "Save failed; your edits have been kept.",
      overridden: "Overridden", reset: "Restore inheritance", unavailableHost: "The host does not serve this namespace",
      inherit: "Inherit (effective default: {value})", forceTrue: "Force true (enabled)", forceFalse: "Force false (disabled)",
      auto: "Auto", cloud: "Cloud", local: "Local", on: "On", off: "Off", light: "Light", standard: "Standard", custom: "Custom", multiplier: "Custom positive multiplier",
      engineAuto: "Auto routing", engineCloud: "Cloud cache billing", engineLocal: "Purely local", guardAuto: "Auto (GPT-6.2+ / Responses / signed thinking)", guardOn: "Force on", guardOff: "Off",
    });

    function SettingsSelectField(props) {
      const raw = props.text.trim();
      const custom = props.custom && (raw.startsWith("custom:") || (raw !== "" && Number.isFinite(Number(raw))));
      const value = !props.overridden && !props.invalid ? "" : custom ? "custom" : raw;
      const customText = raw.startsWith("custom:") ? raw.slice(7) : custom ? raw : "";
      const hintId = `${props.id}-hint`;
      return h("div", { style: { display: "grid", gap: 6, padding: "8px 0" } },
        h("label", { htmlFor: props.id }, props.label,
          props.overridden && h("span", { style: { marginLeft: 8 }, "data-overridden": true }, props.overriddenLabel)),
        h("select", {
          id: props.id, value, disabled: props.disabled, "aria-invalid": props.invalid, "aria-describedby": hintId,
          style: { font: "inherit", padding: 8, width: "100%" },
          onChange: (event) => {
            const next = event.target.value;
            if (!next) props.onReset();
            else props.onEdit(next === "custom" ? `custom:${customText}` : next);
          },
        }, props.options.map((option) => h("option", { key: option.value, value: option.value }, option.label))),
        value === "custom" && h("input", {
          id: `${props.id}-custom`, type: "number", min: 0, step: "any", value: customText, disabled: props.disabled,
          "aria-label": props.customLabel, "aria-invalid": props.invalid, "aria-describedby": hintId,
          onChange: (event) => props.onEdit(`custom:${event.target.value}`),
        }),
        h("p", { id: hintId, role: props.invalid ? "alert" : undefined }, props.invalid ? props.invalidLabel : props.hint),
        props.overridden && h("button", { type: "button", disabled: props.disabled, onClick: props.onReset }, props.resetLabel));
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
            : [...OPTIONS[name], ...(name === "foldConservatism" ? ["custom"] : [])].map(value => ({ value, label: t(OPTION_LABELS[name]?.[value] ?? value) }))),
        ] : undefined;
        return h(select ? SettingsSelectField : SettingsValueField, {
          key: name, id: `live-compact-${name}`, label: t(`${name}Label`), hint: t(`${name}Hint`),
          numeric: !select, options, custom: name === "foldConservatism", customLabel: t("multiplier"),
          disabled: !state.writable || state.saving,
          overriddenLabel: t("overridden"), resetLabel: t("reset"),
          invalidLabel: select ? t("selectionInvalid") : name === "thresholdRatio" ? t("ratioInvalid") : t("integerInvalid").replace("{min}", String(NUMBER_MIN[name])),
          ...state[name],
          onEdit: (text) => props.edit(name, text), onReset: () => props.resetField(name),
        });
      }
      const section = (group) => group.keys.flatMap((name) => name === "localCut"
        ? [renderField(name), h("p", { key: "localCutHint" }, t("localCutScenario"))] : [renderField(name)]);
      return h(SettingsForm, {
        state,
        labels: { unavailable: t("unavailableHost"), readOnly: t("unavailable"), saveFailed: t("saveFailed"), save: t("save"), saving: t("saving") },
        onSave: props.save, onDiscard: props.discard,
      },
      h("div", { id: "live-compact-status", role: "status", "aria-live": "polite", style: { padding: 12, border: "1px solid currentColor", borderRadius: 8 } },
        h("strong", null, t("loaded")),
        h("p", null, `${t("currentMode")}: ${t(state.preview.mode)}`),
        h("p", null, `${t("engineModeLabel")}: ${t(OPTION_LABELS.engineMode[state.preview.engineMode])}`),
        h("p", null, `${t(state.preview.appendOnlyReasoningGuard === "off" ? "appendOff" : state.preview.appendOnlyReasoningGuard === "on" ? "appendOn" : "appendReady")} · ${t("appendOnlyReasoningGuardLabel")}: ${t(OPTION_LABELS.appendOnlyReasoningGuard[state.preview.appendOnlyReasoningGuard])}`),
        h("p", null, t("preSlim")), h("p", null, t("previewHint")),
        h("p", null, t("reviewHint"), " ", h("code", null, "npx dsh-live-compact stats --review"))),
      h("h4", null, t("basic")),
      h(SettingsValueField, {
        id: "live-compact-takeoverPresets", label: t("takeoverPresets"), hint: t("takeoverHint"), numeric: false,
        disabled: !state.writable || state.saving, overriddenLabel: t("overridden"), resetLabel: t("reset"), invalidLabel: t("takeoverInvalid"),
        ...state.takeoverPresets,
        onEdit: (text) => props.edit("takeoverPresets", text), onReset: () => props.resetField("takeoverPresets"),
      }),
      section(GROUPS[0]),
      h("details", null, h("summary", null, t("advanced")), section(GROUPS[1]), renderField("forceCurrentModel")));
    }

    return {
      inject: ["slots", "locale", "configForms"],
      apply(ctx) {
        const t = ctx.locale.bind("liveCompact");
        ctx.effect(() => ctx.locale.register("liveCompact", { zh, en }), "live-compact: settings dictionary");
        const scope = ctx.configForms.get(NS);
        const names = ["forceCurrentModel", ...KEYS];
        const specs = [PRESET_FIELD, ...names.map(name => Object.hasOwn(SELECT_DEFAULTS, name) ? selectionField(scope, name) : numberField(name))];
        const model = new SettingsFormModel(scope, specs);
        const store = model.bind(() => {
          const fields = Object.fromEntries(names.map(name => [name, model.field(name)]));
          const inherited = Object.fromEntries(Object.entries(SELECT_DEFAULTS).map(([name, fallback]) => [name, scope.getSnapshot().base?.[name] ?? fallback]));
          const effective = (name) => fields[name].overridden && !fields[name].invalid ? parseSelection(name, fields[name].text)?.value ?? inherited[name] : inherited[name];
          const local = effective("localCut"), ingress = effective("ingressOffload"), fold = effective("stageFold");
          const mode = local && ingress && fold ? "modeHybrid" : !local && ingress && fold ? "modePenro" : !local && ingress && !fold ? "modeIngress" : "modeCustom";
          return { ...model.shell(), ...fields, takeoverPresets: model.field("takeoverPresets"), inherited,
            preview: { mode, engineMode: effective("engineMode"), appendOnlyReasoningGuard: effective("appendOnlyReasoningGuard") } };
        });
        ctx.effect(() => () => model.dispose(), "live-compact: form subscription");
        ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject("plugins.row.config", () => ctx.slots.register(
          {
            name: "plugins.row.config", key: "dsh-live-compact#compaction-spine", locale: "liveCompact",
            inject: () => ({ hooks: { liveCompact: store }, ...model.actions() }),
          },
          SettingsPage,
        ))), "live-compact: settings page");
      },
    };
  },
});
