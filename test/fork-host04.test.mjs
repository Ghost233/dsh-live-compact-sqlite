import assert from "node:assert/strict";
import test from "node:test";
import { setup } from "./helpers/hybrid.mjs";
import { activateArchives, finishArchiveMigration } from "../sqlite-archive.js";
import { bindShadowCapacity } from "../settings.js";
import { closeAllSqliteStores, markSqliteStoreReady, openSqliteStore, sqliteReadRawByPath } from "../sqlite-store.js";

for (const trigger of ["pressure", "context-overflow"]) {
  for (const fail of [false, true]) test(`SQLite original survives ${trigger} (summary failure: ${fail})`, async t => {
    const x = await setup(t, {auto:true});
    const root = process.env.SPINE_SHADOW_DIR;
    t.after(bindShadowCapacity({sqliteZstd:true}));
    markSqliteStoreReady(root);
    activateArchives(root);
    finishArchiveMigration(root);
    t.after(closeAllSqliteStores);
    const text = "evidence example\n".repeat(57000);
    x.begin();
    x.round("large", text);
    for (let i = 0; i < 4; i++) x.round("small" + i, "ok");
    x.end();
    x.capture();
    x.begin("continue");
    x.agent.model = {current: () => x.agent.options};
    const record = x.engine.rawSeen.get(x.engine.rawKey(x.session, "large"));
    assert.ok(record?.ok);
    assert.ok(openSqliteStore(root).prepare("SELECT length(body)<bytes AS packed FROM raws WHERE tool_call_id=?").get("large").packed);
    x.engine.listedProviders = () => [{id:"fixture", visibleModels:["gpt-5.4"], baseURL:"https://offline.invalid"}];
    x.engine.providerLayers = x.engine.configurableProviders = x.engine.catalogProviders = () => [];
    x.engine.profilePatchText = () => "";
    x.llm.stream = async function* () {
      if (fail) throw Error("offline summary failure");
      yield {type:"text-delta", index:0, text:"Summary of completed task."};
      yield {type:"finish", reason:{kind:"stop"}};
    };
    const op = x.engine.compactIfNeeded(x.agent, trigger, x.signal);
    if (fail) await assert.rejects(op, /offline summary failure/);
    else assert.ok(await op);
    assert.equal(x.session.snapshotEvents().some(e => e.type === "compaction/summary"), !fail);
    closeAllSqliteStores();
    assert.ok(sqliteReadRawByPath(record.path, {includeText:true}).text === text);
  });
}

test("worker publishes a SQLite ingress pair and reads the exact source", async t => {
  const x = await setup(t);
  const root = process.env.SPINE_SHADOW_DIR;
  markSqliteStoreReady(root);
  activateArchives(root);
  finishArchiveMigration(root);
  t.after(closeAllSqliteStores);
  x.begin();
  const exec = { agent: x.agent, name: "bash", arguments: { command: "pwd" }, callId: "workerdb", signal: x.signal };
  const text = "original text\n".repeat(18000);
  const result = { content: [{ type: "text", text }], isError: false };
  const run = () => x.tools.ctx.waterfall("tools/post-execute", exec, result, async () => ({ kind: "accept" }));
  assert.match((await run()).content[0].text, /shadow:ingress:workerdb/);
  assert.equal((await run()).content, undefined);
  assert.equal(openSqliteStore(root).prepare("SELECT count(*) AS n FROM archives").get().n, 2);
  const page = await x.context({ action: "read", target: "ingress:workerdb#L12001" });
  assert.equal(page.lines[0].text, "original text");
});
