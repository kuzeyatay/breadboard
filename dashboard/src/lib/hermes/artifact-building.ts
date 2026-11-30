// Whether a visual is being built right now. Free of imports: the chat and its
// tests both use it.

/** Longer than any build takes; a record still unfinished after this was abandoned (a crashed or stopped run). */
export const BUILD_WINDOW_MS = 10 * 60_000;

/**
 * A visual that exists but is not ready yet, and recently enough that it can
 * still finish. Old chats hold records that stayed "draft" for good; without
 * the age limit each of them would show a "building" placeholder forever.
 */
export function stillBuilding(artifact: { status: string; createdAt: string }, now: number = Date.now()): boolean {
  if (artifact.status === "ready" || artifact.status === "failed" || artifact.status === "archived") return false;
  const created = Date.parse(artifact.createdAt);
  return Number.isFinite(created) && now - created >= 0 && now - created < BUILD_WINDOW_MS;
}
