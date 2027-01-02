/** 设置系统 */

const MiB = 1024 * 1024;
// All presets share one shadow root. Only the active root gate owns this setting.
let capacityConfig;
export function bindShadowCapacity(config) {
  const binding = { config };
  capacityConfig = binding;
  return () => { if (capacityConfig === binding) capacityConfig = undefined; };
}

export function sqliteOptions() {
  const config = capacityConfig?.config;
  return { sqliteZstd: plain(config?.sqliteZstd) === true, sqliteReclaim: plain(config?.sqliteReclaim) === true };
}

export function shadowCapacity(env = process.env) {
  const defaultBytes = 256 * MiB;
  const configured = plain(capacityConfig?.config?.shadowMaxMiB);
  const overrideMiB = Number.isSafeInteger(configured) && configured > 0 &&
    Number.isSafeInteger(configured * MiB) ? configured : null;
  const valid = n => Number.isSafeInteger(n) && n > 0 ? n : null;
  const bytes = valid(Math.floor(Number(env.SPINE_SHADOW_MAX_BYTES)));
  const mb = valid(Math.floor(Number(env.SPINE_SHADOW_MAX_MB) * MiB));
  const environmentBytes = bytes ?? mb;
  const environmentKey = bytes ? "SPINE_SHADOW_MAX_BYTES" : mb ? "SPINE_SHADOW_MAX_MB" : null;
  const effectiveBytes = overrideMiB ? overrideMiB * MiB : environmentBytes ?? defaultBytes;
  return { defaultBytes, environmentBytes, environmentKey, overrideMiB, effectiveBytes };
}

/** 静态兼容默认值。运行时由可用窗口决定未配置的起切和停切线。 */
export const DEFAULTS = Object.freeze({
  minTokens: 20000, // 兼容旧版读取接口，运行时默认随可用窗口调整
  keepRounds: 3, // 原处保留的最近已结束工具轮数
  keepRoundTokens: 32000, // 云端收尾停止线
  pointerTokens: 0, // 0 = 跟随 chunkMax
  chunkMin: 1000, // 不够这一刀就不切
  turnEndMinGain: 0, // 轮末净减下限，未显式设置时另用缓存倍率保护
  chunkMax: 32000, // 一刀上限，等于卡片轨道
  bigGate: 650000, // 兼容旧版读取接口，运行时默认跟随可用窗口
  cooldownMs: 0, // 0 = 只用 seq 一次性跳过
});

/** 旧的环境变量仍然有效，但只作为 config 缺席时的兜底。 */
export const ENV = Object.freeze({
  minTokens: "SPINE_MIN_TOKENS",
  bigGate: "SPINE_BIG_GATE",
  keepRounds: "SPINE_KEEP_ROUNDS",
  keepRoundTokens: "SPINE_KEEP_ROUND_TOKENS",
  pointerTokens: "SPINE_POINTER_TOKENS",
  chunkMin: "SPINE_CHUNK_MIN",
  turnEndMinGain: "SPINE_TURN_END_MIN_GAIN",
  chunkMax: "SPINE_CHUNK_MAX",
  cooldownMs: "SPINE_COOLDOWN_MS",
});

// volatile 字段的现值是 cosmokit 的取值对象，读之前先摊平。
const plain = (value) => (value && typeof value === "object" && typeof value.get === "function" ? value.get() : value);
const INHERITED_ARRAY_KEYS = new Set(["modelPolicies", "statelessResponsesRoutes", "presetEngines"]);

/** 预设加载时取得独立快照；未配置的 volatile 引用不能覆盖较低优先级的值。 */
export function configSnapshot(config = {}) {
  return Object.fromEntries(Object.entries(config ?? {}).flatMap(([key, value]) => {
    const current = plain(value);
    return current == null ? [] : [[key, current]];
  }));
}

