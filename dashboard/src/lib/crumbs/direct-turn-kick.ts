const KICK_PATH = "/api/internal/crumbs-direct-turns";

/** Start pending Crumbs direct-message turns through the server's route boundary.
 * The organization listener runs from instrumentation, which must not import the
 * turn pipeline (Turbopack would trace user data and artifacts into the
 * standalone package). The route only receives a signal and re-reads the queue. */
export async function requestDirectTurnKick(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const secret = env.BREADBOARD_HERMES_TOOL_SECRET?.trim() || env.HERMES_TOOL_SECRET?.trim();
  if (!secret) return;
  const base = new URL(env.BREADBOARD_INTERNAL_URL?.trim() || `http://127.0.0.1:${env.PORT || "3000"}`);
  if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) || base.username || base.password) return;
  // Not `new URL(path, base)`: the tracer reads that as an asset reference.
  const url = `${base.origin}${KICK_PATH}`;
  const response = await fetch(url, {
    method: "POST", redirect: "error",
    headers: { authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
  await response?.body?.cancel();
}
