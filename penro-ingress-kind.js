// This classifies the size policy for a result, never the tool’s permissions.
// Older tools (including dsh-ops 0.5.11) do not publish a call kind.
const legacyReaders = new Set([
  "read", "read_file", "view", "fs_read",
  "ops_inspect_local_file", "ops_read_files", "ops_read_table", "ops_read_docx", "ops_read_pdf",
]);

const extraReaders = new Set(["grep", "glob", "mcp__openviking__read", "mcp__openviking__find"]);

function weakToken(value) {
  return value != null && (typeof value === "object" ||
    (typeof value === "symbol" && Symbol.keyFor(value) === undefined));
}

// DSH 0.2 lacks exec.definition. Capture the scoped binding before execution,
// so re-registering a tool while it runs cannot relabel the result.
const captured = new WeakMap();
export function captureLegacyKind(tools, exec) {
  if (!weakToken(exec.token) || exec.name === "run_code") return;
  try {
    const definition = tools.get(exec.name, exec.agent);
    if (definition?.presentCall) captured.set(exec.token, declaredKind(definition, exec.arguments));
  } catch {
    captured.set(exec.token, false);
  }
}

function declaredKind(definition, args) {
  const view = definition?.presentCall?.(args);
  if (view == null) return;
  if (view.card !== "generic") return false;
  if (view.kind != null && view.kind !== "other") return view.kind === "read";
}

function ingressHint(meta) {
  const hint = meta?.liveCompact?.ingress;
  const op = meta?.toolOperation;
  if (hint !== undefined && hint !== "read") return false;
  if (op === undefined) return hint === "read" ? true : undefined;
  // Unknown revisions, incomplete records and non-content responses do not inherit a name fallback.
  return op !== null && typeof op === "object" && !Array.isArray(op) && op.version === 1 &&
    op.operation === "read" && op.mutates === false && op.resultKind === "content";
}

function operation(exec, result, extend) {
  // Only the host-captured definition and its presentation metadata count.
  // Never infer read intent from the tool name pattern, raw value or arguments.
  try {
    const hint = ingressHint(result.meta);
    if (hint === false) return false;
    const kind = exec.definition ? declaredKind(exec.definition, exec.arguments) : captured.get(exec.token);
    if (kind !== undefined) return kind;
    if (hint === true) return true;
  } catch {
    return false;
  }
  return (extend && extraReaders.has(exec.name)) || legacyReaders.has(exec.name) || (exec.name === "str_replace_editor" && exec.arguments?.command === "view");
}

// A program contains two log rows per child, but its captured definition is
// available only while the child executes. Scope the decision to that one
// execution, not the session or a reusable call ID. Retain no result bodies.
const programs = new WeakMap();

export function readIngress(exec, result, dispatches, extend = false) {
  if (exec.name !== "run_code") {
    const read = operation(exec, result, extend && exec.parent && result.isError === false);
    const parent = exec.parent?.token ?? exec.parent;
    if (weakToken(parent)) {
      let calls = programs.get(parent);
      if (!calls) programs.set(parent, calls = new Map());
      // A duplicate or ambiguous child ID cannot supersede an earlier write.
      calls.set(exec.callId, { name: exec.name, read: read && !calls.has(exec.callId) });
    }
    return read;
  }
  const calls = programs.get(exec.token);
  programs.delete(exec.token);
  if (extend && result.isError !== false) return false;
  if (!dispatches.length) return false;
  // Even a child missing from the log must not hide a command in a batch.
  if (calls) for (const call of calls.values()) if (!call.read) return false;
  // A start and its outcome describe one child. Only a settled event can
  // carry projected metadata. A known non-read always vetoes the whole batch.
  const children = new Map();
  for (const { type, data } of dispatches) {
    const { name, subCallId: id } = data;
    const hint = type === "tool/ptc-dispatch" ? ingressHint(data.meta) : undefined;
    if (typeof name !== "string" || !name.trim() || hint === false) return false;
    // A failed dispatch cannot substantiate a new positive result hint.
    if (hint === true && (data.isError || data.error)) return false;
    if (typeof id !== "string" || !id) {
      if (extend || !legacyReaders.has(name)) return false;
      continue;
    }
    let child = children.get(id);
    if (!child) {
      const live = calls?.get(id);
      if (live && live.name !== name) return false;
      child = { name, read: live?.read ?? (legacyReaders.has(name) || (extend && extraReaders.has(name))) };
      children.set(id, child);
    }
    if (child.name !== name) return false;
    if (type === "tool/ptc-dispatch-start") {
      if (child.started || child.settled) return false;
      child.started = true;
    } else if (type === "tool/ptc-dispatch") {
      if (child.settled || (extend && (data.error || data.isError !== false))) return false;
      child.settled = true;
      if (hint === true) child.read = true;
    }
  }
  for (const child of children.values()) if (!child.read || (extend && (!child.started || !child.settled))) return false;
  return true;
}