export const ENGINE_DEFAULTS = Object.freeze({
  auto: true,
  thresholdRatio: 0.8,
  headroomTokens: 65536,
  retainTokens: 8192,
  compactionRetries: 0,
  maxOverflowRetries: 1,
});

const ENGINE_ENV = Object.freeze({
  thresholdRatio: "SPINE_THRESHOLD_RATIO",
  headroomTokens: "SPINE_HEADROOM_TOKENS",
  retainTokens: "SPINE_RETAIN_TOKENS",
});
export const HYBRID_DEFAULTS = Object.freeze({
  penroPreset: "latest", activeWorkHysteresis: 2,
  penroUsableWindow: 0, billingMode: "auto",
  firstStepPrefix: false, showStatusPill: true,
  precisePreview: false, preciseQuery: false,
  mixedPreview: false, extendedReads: false, multiDiagnostics: false, queryDetails: false, adaptivePreview: false,
  localCut: true, ingressOffload: true, ingressMinTokens: 0, stageFold: true, foldConservatism: "auto",
});

function bool(cfgVal, envVal, fallback) {
  const value = plain(cfgVal);
  if (typeof value === "boolean") return value;
  if (typeof envVal === "string") {
    if (/^(?:0|false|off|no)$/i.test(envVal.trim())) return false;
    if (/^(?:1|true|on|yes)$/i.test(envVal.trim())) return true;
  }
  return fallback;
}

export function routeSettings(config = {}, env = process.env) {
  const mode = plain(config?.engineMode);
  const guard = plain(config?.appendOnlyReasoningGuard) ?? env.SPINE_APPEND_ONLY_GUARD?.trim().toLowerCase();
  const routes = plain(config?.statelessResponsesRoutes);
  return {
    // Preserve absence so resolveEngine can still identify environment overrides.
    engineMode: ["auto", "local", "cloud"].includes(mode) ? mode : undefined,
    appendOnlyReasoningGuard: ["on", "off"].includes(guard) ? guard : "auto",
    statelessResponsesRoutes: Array.isArray(routes) ? routes : [],
  };
}

function cutOverrides(config, env) {
  const value = key => [finite(config?.[key]), finite(env?.[ENV[key]])].find(n => Number.isSafeInteger(n) && n > 0);
  const minTokens = value("minTokens"), bigGate = value("bigGate");
  return { minTokens, bigGate, minTokensExplicit: minTokens != null, bigGateExplicit: bigGate != null };
}

export function cutSettings(config = {}, env = process.env) {
  const { minTokens, bigGate, ...flags } = cutOverrides(config, env);
  return { ...readSettings(config, env), ...flags,
    minTokens: minTokens ?? DEFAULTS.minTokens, bigGate: bigGate ?? DEFAULTS.bigGate };
}

