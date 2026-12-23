// Observations never participate in admission, retry, or pressure decisions.
import { appendCutUsage, drainRewrite, readCutUsage, shadowDirectory } from "./shadow.js";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const valid = (u) => u && [u.input, u.read, u.write, u.output].every(count) &&
  count(u.input + u.read + u.write + u.output) && u.input + u.read + u.write > 0;

function sample(data) {
  const source = data.message?.source;
  const u = data.usage;
  if (!source?.provider || !source.model || data.interrupted || !u) return;
  const tokens = { input: u.inputTokens, read: u.cacheReadTokens ?? 0, write: u.cacheWriteTokens ?? 0, output: u.outputTokens };
  if (!valid(tokens)) return;
  // Some adapters omit zero counters. Without a reconciling total, an absent
  // cache-read counter is unknown, not an observed miss.
  const total = tokens.input + tokens.read + tokens.write + tokens.output;
  if ((u.totalTokens !== undefined || u.cacheReadTokens == null) && u.totalTokens !== total) return;
  return { provider: source.provider, model: source.model, tokens };
}

export function observeUsage(state, session, event) {
  if (!state || (event.type !== "assistant/message" && event.type !== "assistant/attempt")) return;
  const pending = state.pendingCutUsage;
  state.pendingCutUsage = undefined;
  const previous = state.lastCutUsage;
  state.lastCutUsage = undefined;
  if (process.env.SPINE_OBSERVE_CUTS !== "1") return;
  const current = event.type === "assistant/message" ? sample(event.data) : undefined;
  state.lastCutUsage = current;
  if (!pending || pending.root !== shadowDirectory()) return;
  const { batch, generation } = pending;
  if (previous && current && generation === session.surface.contentGeneration &&
      previous.provider === current.provider && previous.model === current.model) {
    batch.before = previous.tokens;
    batch.after = current.tokens;
  }
  appendCutUsage(pending.root, batch);
}

export function observeBatch(state, session, notes, trigger) {
  if (process.env.SPINE_OBSERVE_CUTS !== "1") return;
  const root = shadowDirectory();
  const cuts = notes.filter((n) => n.kind === "cut" && n.saved > 0);
  if (!cuts.length) return;
  // Two batches before the next request cannot both claim its usage.
  const prior = state.pendingCutUsage;
  if (prior) {
    state.lastCutUsage = undefined;
    if (prior.root === root) appendCutUsage(root, prior.batch);
  }
  state.pendingCutUsage = {
    root, generation: session.surface.contentGeneration,
    batch: { v: 1, trigger, cuts: cuts.length, saved: cuts.reduce((n, cut) => n + cut.saved, 0), rewrite: drainRewrite(cuts) },
  };
}

function bucket() {
  const usage = () => ({ input: 0, read: 0, write: 0, output: 0 });
  return { batches: 0, cuts: 0, paired: 0, saved: 0, rewrite: 0, before: usage(), after: usage() };
}

function add(to, from) {
  for (const key of ["input", "read", "write", "output"]) to[key] += from[key];
}

export function economics(dir, args) {
  const options = args.filter((arg) => arg !== "--json");
  const flag = (key) => options.find((s) => s.startsWith(key + "="))?.slice(key.length + 1);
  const fields = flag("--prices")?.split(",");
  const rates = fields?.map(Number);
  const calls = Number(flag("--calls") ?? 1);
  if (options.length !== Number(!!rates) + Number(flag("--calls") !== undefined) ||
      (flag("--calls") !== undefined && !rates) || !count(calls) || !calls || calls > 1000000 ||
      (rates && (rates.length !== 4 || fields.some((x) => !x.trim()) ||
        rates.some((p) => !Number.isFinite(p) || p < 0 || p > 1000000))))
    throw Error("Expected --prices=input,read,write,output (USD/M) [--calls=1..1000000] [--json]");
  const report = { "mid-turn": bucket(), "turn-end": bucket(), skippedRows: 0 };
  if (rates) report.scenario = { usdPerMillion: rates, calls };
  for (const line of readCutUsage(dir)) {
    let row;
    try { row = JSON.parse(line); } catch {}
    if (row?.v !== 1 || !["mid-turn", "turn-end"].includes(row.trigger) ||
        ![row.cuts, row.saved, row.rewrite].every(count) || !row.cuts || !row.saved ||
        ((row.before !== undefined || row.after !== undefined) && !(valid(row.before) && valid(row.after)))) {
      report.skippedRows++;
      continue;
    }
    const group = report[row.trigger];
    group.batches++;
    group.cuts += row.cuts;
    group.saved += row.saved;
    group.rewrite += row.rewrite;
    if (row.before) {
      group.paired++;
      add(group.before, row.before);
      add(group.after, row.after);
    }
    if (rates) {
      const [input, read, write] = rates;
      // Scenario: retained tokens would have been hits; the changed suffix
      // pays the higher of miss/write once instead of a cache hit.
      const penalty = row.rewrite * Math.max(0, Math.max(input, write) - read);
      const perCall = row.saved * read;
      const scenario = group.projection ??= { breakEvenBatches: 0, projectedNetUSD: 0 };
      if (calls * perCall >= penalty) scenario.breakEvenBatches++;
      scenario.projectedNetUSD += (calls * perCall - penalty) / 1e6;
    }
  }
  for (const group of [report["mid-turn"], report["turn-end"]]) {
    if (group.projection) {
      const [input, read, write] = rates;
      const premium = group.rewrite * Math.max(0, Math.max(input, write) - read);
      group.projection.breakEvenCalls = !premium ? 0 : read ? Math.ceil(premium / (group.saved * read)) : null;
    }
    for (const u of [group.before, group.after]) {
      const prompt = u.input + u.read + u.write;
      u.cacheHitRate = prompt ? u.read / prompt : null;
      if (rates) u.estimatedUSD = group.paired ?
        (u.input * rates[0] + u.read * rates[1] + u.write * rates[2] + u.output * rates[3]) / 1e6 : null;
    }
  }
  return report;
}
