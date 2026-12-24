// Exercise DSH's route table, auth policy and late service binding in memory.
// No listener, browser, saved profile or network request is involved.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { CommandRuntime } from "@deepseek-ai/dsh-commands";
import { WebServer } from "@deepseek-ai/dsh-host-webserver";
import { setup } from "./helpers/hybrid.mjs";

const require = createRequire(import.meta.url);
const version = process.argv[2];
for (const name of ["host-webserver", "client-ui-conversation"]) {
  assert.equal(require("@deepseek-ai/dsh-" + name + "/package.json").version, version);
}
const script = readFileSync(require.resolve("@deepseek-ai/dsh-client-ui-conversation/client"), "utf8");
assert.ok(script.includes("conversation.composer.dock"));

let cleanup;
const x = await setup({ after(fn) { cleanup = fn; } });
try {
  x.begin();
  const commands = new CommandRuntime(x.ctx);
  const ws = new WebServer(x.ctx, { host: "127.0.0.1", port: 0, compression: "none" });
  await new Promise(resolve => setImmediate(resolve));
  const path = "/api/live-compact/";
  const status = ws.match(path + "status");
  assert.equal(status.auth, "required");
  const action = ws.match(path + "action");
  assert.equal(action.auth, "required");
  const request = { method: "GET", url: path + "status?sessionId=" + x.session.id };
  assert.equal(ws.authorize(request, status.auth).kind, "deny");
  const peer = { principal: { kind: "owner" }, signal: new AbortController().signal };
  x.ctx.on("webserver/authorize", () => ({ kind: "allow", peer }));
  const admission = ws.authorize(request, status.auth);
  assert.equal(admission.kind, "allow");
  const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
  await status.handler(request, response, admission.peer);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.sessionId, x.session.id);
  assert.equal(response.body.frozen, false);
  await action.handler({ method: "POST", headers: { "content-type": "application/json" },
    async *[Symbol.asyncIterator]() { yield JSON.stringify({ sessionId: x.session.id, action: "freeze" }); },
  }, response, admission.peer);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.frozen, true);
  const command = commands.find(x.agent, "live-compact");
  const receipt = await command.handler({ agent: x.agent, rawInput: "unfreeze" });
  assert.equal(receipt.kind, "success");
  await status.handler(request, response, admission.peer);
  assert.equal(response.body.frozen, false);
  x.engine.removeControls();
  assert.equal(ws.match(path + "status"), undefined);
  assert.equal(ws.match(path + "action"), undefined);
  assert.equal(ws.port, undefined);
  console.log("Verified DSH " + version + " composer slot, route matching, auth, freeze, slash unfreeze and disposal without listening.");
} finally {
  await cleanup();
}
