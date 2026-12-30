// Tiny session metadata only. Keep independent files so prefix tracking can
// never update or replace a user's pause, enable or preset preferences.
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { directoryIdentity, ensureShadowDirIdentity, sessionDir, shadowDirectory,
  shadowDirLocked, shadowFileIdentity, tightenCreatedShadow } from "./shadow.js";

function location(key, prefix) {
  const root = shadowDirectory();
  const dir = sessionDir(root, key);
  // Sanitized directory names may collide for distinct session IDs.
  const id = createHash("sha256").update(key).digest("hex");
  return { root, dir, file: join(dir, (prefix ? "prefix-" : "controls-") + id + ".json") };
}

// Initial Windows directory checks can spawn permission helpers. A restored
// session has a cold permission cache even if its receipt is already on disk.
// Use the existing per-root Shadow FIFO for cold writes and all their successors
// in flight. An immediate reopen must see the newest watermark or retirement.
const pending = new Map();
function warm(root, dir) {
  try { return shadowDirLocked(root) && shadowDirLocked(dir); }
  catch { return false; }
}

export function savePrefixRecord(engine, key, value) {
  if (process.platform === "win32" && engine?.writePrefixReceipt) {
    const { root, dir, file } = location(key, true);
    // A timeout rejects the promise before the worker has actually stopped
    // writing. A newly warm directory must not bypass that outstanding I/O.
    if (pending.has(file) || engine.prefixReceiptBlocked?.(root) || !warm(root, dir)) {
      const write = engine.writePrefixReceipt(root, key, value);
      // A later post can fail before the first disk write returns. Dropping
      // the whole file on that failure would reopen the synchronous path.
      const writes = pending.get(file) ?? new Set();
      const ticket = { value };
      writes.add(ticket);
      pending.set(file, writes);
      return write.finally(() => {
        writes.delete(ticket);
        if (!writes.size) pending.delete(file);
      });
    }
  }
  saveRecord(key, value, true);
}

export function readRecord(key, prefix = false) {
  const { root, dir, file } = location(key, prefix);
  if (prefix && pending.has(file)) return [...pending.get(file)].at(-1).value;
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory())
    throw Error("Unsafe control directory");
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 512) throw Error("Unsafe control file");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    if (!shadowFileIdentity(file, fd)) throw Error("Invalid control file");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally { fs.closeSync(fd); }
}

export function saveRecord(key, value, prefix = false) {
  const { root, dir, file } = location(key, prefix);
  ensureShadowDirIdentity(root);
  const parent = ensureShadowDirIdentity(dir);
  const temp = file + "." + randomUUID();
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      tightenCreatedShadow(temp, fd, {}, { remember: false });
      fs.writeFileSync(fd, JSON.stringify(value) + "\n");
      fs.fsyncSync(fd);
      if (!parent || directoryIdentity(dir) !== parent || !shadowFileIdentity(temp, fd))
        throw Error("Control file changed");
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}
