import crypto from "node:crypto";
import type { BrainEdge, BrainGraphResponse, BrainNode, BrainScope } from "./brain-graph-types.ts";

export function brainGraphRevision(
  scope: BrainScope,
  nodes: readonly BrainNode[],
  edges: readonly BrainEdge[],
  details?: Pick<BrainGraphResponse, "warnings" | "scopeOptions" | "capabilities">,
): string {
  const hash = crypto.createHash("sha256");
  hash.update(JSON.stringify(scope));
  if (details) hash.update(JSON.stringify(details));
  for (const node of [...nodes].sort((left, right) => left.id.localeCompare(right.id))) {
    // Importance includes a time-dependent recency score. Its inputs are
    // already included, so the passage of time alone needn't reload the map.
    hash.update(JSON.stringify({ ...node, metrics: { ...node.metrics, importance: undefined } }));
  }
  for (const edge of [...edges].sort((left, right) => left.id.localeCompare(right.id))) {
    hash.update(JSON.stringify(edge));
  }
  return `brain_${hash.digest("base64url").slice(0, 20)}`;
}
