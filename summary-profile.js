/**
 * 预设压缩引擎适配器（preset engine adapter）—— opt-in。
 *
 * DSH 允许预设在自己的隔离压缩组里放自定义压缩引擎。有的引擎（例如
 * dsh-claude-preset/compaction）继承官方 BasicCompactionEngine，只覆写了
 * summarize()：换掉末尾的压缩指令，并整理输出。dsh-live-compact 的大压缩最终
 * 也调用这个钩子，所以接管这类预设时可以保留它原本的摘要约定：调度、小切、
 * 归档由 dsh-live-compact 负责，官方摘要请求沿用对方的指令与输出整理。
 *
 * 这里刻意不做自动发现：
 * - 不修改内置的可接管名单。官方 @deepseek-ai/dsh-compaction-basic 与
 *   dsh-live-compact 的既有行为逐字不变。
 * - 只有用户在 live-compact 配置 `presetEngines` 里显式列出的引擎才会被接管。
 *   默认空列表 = 作者的原始行为，不认识的预设引擎照旧由原引擎自己服务。
 * - 对端若通过导出 resolveCompactionMode() 表达 basic / weave / off，一律让位。
 * - 只读取对端公开的模组导出，不修改对方的文件、配置或选项。
 */
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STOCK_ENGINE } from "./adapter.js";

const require = createRequire(import.meta.url);
const RESERVED_ENGINES = new Set([STOCK_ENGINE, "dsh-live-compact"]);

// 同步读取只为在改写预设配置之前拿到对方的模式与导出。对方的模组没有顶层 await，
// Node 24 的 require(esm) 可直接取导出；取不到时保守地不接管。
function readExportsSync(specifier) {
  try {
    if (specifier.startsWith("file:")) {
      // A filesystem path cannot preserve a URL's query or fragment.
      if (/[?#]/.test(specifier)) return undefined;
      specifier = fileURLToPath(specifier);
    }
    return require(specifier);
  } catch { return undefined; }
}

async function readExportsAsync(specifier) {
  try {
    return await import(isAbsolute(specifier) ? pathToFileURL(specifier).href : specifier);
  } catch { return undefined; }
}

function hasClaudeCodeInstruction(mod) {
  return typeof mod?.CLAUDE_CODE_COMPACTION_INSTRUCTION === "string"
    && mod.CLAUDE_CODE_COMPACTION_INSTRUCTION.trim().length > 0;
}

/**
 * 从 live-compact 配置读取用户显式声明的预设引擎。
 * @param config - 已摊平的 live-compact 配置（根配置）。
 * @returns `[{ name, summary }]`；`summary` 为 `"native"`（宿主原生摘要指令）或
 *          `"claude-code"`（沿用对端模组的 Claude Code 9 段式指令与输出整理）。
 */
export function presetEngineAdapters(config) {
  const raw = Array.isArray(config?.presetEngines) ? config.presetEngines : [];
  const adapters = [];
  const seen = new Set();
  for (const item of raw) {
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    if (!name || seen.has(name) || RESERVED_ENGINES.has(name) || name.startsWith("cordis:")) continue;
    seen.add(name);
    adapters.push({ name, summary: item.summary === "claude-code" ? "claude-code" : "native" });
  }
  return adapters;
}

function resolvePeerMode(mod, config) {
  if (typeof mod?.resolveCompactionMode !== "function") return undefined;
  // 与对方 apply() 读同一份设定：插件 config > 环境变量 > $DSH_HOME 的设置文件 > 默认。
  return mod.resolveCompactionMode(
    config && typeof config === "object" && !Array.isArray(config) ? config : {},
    process.env,
  );
}

/**
 * 判断预设里的引擎条目是否被用户声明为可接管，并读取它当前的状态。只读，不执行对端。
 * @returns `null` 表示未声明；否则 `{ name, summary, mode, ready }`。
 */
export function peerEngineProfile(engineName, entryConfig = {}, adapters = []) {
  const adapter = adapters.find((item) => item.name === engineName);
  if (!adapter) return null;
  const mod = readExportsSync(engineName);
  let mode;
  let ready = false;
  try {
    ready = mod !== undefined && (adapter.summary === "native" || hasClaudeCodeInstruction(mod));
    mode = resolvePeerMode(mod, entryConfig);
    // Configuration rewriting is synchronous. Observe rejected async resolvers
    // immediately, but never let a pending mode authorize takeover.
    if (mode && (typeof mode === "object" || typeof mode === "function") && typeof mode.then === "function") {
      Promise.resolve(mode).catch(() => {});
      mode = undefined;
      ready = false;
    }
  } catch {
    mode = undefined;
    ready = false;
  }
  // A missing resolver is valid only after the module itself loaded cleanly.
  // Failed inspection must never hide a peer's off/basic/weave preference.
  return Object.freeze({ name: adapter.name, summary: adapter.summary, mode, ready });
}

/**
 * 接管条件：用户已声明该引擎、摘要约定可用，且对端没有选择别的压缩方式。
 * 没有 resolveCompactionMode 的纯 Basic 派生引擎（mode === undefined）按声明接管；
 * 返回 basic / weave / off 等其它模式时让位给原引擎。
 */
export function profileAcceptsTakeover(profile) {
  return Boolean(profile) && profile.ready && (profile.mode === undefined || profile.mode === "claude");
}

const loaded = new Map();

/**
 * 读取并缓存一份摘要约定。返回纯数据与对端自己的纯函数，不保留对端 ctx。
 * @param specifier - 提供约定的引擎模组名，例如 `dsh-claude-preset/compaction`。
 * @returns `{ id, instruction, extract?, replaceInstruction? }`，不可用时为 `null`。
 */
export async function loadSummaryProfile(specifier) {
  if (typeof specifier !== "string" || !specifier) return null;
  if (loaded.has(specifier)) return loaded.get(specifier);
  const mod = readExportsSync(specifier) ?? await readExportsAsync(specifier);
  let profile = null;
  if (hasClaudeCodeInstruction(mod)) {
    profile = Object.freeze({
      id: specifier,
      instruction: mod.CLAUDE_CODE_COMPACTION_INSTRUCTION,
      extract: typeof mod.extractSummaryBlocks === "function" ? mod.extractSummaryBlocks : undefined,
      replaceInstruction: typeof mod.replaceTrailingCompactionInstruction === "function"
        ? mod.replaceTrailingCompactionInstruction
        : undefined,
    });
  }
  loaded.set(specifier, profile);
  return profile;
}
