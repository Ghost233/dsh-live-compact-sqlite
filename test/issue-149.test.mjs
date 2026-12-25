import assert from "node:assert/strict";
import test from "node:test";
import { setup } from "./helpers/hybrid.mjs";

test("#149 slash status shows one complete field per line and retains the entire result", async t => {
  const x = await setup(t);
  x.begin();
  let command;
  x.ctx.provide("commands", { register(def) { command = def; return () => {}; } });
  await new Promise(resolve => setImmediate(resolve));
  const state = x.engine.stateFor(x.agent);
  Object.assign(state, { localCutCount: 9, cutSavedTokens: 38748 });
  const reply = await command.handler({ agent: x.agent, rawInput: "status" });
  assert.equal(reply.kind, "success");
  const lines = reply.text.split("\n");
  assert.ok(lines.length > 10);
  assert.ok(lines.every(line => line.length < 80 && !line.includes("...")));
  assert.ok(lines.includes('  "cuts": 9,'));
  const payload = JSON.parse(reply.text.slice("Live Compact ".length));
  assert.equal(payload.savedTokens, 38748);
  assert.equal(payload.sessionId, x.session.id);
  assert.ok(payload.window > 0);
});
