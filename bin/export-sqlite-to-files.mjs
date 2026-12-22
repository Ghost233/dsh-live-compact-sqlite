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
console.log("导出完成:", res.outDir, "原文", res.rawCount, "条, 游标", res.cursorCount, "个");
