// Hold the same kernel lease as the DSH writer, including on Windows.
import { Context } from "@deepseek-ai/cordis";
import { JsonlSessionPersistence } from "@deepseek-ai/dsh-session-persistence-jsonl";
import { once } from "node:events";

const [dir, id] = process.argv.slice(2);
const ctx = new Context();
const lease = await new JsonlSessionPersistence(ctx, { root: dir }).acquireLease(id, undefined, dir);
try {
  const released = once(process, "disconnect");
  process.send("locked");
  await released;
} finally {
  await lease.release();
  await ctx.fiber.dispose();
}
