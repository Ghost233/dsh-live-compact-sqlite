import { sqliteOptions } from "./settings.js";
// One-shot request shared by the local CLI and the Host. Never start on import.
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, Worker } from "node:worker_threads";
import { archivesComplete, openSqliteStore, rememberCompletion, sqliteDbPath, sqliteDisabledByEnv } from "./sqlite-store.js";

export const requestName = ".spine-archive-next-start.json";
const jobs = new Map();

function identity(root) {
  const info = lstatSync(sqliteDbPath(root), { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw new Error("unsafe-database");
  return `${info.dev}:${info.ino}`;
}

export function requestNextStart(root, hostPid) {
  root = realpathSync(root);
  if (!Number.isSafeInteger(hostPid) || hostPid <= 0) throw new Error("invalid-host");
  const request = { v: 1, root, db: identity(root), hostPid, requestedAt: Date.now() };
  writeFileSync(join(root, requestName), JSON.stringify(request) + "\n", { flag: "wx", mode: 0o600 });
  return request;
}

export function readRequest(root) {
  const file = join(root, requestName);
  const info = lstatSync(file, {throwIfNoEntry:false});
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096 ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) throw new Error("unsafe-request");
  const req = JSON.parse(readFileSync(file, "utf8"));
  if (req.v !== 1 || req.root !== realpathSync(root) || req.db !== identity(root) ||
      !Number.isSafeInteger(req.hostPid) || req.hostPid <= 0) throw new Error("request-mismatch");
  return req;
}

export function startArchiveUpgrade(root, logger) {
  if (!isMainThread || !root || sqliteDisabledByEnv()) return null;
  let request;
  try {
    const db = openSqliteStore(root,{create:false});
    if (db && archivesComplete(db)) return null;
    request = readRequest(root);
  } catch {
    logger?.warn?.("Live Compact 迁移请求与数据库不符，暂停压缩，请核查请求。");
    return { hold: true };
  }
  if (!request || request.hostPid === process.pid) return null;
  if (jobs.has(request.root)) return jobs.get(request.root);
  const state = { hold: true };
  jobs.set(request.root, state);
  state.done = new Promise((resolve) => {
    const worker = new Worker(new URL("./sqlite-upgrade-worker.js", import.meta.url), {
      workerData: { ...request, sqliteOptions: sqliteOptions() }, execArgv: [],
    });
    let result;
    worker.on("message", data => { result = data; });
    worker.once("error", () => { result = {ok:false, reason:"worker-error"}; });
    worker.once("exit", code => resolve(code === 0 && result ? result : {ok:false, reason:"worker-exit"}));
  }).catch(() => ({ok:false, reason:"worker-start"})).then(result => {
    if (result.ok && result.complete) {
      try {
        if (!rememberCompletion(openSqliteStore(request.root,{create:false}))) throw new Error();
      } catch {
        logger?.warn?.("Live Compact 迁移完成标记无法确认，压缩保持暂停。");
        return {ok:false,reason:"completion-unverified"};
      }
      state.hold = false;
      jobs.delete(request.root);
      logger?.info?.(`Live Compact 归档迁移完成，已恢复压缩。清理旧文件 ${result.cleaned ?? 0} 个。`);
    } else {
      logger?.warn?.(`Live Compact 归档迁移暂停，保留原始数据，下次启动重试。原因 ${result.reason}`);
    }
    return result;
  });
  return state;
}