export function hybridSettings(config = {}, env = process.env) {
  const { minTokensExplicit, bigGateExplicit } = cutOverrides(config, env);
  const window = finite(config.penroUsableWindow) ?? finite(env?.SPINE_PENRO_USABLE_WINDOW) ?? finite(env?.PENRO_USABLE_WINDOW);
  const billing = plain(config.billingMode) ?? env?.SPINE_BILLING_MODE;
  const floor = finite(config.ingressMinTokens) ?? finite(env?.SPINE_INGRESS_MIN_TOKENS);
  const mode = plain(config.foldConservatism);
  const preset = plain(config.penroPreset) ?? env?.SPINE_PENRO_PRESET ?? env?.PENRO_PRESET;
  const hysteresis = finite(config.activeWorkHysteresis) ?? finite(env?.SPINE_ACTIVE_WORK_HYSTERESIS);
  return {
    minTokensExplicit, bigGateExplicit,
    penroUsableWindow: Number.isSafeInteger(window) && window >= 4096 ? window : HYBRID_DEFAULTS.penroUsableWindow,
    billingMode: ["auto", "metered", "local", "flat"].includes(billing) ? billing : HYBRID_DEFAULTS.billingMode,
    penroPreset: ["paper-v1", "experimental"].includes(preset) ? preset : HYBRID_DEFAULTS.penroPreset,
    activeWorkHysteresis: hysteresis > 0 ? hysteresis : HYBRID_DEFAULTS.activeWorkHysteresis,
    showStatusPill: bool(config.showStatusPill, undefined, HYBRID_DEFAULTS.showStatusPill),
    // One setting for both boundaries. Accept a compact-only trial config
    // when no canonical value was saved; an explicit false always wins.
    firstStepPrefix: bool(plain(config.firstStepPrefix) ?? config.compactPrefix,
      env?.SPINE_FIRST_STEP_PREFIX ?? env?.SPINE_COMPACT_PREFIX, HYBRID_DEFAULTS.firstStepPrefix),
    precisePreview: bool(config.precisePreview, env?.SPINE_PRECISE_PREVIEW, HYBRID_DEFAULTS.precisePreview),
    preciseQuery: bool(config.preciseQuery, env?.SPINE_PRECISE_QUERY, HYBRID_DEFAULTS.preciseQuery),
    mixedPreview: bool(config.mixedPreview, undefined, false),
    extendedReads: bool(config.extendedReads, undefined, false),
    multiDiagnostics: bool(config.multiDiagnostics, undefined, false),
    queryDetails: bool(config.queryDetails, undefined, false),
    adaptivePreview: bool(config.adaptivePreview, env?.SPINE_ADAPTIVE_PREVIEW, false),
    localCut: bool(config.localCut, env?.SPINE_LOCAL_CUT, true),
    ingressOffload: bool(config.ingressOffload, env?.SPINE_INGRESS_OFFLOAD, true),
    ingressMinTokens: Number.isSafeInteger(floor) && floor >= 0 ? floor : HYBRID_DEFAULTS.ingressMinTokens,
    stageFold: bool(config.stageFold, env?.SPINE_STAGE_FOLD, true),
    foldConservatism: ["light", "standard"].includes(mode) || (Number.isFinite(mode) && mode > 0) ? mode : "auto",
  };
}

const PLUGIN_KEYS = new Set([
  ...Object.keys(HYBRID_DEFAULTS), "compactPrefix", "sqliteZstd", "sqliteReclaim", "shadowMaxMiB", "takeoverPresets", "forceCurrentModel", "engineMode",
  "appendOnlyReasoningGuard", "statelessResponsesRoutes", "presetEngines", "summaryProfile", "implicitHeadroomTokens", ...Object.keys(DEFAULTS),
]);

const RETRY_KEYS = ["compactionRetries", "maxOverflowRetries"];

/** Peer-only options are read by the adapter, never passed to the stock validator. */
export function peerConfig(config = {}, stockSchema) {
  const fields = stockSchema?.dict ?? ENGINE_DEFAULTS;
  return Object.fromEntries(Object.entries(config).filter(([key]) =>
    PLUGIN_KEYS.has(key) || RETRY_KEYS.includes(key) || Object.hasOwn(fields, key)));
}

/** Read capabilities from the loaded host rather than assuming a release number. */
export function stockRetryKeys(stockSchema) {
  const fields = stockSchema?.dict ?? { compactionRetries: true, maxOverflowRetries: true };
  return RETRY_KEYS.filter((key) => Object.hasOwn(fields, key));
}

/** Translate only unsupported aliases; hosts exposing both retain independent budgets. */
export function normalizeRetryConfig(config = {}, stockSchema) {
  const supported = new Set(stockRetryKeys(stockSchema));
  const translate = (source) => {
    const next = { ...source };
    for (const key of RETRY_KEYS) {
      if (Object.hasOwn(next, key)) next[key] = plain(next[key]);
    }
    for (const key of RETRY_KEYS) {
      if (supported.has(key)) continue;
      const native = RETRY_KEYS.find((candidate) => supported.has(candidate));
      if (native && next[native] == null && next[key] != null) next[native] = next[key];
      delete next[key];
    }
    return next;
  };
  const next = translate(config);
  const policies = plain(next.modelPolicies);
  if (Array.isArray(policies)) next.modelPolicies = policies.map((policy) =>
    policy && typeof policy === "object" && !Array.isArray(policy) ? translate(policy) : policy);
  return next;
}

