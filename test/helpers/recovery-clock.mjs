import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import { rawName } from "../../raw.js";

// A symlink walk can encounter parents on neither the lexical nor the
// canonical path. Freeze those directories as they appear, by identity.
// Keep strict clocks, symlink metadata and all identity checks real.
export function ancestorClock(sessionDir, ticks) {
  const identity = info => `${info.dev}:${info.ino}`;
  const directoryId = path => identity(fs.statSync(path, { bigint: true }));
  const root = dirname(sessionDir);
  const strict = new Set([directoryId(sessionDir), directoryId(root)]);
  const shared = directoryId(dirname(root));
  const clocks = new Map();
  return original => (path, options) => {
    const info = original(path, options);
    if (!options?.bigint || !info?.isDirectory()) return info;
    const key = identity(info);
    if (strict.has(key)) return info;
    if (!clocks.has(key)) clocks.set(key, info.ctimeNs);
    info.ctimeNs = clocks.get(key) + (key === shared ? BigInt(ticks()) : 0n);
    return info;
  };
}

// Advance only the shared parent after each successful raw open, up to
// the requested count. Linux opens relative to a verified directory fd.
export async function withRecoveryClock(t, sessionDir, id, changes, run) {
  const name = rawName(id);
  const stacks = [];
  const clock = ancestorClock(sessionDir, () => Math.min(stacks.length, changes));
  const { openSync } = fs;
  const mocks = [];
  try {
    for (const method of ["statSync", "lstatSync"]) {
      mocks.push(t.mock.method(fs, method, clock(fs[method])));
    }
    mocks.push(t.mock.method(fs, "openSync", (path, ...args) => {
      const fd = openSync(path, ...args);
      if (basename(String(path)) === name) stacks.push(new Error().stack);
      return fd;
    }));
    syncBuiltinESMExports();
    return await run(stacks);
  } finally {
    for (const method of mocks.reverse()) method.mock.restore();
    syncBuiltinESMExports();
  }
}
