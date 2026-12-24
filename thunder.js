/**
 * 雷霆路径。默认关闭，只有 SPINE_THUNDER=1 才走。
 * Thunder path. Off unless SPINE_THUNDER=1.
 * 只做一次模型读取。不要先附上全文再改成少发。
 * One model read only. Never attach the full history and then send less.
 */

const PROSE_TOKEN_CAP = 32000;
const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hangul}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u;

export function estimateThunderTokens(text) {
  let cost = 0;
  for (const character of String(text || "")) {
    cost += CJK_CHARACTER.test(character) ? 8 : character.length * 3;
  }
  return Math.ceil(cost / 12);
}

export function sharedPrefixLength(previous, next) {
  if (!previous || !next) return 0;
  const limit = Math.min(previous.length, next.length);
  let index = 0;
  const step = 64;
  while (index + step <= limit && previous.slice(index, index + step) === next.slice(index, index + step)) index += step;
  while (index < limit && previous[index] === next[index]) index += 1;
  return index;
}

// 前缀没变才考虑少发。变了就整段重发，不要先附上全文再改口。
// Send less only when the prefix is unchanged. If it changed, send the whole request.
export function decideThunder({ previous, next, modelKind, prefixTokens, attachMaxTokens = 80000 }) {
  if (!previous || !next) return "send-less";
  const shared = sharedPrefixLength(previous, next);
  const ratio = shared / Math.max(previous.length, 1);
  if (ratio < 0.9) return "send-less";
  if (modelKind === "27b" && (prefixTokens || 0) > attachMaxTokens) return "send-less";
  return "attach";
}

function limitProse(text, tokens) {
  // Twelfths of a token preserve the estimate at exact budget boundaries.
  const budget = Math.floor(tokens) * 12;
  let cost = 0;
  let end = 0;
  for (const character of text) {
    cost += CJK_CHARACTER.test(character) ? 8 : character.length * 3;
    if (cost > budget) return text.slice(0, end);
    end += character.length;
  }
  return text;
}

function limitProseTail(text, tokens) {
  const budget = Math.max(0, Math.floor(tokens)) * 12;
  let cost = 0;
  let start = text.length;
  while (start > 0) {
    let previous = start - 1;
    const unit = text.charCodeAt(previous);
    if (unit >= 0xdc00 && unit <= 0xdfff && previous > 0) {
      const lead = text.charCodeAt(previous - 1);
      if (lead >= 0xd800 && lead <= 0xdbff) previous--;
    }
    const character = text.slice(previous, start);
    cost += CJK_CHARACTER.test(character) ? 8 : character.length * 3;
    if (cost > budget) break;
    start = previous;
  }
  return text.slice(start);
}

function boundedEnds(value, tokens, tailRatio = 0.5) {
  const text = String(value || "");
  if (tokens <= 0) return "";
  if (text.length <= tokens * 4 && estimateThunderTokens(text) <= tokens) return text;
  const marker = "\n[... omitted ...]\n";
  const remaining = Math.max(0, Math.floor(tokens) - estimateThunderTokens(marker));
  if (!remaining) return limitProse(text, tokens);
  const tail = Math.floor(remaining * tailRatio);
  return limitProse(text, remaining - tail) + marker + limitProseTail(text, tail);
}

function factPriority(fact) {
  if (Number.isFinite(fact?.priority)) return fact.priority;
  const line = typeof fact === "object" ? String(fact?.line || "") : String(fact || "");
  const role = fact?.role;
  const important = /\b(?:must|never|required|constraint|decision|blocked|error|failed|next step)\b|\u5fc5\u987b|\u4e0d\u8981|\u7981\u6b62|\u4e0d\u80fd|\u4e0d\u5f97|\u53ea\u80fd|\u4fdd\u7559/i.test(line);
  return (role === "user" ? 4 : role === "tool" ? 0 : 2) + (important ? 4 : 0);
}

