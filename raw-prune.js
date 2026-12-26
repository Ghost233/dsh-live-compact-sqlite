import { hasPruneMarker, pruneMarkerPositions, PRUNE_MARKER } from "./prune-marker.js";
export { hasPruneMarker, pruneMarkerPositions, PRUNE_MARKER };

export function prunedTextContradictsOriginal(prunedText, originalText) {
  if (typeof prunedText !== "string" || typeof originalText !== "string") return false;
  const positions = pruneMarkerPositions(prunedText);
  if (positions.length === 0) return false;
  const firstIdx = positions[0];
  const lastIdx = positions[positions.length - 1];
  const head = prunedText.slice(0, firstIdx).replace(/\r?\n+$/, "");
  const tail = prunedText.slice(lastIdx + PRUNE_MARKER.length).replace(/^\r?\n+/, "");
  if (originalText.length === 0) return true;
  if (head.length + tail.length > originalText.length) return true;
  if (head && !originalText.startsWith(head)) return true;
  if (tail && !originalText.endsWith(tail)) return true;
  return false;
}