/** 只剥离本插件字段；其余字段（包括未知键）交给实际安装的 stock 校验。 */
export function engineConfig(config = {}, env = process.env, stockSchema) {
  const next = {};
  for (const [key, value] of Object.entries(normalizeRetryConfig(config, stockSchema))) {
    if (!PLUGIN_KEYS.has(key)) next[key] = plain(value);
  }
  const retryKeys = stockRetryKeys(stockSchema);
  for (const [key, fallback] of Object.entries(ENGINE_DEFAULTS)) {
    if (RETRY_KEYS.includes(key) && !retryKeys.includes(key)) continue;
    // retainRatio / retainTokens 是宿主互斥选项，不能用默认 token 数盖掉显式比例。
    if (key === "retainTokens" && next.retainRatio != null) continue;
    const envName = ENGINE_ENV[key];
    if (next[key] == null) next[key] = finite(envName ? env?.[envName] : undefined) ?? fallback;
  }
  return next;
}

export const finite = (value) => {
  const source = plain(value);
  if (typeof source !== "number" && typeof source !== "string") return undefined;
  if (typeof source === "string" && !source.trim()) return undefined;
  const number = Number(source);
  return Number.isFinite(number) ? number : undefined;
};

export function forceCurrentModel(config) {
  return plain(config?.forceCurrentModel) === true;
}

// Explicit zero opts out of both turn-end guards. Preserve absence through volatile config.
export function turnEndGainSetting(config = {}, env = process.env) {
  for (const raw of [config?.turnEndMinGain, env?.[ENV.turnEndMinGain]]) {
    const value = finite(raw);
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
}

export function readSettings(config = {}, env = process.env) {
  const next = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const envName = ENV[key];
    if (key === "turnEndMinGain") {
      next[key] = turnEndGainSetting(config, env) ?? fallback;
      continue;
    }
    const numeric = (value) => {
      const number = finite(value);
      return key === "keepRounds" && (!Number.isInteger(number) || number < 1) ? undefined : number;
    };
    next[key] =
      numeric(config?.[key]) ?? numeric(envName ? env?.[envName] : undefined) ?? fallback;
  }
  if (!next.pointerTokens) next.pointerTokens = next.chunkMax;
  return Object.freeze(next);
}

/**
 * 复用实际安装的 stock schema，保留宿主字段和校验，不修改原 schema。
 * 每个字段都要 .volatile()：宿主的设置界面只列出 volatile 字段，漏一个就整份表单不出现。
 * 数值字段不注入 schema 默认值，保留“未显式配置”的状态，运行时才解析环境变量和默认值。
 */
