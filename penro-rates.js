// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.

import { hostOf, isLocalHost } from "./plan.js";

// [uncachedIn, cachedIn, output] per 1M

/** Built-in reference cards: standard USD per million text tokens [input, cache read, output].
 * For metered routes, host-supplied priceRates or cost take precedence.
 * DeepSeek uses off-peak rates. Pass actual host prices for unlisted models or other tiers.
 * https://developers.openai.com/api/docs/pricing
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://ai.google.dev/gemini-api/docs/pricing
 * https://api-docs.deepseek.com/quick_start/pricing
 */
const MODEL_CATALOG = {
  "gpt-6.3-astra": { rates: [8, 0.4, 40] },
  "gpt-5.4": { rates: [2.5, 0.25, 15], pricingCliffTokens: 272000 },
  // DSH bundled pi-ai reference cards (zai, opencode-go, openrouter).
  "glm-5.3": { rates: [1.4, 0.26, 4.4] },
  "glm-5.3-flash": { rates: [0.15, 0.03, 0.5] },
  "qwen3.8-flash": { rates: [0.15, 0.016, 0.47] },
  hy3: { rates: [0.14, 0.035, 0.58] },
  hy4: { rates: [0.834, 0.042, 2.501] },
  "step-3.7-flash": { rates: [0.2, 0.04, 1.15] },
  "claude-opus-4-6": { rates: [5, 0.5, 25] },
  "claude-opus-4-7": { rates: [5, 0.5, 25] },
  "gpt-5.4-mini": { rates: [0.75, 0.075, 4.5] },
  "gpt-4.1-mini": { rates: [0.4, 0.1, 1.6] },
  "gpt-4o": { rates: [2.5, 1.25, 10] },
  "claude-sonnet-4-5": { rates: [3, 0.3, 15] },
  "claude-sonnet-4-6": { rates: [3, 0.3, 15] },
  // Subscription aliases use Gemini family ratios for policy decisions only.
  "gemini-helium": { rates: [1.25, 0.125, 10] },
  "gemini-pro-orchestrator-neon": { rates: [1.25, 0.125, 10] },
  "gemini-4-pro": { rates: [1.25, 0.125, 10] },
  "gemini-4-flash": { rates: [0.3, 0.03, 2.5] },
  "gemini-2.5-flash-lite": { rates: [0.1, 0.01, 0.4] },
  "gemini-2.5-flash": { rates: [0.3, 0.03, 2.5] },
  "gemini-2.5-pro": { rates: [1.25, 0.125, 10], pricingCliffTokens: 200000 },
  "deepseek-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4.1-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-pro": { rates: [0.66, 0.022, 1.98] },
};

// Strict calendar/preview snapshot suffixes: YYYY-MM-DD, YYYYMMDD, preview/exp-MM-DD, or MMDD.
const SNAPSHOT_SUFFIX =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

export function normalizeModelId(model) {
  const bare = model?.toLowerCase().split("/").at(-1) ?? "";
  if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
  return bare.replace(SNAPSHOT_SUFFIX, "");
}
export function resolvePricingCliff(model) {
  const key = normalizeModelId(model);
  return Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key].pricingCliffTokens : undefined;
}

export const LOCAL_COMPUTE_RATES = Object.freeze([10, 1, 25]);
export const UNLISTED_CLOUD_RATES = Object.freeze([1, 0.05, 5]);

const LOCAL_PROVIDERS = new Set([
  "ollama", "lmstudio", "lm-studio", "vllm", "llama.cpp", "llamacpp", "mlx", "sglang",
  "localai", "jan", "koboldcpp", "exo", "tabby", "strata", "local",
]);

export function isLocalProviderId(provider) {
  return typeof provider === "string" && LOCAL_PROVIDERS.has(provider.trim().toLowerCase());
}

function isLocalEngineEndpoint(raw, host) {
  return /^(?:unix|socket):/i.test(raw) || isLocalProviderId(host);
}

