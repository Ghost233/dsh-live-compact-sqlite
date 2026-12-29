// Index source spans, not JS values. JSON.parse validates syntax; only keys
// are decoded, so escaped aliases collide and a numeric token is never rounded.
// Keep arrays opaque for table extraction. Open them only inside a changed row.
export function jsonFields(raw, descendArrays = false) {
  if (raw.length > 200000 || !raw.isWellFormed() || !/^\s*[[{]/.test(raw)) return;
  try { JSON.parse(raw); } catch { return; }
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\]]|[^\s,{}\[\]:"]+/g;
  const fields = new Map();
  function visit(token, path, depth) {
    if (depth > 32 || path.length > 384 || fields.size >= 8192) return false;
    const start = token.index, kind = token[0];
    if (kind === "{") {
      const keys = new Set();
      for (let k = tokens.exec(raw); k[0] !== "}"; k = tokens.exec(raw)) {
        const key = JSON.parse(k[0]);
        if (keys.has(key)) return false;
        keys.add(key);
        if (!visit(tokens.exec(raw), path + "[" + JSON.stringify(key) + "]", depth + 1)) return false;
      }
      return true;
    }
    if (kind === "[") {
      if (descendArrays) {
        let i = 0;
        for (let t = tokens.exec(raw); t[0] !== "]"; t = tokens.exec(raw))
          if (!visit(t, path + "[" + i++ + "]", depth + 1)) return false;
        return true;
      }
      let level = 1;
      while (level) {
        const t = tokens.exec(raw)[0];
        if (t === "[") level++;
        else if (t === "]") level--;
      }
    }
    fields.set(path, { start, end: tokens.lastIndex });
    return true;
  }
  if (visit(tokens.exec(raw), "$", 0)) return fields;
}
