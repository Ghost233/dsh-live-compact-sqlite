// Only inspect structured assistant items. Quoted tool output and ordinary
// reasoning text are not evidence of a signed or encrypted prefix.
const present = value => typeof value === "string" && value.trim().length > 0;

// DSH pi-ai keeps native replay flags in an index-aligned envelope,
// separate from the model-visible reasoning text. Never decode or log it.
const boundApis = new Set([
  "anthropic-messages", "openai-responses", "azure-openai-responses", "openai-codex-responses",
  "responses", "magpie-responses",
]);

function protectedReplay({ source, content }) {
  const replay = source?.replayState, response = replay?.response;
  if (source?.kind !== "model" || response?.kind !== "pi-ai" || response.version !== 2 ||
      !boundApis.has(response.api) || !present(source.provider) || !present(source.model) ||
      response.provider !== source.provider || response.model !== source.model ||
      !Array.isArray(replay.blocks) || replay.blocks.length !== content.length ||
      !replay.blocks.every((block, i) => block && block.type === content[i]?.type)) return false;
  return replay.blocks.some(block => block.type === "reasoning" &&
    (block.redacted === true || present(block.thinkingSignature)));
}

function protectedMessage(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return false;
  if (protectedReplay(message)) return true;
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
export function guardedEngine(engine, agent, events) {
  let layers;
  const readLayers = engine.hostService?.("ghostPerformanceFix")?.enabled("compactRoutes")
    ? () => layers ??= engine.providerLayers() : undefined;
  if (engine.appendOnlyGuard(agent, undefined, readLayers)) return;
  return engine.engineFor(agent, events, readLayers);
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

// The declaration is a transport contract, not evidence that individual
// messages can be replayed. Reject opaque adapter state without decoding it.
const assistantFields = new Set(["id", "role", "source", "content"]);
const sourceFields = new Set(["kind", "provider", "model"]);
const textFields = new Set(["type", "text"]);
const callFields = new Set(["type", "id", "name", "arguments"]);
const only = (value, fields) => Object.keys(value).every(key => fields.has(key));
function plainAssistant(message, matches) {
  if (message?.role !== "assistant" || message.source?.kind !== "model" || !matches(message.source) ||
      !only(message, assistantFields) || !only(message.source, sourceFields) || !Array.isArray(message.content)) return false;
  return message.content.every(block => {
    if (block?.type === "text") return typeof block.text === "string" && only(block, textFields);
    return block?.type === "tool-call" && present(block.id) && present(block.name) &&
      typeof block.arguments === "string" && only(block, callFields);
  });
}

function continuation(route) {
  return route?.previousResponseId != null || route?.previous_response_id != null ||
    route?.conversation != null || route?.conversationId != null || route?.conversation_id != null || route?.store === true;
}

function plainReplay(agent, request, options, selected, matches) {
  const { session } = agent;
  if (selected === null || (selected && !matches(selected)) || continuation(selected) || continuation(agent.options)) return false;
  const { nodes } = session.surface ?? {};
  if (!Array.isArray(nodes) || !Number.isSafeInteger(request.generation) || typeof session.eventAt !== "function") return false;
  const header = session.requestHeader?.()?.config, context = session.requestContext?.();
  if (!matches(header) || !matches(context) || continuation(header) || continuation(context)) return false;
  if (options) {
    if (!matches(options) || !present(session.id) || options.sessionId !== session.id ||
        continuation(options) || !Array.isArray(options.messages) ||
        options.messages.length !== nodes.length || options.messages.some(m =>
          m?.role === "assistant" ? !plainAssistant(m, matches) : !["user", "system", "tool"].includes(m?.role))) return false;
    request.checked = 0;
  }
  // A tool call can introduce replay metadata *after* a fold notice. Inspect
  // newly appended assistant events again before allowing the actual edit.
  if (request.checked == null || request.checked > nodes.length) return false;
  for (let i = request.checked; i < nodes.length; i++) {
    const event = session.eventAt(nodes[i]);
    if (!event || (event.type === "assistant/message" && !plainAssistant(event.data?.message, matches))) return false;
  }
  request.checked = nodes.length;
  return true;
}

// Track only route identity, surface generation and validation flags, never messages.
const requests = new WeakMap();
export function appendOnlyReason(engine, agent, mode, options, selected, routes = [], readLayers) {
  if (mode === "on" || mode === "off") {
    const previous = requests.get(agent.session);
    if (previous) previous.checked = undefined;
    return mode === "on" ? "forced" : null;
  }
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
  if (!options && request?.checked != null && !matches(request)) return "responses";
  if (!reasoningModel(model)) return null;
  const api = adapter(current) ?? (matches(request) ? request.api : undefined) ??
    (matches(header) ? adapter(header) : undefined) ??
    (matches(agent.options) ? adapter(agent.options) : undefined) ??
    configuredAdapter(engine, provider, model, readLayers) ?? provider;
  const declared = present(provider) && present(model) && routes.some(matches);
  if (!/^(?:openai-|magpie-)?responses$/i.test(api)) return declared && api === provider ? "responses" : null;
  if (declared && matches(request)) {
    try {
      if (plainReplay(agent, request, options, selected, matches)) return null;
    } catch { /* Missing route or history is not permission to rewrite. */ }
  }
  if (request) request.checked = undefined;
  return "responses";
}