/** Bound the complete summary input, including serialized facts and framing. */
export function buildBoundedPreSlim({
  taskLine = "Continue the current task.",
  facts = [],
  uncovered = "",
  sourceText = uncovered,
  windowLimit = 1_048_576,
  estimateTokens = estimateThunderTokens,
} = {}) {
  const window = Number.isSafeInteger(windowLimit) && windowLimit > 0 ? windowLimit : 1_048_576;
  const cap = Math.min(120_000, Math.floor(window * 0.50));
  const measure = (text) => {
    const fast = estimateThunderTokens(text);
    const measured = estimateTokens(text);
    return Number.isFinite(measured) && measured >= 0 ? Math.max(fast, Math.ceil(measured)) : fast;
  };
  if (measure("") > cap) throw new RangeError("summary input budget is smaller than message framing");
  const buckets = new Map();
  for (let index = 0; index < facts.length; index++) {
    if (!facts[index]) continue;
    const priority = factPriority(facts[index]);
    if (!buckets.has(priority)) buckets.set(priority, []);
    buckets.get(priority).push(index);
  }
  const priorities = [...buckets.keys()].sort((a, b) => b - a);
  const render = (budget) => {
    const taskBudget = Math.min(512, Math.floor(budget * 0.04));
    const anchorBudget = Math.min(6_000, Math.floor(budget * 0.08));
    const dataBudget = Math.max(0, budget - taskBudget - anchorBudget);
    const factBudget = facts.length ? (uncovered ? Math.floor(dataBudget * 0.60) : dataBudget) : 0;
    const proseBudget = dataBudget - factBudget;
    const selected = [];
    const seen = new Set();
    let remaining = factBudget;
    selection: for (const priority of priorities) {
      const indexes = buckets.get(priority);
      for (let at = indexes.length - 1; at >= 0; at--) {
        const index = indexes[at];
        const fact = facts[index];
        const role = String(fact?.role || "unknown");
        const line = typeof fact === "object" ? String(fact.line || "") : String(fact);
        const key = `${role}\0${line}`;
        if (!line || seen.has(key)) continue;
        seen.add(key);
        const serialized = boundedEnds(`- [${role}] ${line}`, Math.min(2_048, remaining - 1), 0.65);
        const cost = estimateThunderTokens(serialized + "\n");
        if (!serialized || cost > remaining) break selection;
        selected.push({ index, serialized });
        remaining -= cost;
        if (remaining < 8) break selection;
      }
    }
    selected.sort((a, b) => a.index - b.index);
    return [
      "Current task:",
      boundedEnds(taskLine, taskBudget, 0.65),
      "Facts retained from the source (roles identify their origin):",
      selected.map((fact) => fact.serialized).join("\n") || "(none)",
      "Uncovered prose to summarize:",
      boundedEnds(uncovered, proseBudget, 0.70) || "(none)",
      "Transcript start and end anchors:",
      boundedEnds(sourceText, anchorBudget),
      "Omitted detail remains in the full local backup.",
    ].join("\n");
  };
  let budget = cap;
  while (budget > 0) {
    const text = render(budget);
    const cost = measure(text);
    if (cost <= cap) return text;
    budget = Math.floor(budget * Math.min(0.9, cap / cost));
  }
  // Very small windows may not even fit the section labels. Still enforce the
  // same total limit, retaining both source ends whenever framing permits it.
  let low = 0, high = cap, best = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const text = boundedEnds(sourceText || taskLine, middle);
    if (measure(text) <= cap) {
      best = text;
      low = middle + 1;
    } else high = middle - 1;
  }
  return best;
}

export function buildSendLess({ taskLine, uncovered, facts, proseTokens = PROSE_TOKEN_CAP }) {
  const kept = (facts || []).filter(Boolean).map((fact) => {
    if (typeof fact === "object" && fact !== null) {
      const role = String(fact.role || "unknown");
      const line = String(fact.line || "");
      return line ? `[${role}] ${line}` : "";
    }
    return `[unknown] ${String(fact)}`;
  }).filter(Boolean);
  const prose = limitProse(uncovered || "", proseTokens);
  return [
    taskLine || "Continue the current task.",
    "Facts already copied locally:",
    ...(kept.length ? kept.map((fact) => `- ${fact}`) : ["- (none)"]),
    "Uncovered prose to summarize:",
    prose || "(none)",
  ].join("\n");
}
