#!/usr/bin/env node
// Offline rollback helper: export a Live Compact SQLite archive to an upstream-compatible directory.
// Usage: node bin/export-sqlite-to-files.mjs <shadowRoot> <newOutDir>
import { exportSqliteToLegacyDir } from "../sqlite-export.js";

const [root, outDir] = process.argv.slice(2);
if (!root || !outDir) {
  console.error("用法: node bin/export-sqlite-to-files.mjs <shadow根目录> <新的导出目录>");
  process.exit(2);
}
const res = exportSqliteToLegacyDir({ root, outDir });
if (!res.ok) {
  console.error("导出失败:", res.reason, res.message || "");
  process.exit(1);
}
console.log("导出完成:", res.outDir, "原文", res.rawCount, "条, 游标", res.cursorCount, "个, 归档", res.archiveCount ?? 0, "个, 决策", res.decisionCount ?? 0, "份");
if (Array.isArray(res.warnings) && res.warnings.length) {
  console.error("警告: 检测到残留未验或半迁备份/未完成清理（数据库内容已导出，请核对 backups 目录或重跑离线迁移命令）:");
  for (const warning of res.warnings) {
    const detail = [warning.reason, warning.backup, warning.file].filter(Boolean).join(" ");
    console.error("  -", detail || JSON.stringify(warning));
  }
}