export function configSchema(z, stockSchema) {
  const count = (min) => z.number().step(1).min(min);
  const stockFields = stockSchema?.dict ?? {
    auto: z.boolean(),
    thresholdRatio: z.number(),
    headroomTokens: count(0),
    retainTokens: count(0),
    compactionRetries: count(0),
    summarizationProvider: z.string(),
    summarizationModel: z.string(),
  };
  return z.object({
    ...Object.fromEntries(Object.entries(stockFields).map(([key, field]) => {
      // Array schemas otherwise synthesize [] for absence, losing the distinction
      // from an explicit reset in a child preset or a live settings update.
      const optional = INHERITED_ARRAY_KEYS.has(key) ? z(field).default(undefined) : field;
      return [key, optional.meta?.volatile ? optional : z(optional).volatile()];
    })),
    ...Object.fromEntries(RETRY_KEYS.filter((key) => !Object.hasOwn(stockFields, key)).map((key) => [
      key, count(0).description("旧版宿主兼容设置；映射到宿主原生重试字段，原生字段显式值优先。").volatile(),
    ])),
    engineMode: z.union([z.const("auto"), z.const("cloud"), z.const("local")])
      .description("引擎模式：auto 自动选择，cloud 使用云端策略，local 使用本地策略。").volatile(),
    appendOnlyReasoningGuard: z.union([z.const("auto"), z.const("on"), z.const("off")])
      .description("追加式推理保护：auto 自动判断，on 启用，off 关闭。").volatile(),
    statelessResponsesRoutes: z.array(z.object({ provider: z.string().required(), model: z.string().required() })).default(undefined)
      .description("仅 auto：声明可完全无状态重放的 Responses 路由（精确 provider 和 model）。仅纯文本与工具调用历史可用，默认不声明。")
      .volatile(),
    takeoverPresets: z.union([z.boolean(), z.array(z.string())]).default(true)
      .description("接管官方预设中的压缩引擎；可填 false 或 preset ID 数组限制接管范围。修改后只影响新加载的预设，已有会话需重建。")
      .volatile(),
    forceCurrentModel: z.boolean()
      .description("强制官方大压缩跟随当前会话所选模型，覆盖专用摘要模型。开启后历史内容可能发送至新供应商。")
      .volatile(),
    // opt-in：默认不接管官方 Basic 与 dsh-live-compact 之外的任何引擎，保持原行为。
    presetEngines: z.array(z.object({
      name: z.string().required(),
      summary: z.union([z.const("native"), z.const("claude-code")]).default("native"),
    })).default(undefined)
      .description("可选：声明预设压缩组里可被本插件接管的派生压缩引擎（插件名），默认空不接管。summary=native 使用宿主原生摘要指令；claude-code 要求该引擎模组导出 CLAUDE_CODE_COMPACTION_INSTRUCTION 等约定，沿用它的 9 段式摘要与 <summary> 提取。对端声明 basic/weave/off 模式时让位。修改后只影响新加载或重建的预设。")
      .volatile(),
    // 内部字段也保持 volatile，避免破坏宿主表单；hidden 使它不出现在自动设置页。
    summaryProfile: z.string()
      .description("本次接管要沿用的摘要约定来源模组，由 presetEngines 的接管自动写入；留空用宿主原生摘要指令。")
      .hidden().volatile(),
    implicitHeadroomTokens: z.boolean().hidden().volatile(),
    showStatusPill: z.boolean().description("显示输入栏压缩状态。关闭后停止轮询，不影响压缩和命令。").volatile(),
    firstStepPrefix: z.boolean().description("前缀缓存优化（默认关闭）。新会话和独立子代理首轮优先写入共享指令，旧会话在下次原生大压缩后自动尝试复用已核实的指令和技能目录，不改写已有记录。").volatile(),
    precisePreview: z.boolean().description("精准入站预览（默认关闭）。开启后过滤源码、文件路径、零计数与异常捕获噪音，去 ANSI 并优先展示真实诊断；关闭即还原上游原版预览规则。").volatile(),
    preciseQuery: z.boolean().description("长行关键词按列回读（默认关闭）。开启后按关键词回读超长行时首屏直接定位命中列并返回 column 偏移，不影响无查询或显式列回读；关闭即还原上游原版从第 0 列分页。").volatile(),
    mixedPreview: z.boolean().description("混合 JSON 与补丁预览。列出日志中 JSON 的键、错误字段及补丁文件与区块位置。").volatile(),
    extendedReads: z.boolean().description("扩展只读保护。保护成功完成的 PTC 搜索、OpenViking 查询和指定 OPS 读取。").volatile(),
    multiDiagnostics: z.boolean().description("多条诊断。统计强诊断行，最多展示三条不同的诊断。").volatile(),
    queryDetails: z.boolean().description("回读命中详情。按列定位并统计本页命中，提示下一处位置。仅传入 ignoreCase 时忽略大小写。").volatile(),
    adaptivePreview: z.boolean().description("自适应预览，按回读概率与缓存写入倍率缩放摘录，默认关闭。").volatile(),
    localCut: z.boolean().description("启用本地确定性小切。默认 true（三层融合）适合前端调试、高频命令和测试循环，默认按可用窗口大小在本地修剪旧工具轮，无需模型摘要。跨多轮重构、排障或调研需要保留更多原文时，设为 false（原生 Penro Loop），停用轮中和轮末小切，保留动态归档和阶段折叠。").volatile(),
    ingressOffload: z.boolean().description("在工具结果进入上下文前归档大型文本。").volatile(),
    ingressMinTokens: count(0).description("工具结果动态归档的附加下限；0（默认）表示完全由 Penro 信息流缓存经济学动态计算。").volatile(),
    stageFold: z.boolean().description("允许按缓存收益提示折叠已完成阶段。").volatile(),
    penroUsableWindow: z.union([z.const(0), count(4096)])
      .description("Penro 可用窗口上限。留空或 0 自动跟随宿主，正整数至少 4096。").volatile(),
    billingMode: z.union(["auto", "metered", "local", "flat"].map(value => z.const(value)))
      .description("计费模式。自动识别、按量、本地或包月。本地和包月仅在窗口压力下压缩。").volatile(),
    penroPreset: z.union(["latest", "vnext", "paper-v1", "experimental"].map(value => z.const(value)))
      .description("Penro 策略。默认 latest（别名 vnext），可选择 paper-v1 或 experimental。").volatile(),
    activeWorkHysteresis: z.number().min(Number.MIN_VALUE)
      .description("活跃工作首次折叠的触发倍率。默认 2，paper-v1 固定为 2。").volatile(),
    foldConservatism: z.union([z.const("auto"), z.const("light"), z.const("standard"), z.number().min(Number.MIN_VALUE)])
      .description("折叠策略 auto、light、standard 或正数倍率。").volatile(),
    sqliteZstd: z.boolean().description("压缩新写入的原文及归档，默认关闭。").volatile(),
    sqliteReclaim: z.boolean().description("删除后限量回收 SQLite 空闲页，旧库需离线转换。").volatile(),
    shadowMaxMiB: count(1).max(Math.floor(Number.MAX_SAFE_INTEGER / MiB))
      .description("共享归档容量阈值（MiB），留空继承环境变量或默认 256 MiB。").volatile(),
    minTokens: count(1)
      .description("轮后小切的起点，留空时按可用窗口和阶段折叠状态计算。")
      .volatile(),
    keepRounds: count(1)
      .description("最近几个已结束的工具轮留在原文，至少 1 轮，默认 3。")
      .volatile(),
    keepRoundTokens: count(0)
      .description("云端收尾停止线，降到这个 token 数以下就不再切。")
      .volatile(),
    pointerTokens: count(0)
      .description("单个工具结果超过这个 token 数只留指针；0 = 跟随 chunkMax。")
      .volatile(),
    chunkMin: count(0)
      .description("一刀的最小量，不够就不切，避免每轮一张碎卡片。")
      .volatile(),
    turnEndMinGain: count(0)
      .description("留空时，缓存路由有余量时推迟重写量超过净减量 8 倍的批次。显式 0 关闭，正整数指定净减下限。")
      .volatile(),
    chunkMax: count(1)
      .description("一刀的最大量，和卡片轨道同为 32000。")
      .volatile(),
    bigGate: count(1)
      .description("小切停止线，留空时跟随 Penro 可用窗口。")
      .volatile(),
    cooldownMs: count(0)
      .description("官方压缩之后跳过小切的时间窗；0 = 只按事件序号跳过一次。")
      .volatile(),
  });
}
