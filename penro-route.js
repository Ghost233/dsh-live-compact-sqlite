// Only inspect structured assistant items. Quoted tool output and ordinary
// reasoning text are not evidence of a signed or encrypted prefix.
const present = value => typeof value === "string" && value.trim().length > 0;

function protectedMessage(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return false;
  return message.content.some(block => {
    if (block?.type === "redacted_thinking") return true;
    if (block?.type === "thinking") return present(block.signature);
    return block?.type === "reasoning" && (present(block.encrypted_content) ||
      present(block.encryptedContent) || present(block.signature) || present(block.thinkingSignature));
  });
}

const surfaceChecks = new WeakMap();
function protectedSurface(session) {
  const surface = session.surface;
  const nodes = surface?.nodes;
  if (!nodes || !session.eventAt) return false;
  const generation = surface.contentGeneration ?? surface.replaceGeneration;
  const cached = surfaceChecks.get(session);
  const continuing = generation != null && cached?.generation === generation && cached.count <= nodes.length;
  if (continuing && cached.protected) return true;
  let found = false;
  for (let i = continuing ? cached.count : 0; i < nodes.length; i++) {
    const event = session.eventAt(nodes[i]);
    if (event?.type === "assistant/message" && protectedMessage(event.data.message)) {
      found = true;
      break;
    }
  }
  surfaceChecks.set(session, { generation, count: nodes.length, protected: found });
  return found;
}

function reasoningModel(model) {
  const name = String(model ?? "").split("/").at(-1);
  if (/^o[34](?:\b|[-_])/i.test(name)) return true;
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(name);
  return !!match && (+match[1] > 6 || (+match[1] === 6 && +match[2] >= 2));
}

function adapter(route) {
  return route?.api ?? route?.adapter?.id ?? route?.adapter ?? route?.apiType;
}

// Only these two synchronous decisions share a read. No state survives the call.
export function guardedEngine(engine, agent) {
  let layers;
  const readLayers = engine.hostService?.("ghostPerformanceFix")?.enabled("compactRoutes")
    ? () => layers ??= engine.providerLayers() : undefined;
  if (engine.appendOnlyGuard(agent, undefined, readLayers)) return;
  return engine.engineFor(agent, readLayers);
}

function configuredAdapter(engine, provider, model, readLayers) {
  const layers = readLayers ? readLayers() : engine.providerLayers?.();
  for (const layer of layers ?? []) {
    for (const config of [layer.override, layer.inherited]) {
      const entries = config?.providers ?? config?.config?.providers;
      const entry = Array.isArray(entries)
        ? entries.find(p => (p?.id ?? p?.provider ?? p?.name) === provider)
        : entries?.[provider];
      const models = entry?.models;
      const specific = Array.isArray(models) ? models.find(m => m?.id === model) : models?.[model];
      const api = adapter(specific) ?? adapter(entry);
      if (api) return api;
    }
  }
  return adapter(engine.listedProviders?.().find(p => (p.id ?? p.provider) === provider));
}

// A prepared agent-loop request may know its adapter before the durable
// header does. Retain only the route and a boolean, never the prompt.
const requests = new WeakMap();
export function appendOnlyReason(engine, agent, mode, options, selected, readLayers) {
  if (mode === "on") return "forced";
  if (mode === "off") return null;
  const { session } = agent;
  let header;
  try { header = session.requestHeader?.()?.config ?? session.requestContext?.(); } catch {}
  header ??= agent.options ?? {};
  const generation = session.surface?.contentGeneration ?? session.surface?.replaceGeneration;
  let request = requests.get(session);
  if (options) {
    request = {
      provider: options.provider ?? header.provider,
      model: options.model ?? header.model,
      api: adapter(options), generation,
      headerProvider: header.provider, headerModel: header.model, headerApi: adapter(header),
      protected: options.messages?.some(protectedMessage) ?? false,
    };
    requests.set(session, request);
  } else if (request && (request.generation !== generation || request.headerProvider !== header.provider ||
      request.headerModel !== header.model || request.headerApi !== adapter(header))) {
    requests.delete(session);
    request = undefined;
  }
  const current = options ?? selected ?? request ?? header;
  const provider = current.provider ?? header.provider;
  const model = current.model ?? header.model;
  const matches = route => route != null && route.model === model && route.provider === provider;
  if ((matches(request) && request.protected) || protectedSurface(session)) return "protected-replay";
  if (!reasoningModel(model)) return null;
  const api = adapter(current) ?? (matches(request) ? request.api : undefined) ??
    (matches(header) ? adapter(header) : undefined) ??
    (matches(agent.options) ? adapter(agent.options) : undefined) ??
    configuredAdapter(engine, provider, model, readLayers) ?? provider;
  return /^(?:openai-|magpie-)?responses$/i.test(api) ? "responses" : null;
}
