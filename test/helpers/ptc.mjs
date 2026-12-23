import { NodePtcRuntime } from "@deepseek-ai/dsh-ptc-runtime-node";
import { LocalSubprocessRuntime } from "@deepseek-ai/dsh-subprocess-local";
import * as sessions from "@deepseek-ai/dsh-session";

// Execute only fixed test programs in the host's Node worker and a private cwd.
export async function mountPtc(ctx, root, session) {
  ctx.provide("fs", { processPathFromHostPath: (path) => path });
  ctx.provide("workingDirectory", { ensure: async () => root });
  const mode = "danger-full-access";
  ctx.provide("sandboxPolicy", { defaultMode: mode, resolve: () => ({ mode, workspaceRoot: root, sessionId: session.id }) });
  new LocalSubprocessRuntime(ctx);
  const runtime = new NodePtcRuntime(ctx, NodePtcRuntime.Config({ timeoutMs: 10000 }));
  if (typeof ctx.tools.setExecutor === "function") {
    const { PtcExecutor } = await import("@deepseek-ai/dsh-tool-executor-ptc");
    ctx.tools.setExecutor(new PtcExecutor(ctx));
  } else if (!sessions.Session) {
    const { PtcToolRegistry } = await import("@deepseek-ai/dsh-tool-registry-ptc");
    ctx.tools.setRoot(new PtcToolRegistry(ctx, { name: "run_code", runtime }));
  }
  await new Promise((resolve) => setImmediate(resolve));
}