function endpointTransport(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return;
  // A bridge URI describes its transport, not the model's HTTP endpoint.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^(?:https?|unix|socket):/i.test(raw)) return;
  const host = hostOf(raw).replace(/\.$/, "");
  if (isLocalEngineEndpoint(raw, host)) return "local";
  if (host && isLocalHost(host)) return "address";
}

export function isLocalEndpointUrl(baseUrl) {
  return !!endpointTransport(baseUrl);
}

// Keep the strength of the hint across preset refreshes without storing URLs.
export function localTransport(route) {
  const local = route.engine === "local";
  if (route.transport === "local" || (local && route.source !== "address" && route.source !== "unknown"))
    return "local";
  let address = (local && route.source === "address") || route.transport === "address";
  for (const url of [route.baseUrl, route.baseURL, route.endpoint, route.url]) {
    if (!url) continue;
    const kind = endpointTransport(url);
    if (kind === "local") return kind;
    if (kind === "address") address = true;
  }
  if (address) return "address";
}

export function isZeroCostCard(cost) {
  return !!cost && cost.input === 0 && cost.output === 0 && (cost.cacheRead ?? 0) === 0;
}

function referenceCard(model) {
  const key = normalizeModelId(model);
  if (Object.hasOwn(MODEL_CATALOG, key)) return MODEL_CATALOG[key];
  if (/^deepseek-v4\b/.test(key)) return MODEL_CATALOG[/\bflash\b/.test(key) ? "deepseek-v4-flash" : "deepseek-v4-pro"];
  if (/^gemini-4-./.test(key)) return MODEL_CATALOG[key.includes("flash") ? "gemini-4-flash" : "gemini-4-pro"];
  if (/^(?:tencent-)?hy4\b/.test(key)) return MODEL_CATALOG.hy4;
}

const positiveRates = p => Array.isArray(p) && p.length === 3 &&
  Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]) &&
  p[0] > 0 && p[0] >= p[1] && p[1] >= 0 && p[2] >= 0;
const zeroRates = p => Array.isArray(p) && p.length === 3 && p[0] === 0 && p[1] === 0 && p[2] === 0;
const validHostCost = cost => !isZeroCostCard(cost) && positiveRates([cost?.input, cost?.cacheRead, cost?.output]);

export function resolveBillingRegime(route = {}, sources = []) {
  const { billingMode, cost, model, explicitRates = route.priceRates } = route;
  if (billingMode === "local" || billingMode === "free") return "local";
  if (billingMode === "flat" || billingMode === "subscription") return "flat";
  const hasPositiveTariff = (!isZeroCostCard(cost) && Number.isFinite(cost?.input) && cost.input > 0) || positiveRates(explicitRates);
  if (billingMode !== "metered") {
    for (const source of [route, ...sources]) {
      if (!source) continue;
      if (isLocalProviderId(source.provider) || isZeroCostCard(source.cost) ||
          zeroRates(source.priceRates) || zeroRates(source.explicitRates)) return "local";
      const transport = localTransport(source);
      if (transport === "local" || (transport === "address" && !hasPositiveTariff)) return "local";
    }
  }
  return validHostCost(cost) || positiveRates(explicitRates) || referenceCard(model) ? "known_cloud" : "unlisted_cloud";
}

export function resolvePriceRates(model, explicit, cost, options = {}) {
  const regime = options.regime ?? resolveBillingRegime({ ...options, model, explicitRates: explicit, cost });
  if (regime === "local" || regime === "flat") return [...LOCAL_COMPUTE_RATES];
  const card = referenceCard(model);
  const ratio = card ? card.rates[1] / card.rates[0] : 0.05;
  const priced = ([input, cached, output]) => [input, cached || ratio * input, output];
  if (explicit != null && !zeroRates(explicit)) {
    if (!positiveRates(explicit)) throw Error("Invalid priceRates");
    return priced(explicit);
  }
  if (cost) {
    const host = [cost.input, cost.cacheRead, cost.output];
    if (positiveRates(host)) return priced(host);
  }
  return [...(card?.rates ?? UNLISTED_CLOUD_RATES)];
}
