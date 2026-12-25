#!/usr/bin/env node
// Explicit offline maintenance: take over Live Compact archives and decisions into SQLite.
// Stop every old plugin/Host process using the shadow root before running this command.
// Usage: node bin/migrate-sqlite-archives.mjs <shadowRoot>
import { migrateLegacyArchivesToSqlite } from "../sqlite-migrate.js";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("用法: node bin/migrate-sqlite-archives.mjs <shadow根目录>");
  console.log("说明: 显式离线归档接管。运行前请先停止所有仍在使用该目录的旧版 Live Compact/Host 进程。");
  console.log("      会先完成原有 raw 自动迁移（如尚未完成），再备份验真并导入归档/决策；全部验真后才激活，随后可重跑本命令恢复中断的旧文件清理。");
  process.exit(0);
}
if (args.length !== 1 || !args[0]) {
  console.error("用法: node bin/migrate-sqlite-archives.mjs <shadow根目录>");
  console.error("请先停止所有旧版 Live Compact/Host 进程，再在独立维护窗口运行。");
  process.exit(2);
}
const [root] = args;
const res = await migrateLegacyArchivesToSqlite(root);
if (!res?.ok) {
  console.error("归档接管失败:", res?.reason || "unknown", res?.message || "", res?.file ? "(" + res.file + ")" : "");
  if (res?.backupDir) console.error("已保留备份目录:", res.backupDir);
  if (Array.isArray(res?.failures) && res.failures.length) {
    for (const item of res.failures) console.error("  未清理:", item.rel, item.reason);
  }
  process.exit(1);
}
if (res.alreadyReady) console.log("归档已接管，已恢复清理完成:", root, "清理旧文件", res.cleaned ?? 0, "个");
else {
  console.log("归档接管完成:", root, "归档", res.archiveCount ?? 0, "个, 决策", res.decisionCount ?? 0, "份, 清理旧文件", res.cleaned ?? 0, "个");
  if (res.backupDir) console.log("备份目录:", res.backupDir);
}
