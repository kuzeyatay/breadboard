// Both the idle scheduler and the transcript reader must recognize the
// same durable claims, including after a worker process has exited.
const CONTINUATION_MARKER =
  /<!--\s*agent-launch-result:([A-Za-z0-9_.:-]{1,128})\s*-->/gu;

/** Stable worker ids named by a hidden model-to-model hand-back. */
export function agentLaunchContinuationIds(content: string): string[] {
  const ids: string[] = [];
  for (const match of content.matchAll(CONTINUATION_MARKER)) {
    const id = match[1];
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
