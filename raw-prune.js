export const PRUNE_MARKER = "[... tool result middle pruned ...]";

export function prunedTextContradictsOriginal(prunedText, originalText) {
  if (typeof prunedText !== "string" || typeof originalText !== "string") return false;
  const firstIdx = prunedText.indexOf(PRUNE_MARKER);
  if (firstIdx < 0) return false;
  const lastIdx = prunedText.lastIndexOf(PRUNE_MARKER);
  const head = prunedText.slice(0, firstIdx).replace(/\r?\n+$/, "");
  const tail = prunedText.slice(lastIdx + PRUNE_MARKER.length).replace(/^\r?\n+/, "");
  if (originalText.length === 0) return true;
  if (head.length + tail.length > originalText.length) return true;
  if (head && !originalText.startsWith(head)) return true;
  if (tail && !originalText.endsWith(tail)) return true;
  return false;
}
