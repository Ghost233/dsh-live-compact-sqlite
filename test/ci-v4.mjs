import { Context } from "@deepseek-ai/cordis";
import { buildSessionHeader } from "@deepseek-ai/dsh-session";
import { JsonlSessionPersistence } from "@deepseek-ai/dsh-session-persistence-jsonl";

const ctx = new Context();
const backend = new JsonlSessionPersistence(ctx, { root: process.argv[2], compression: "zstd" });
const handle = await backend.create(buildSessionHeader("cli-smoke"));
try {
  await handle.append([{ seq: 0, time: Date.now(), type: "turn/start", data: { turn: 1 } },
    { seq: 1, time: Date.now(), type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } }]);
  await handle.flush();
} finally {
  await handle.close();
  await ctx.fiber.dispose();
}
