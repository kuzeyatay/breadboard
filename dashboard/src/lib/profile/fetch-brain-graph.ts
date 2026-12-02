import type { BrainGraphResponse } from "./brain-graph-types.ts";

type Revision = Pick<BrainGraphResponse, "revision" | "generatedAt">;
const MAX_ATTEMPTS = 3;

function waitForServer(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export function fetchBrainGraph(query: URLSearchParams, signal: AbortSignal, revisionOnly: true): Promise<Revision>;
export function fetchBrainGraph(query: URLSearchParams, signal: AbortSignal, knownRevision: string): Promise<BrainGraphResponse | null>;
export function fetchBrainGraph(query: URLSearchParams, signal: AbortSignal, revisionOnly?: false): Promise<BrainGraphResponse>;
export async function fetchBrainGraph(query: URLSearchParams, signal: AbortSignal, revision: boolean | string = false): Promise<Revision | BrainGraphResponse | null> {
  const params = new URLSearchParams(query);
  if (typeof revision === "string") params.set("knownRevision", revision);
  if (revision === true) params.set("revisionOnly", "1");
  const url = `/api/profile/brain-graph?${params}`;
  // The reader can take up to 180 seconds. Share one deadline across the
  // request, response body and any reconnects during dashboard startup.
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(190_000)]);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    requestSignal.throwIfAborted();
    try {
      const response = await fetch(url, {
        signal: requestSignal,
        cache: "no-store",
      });
      if (![408, 429, 502, 503, 504].includes(response.status)) {
        if (!response.ok) {
          const error = await response.json().catch(() => ({}));
          throw Object.assign(new Error(error?.error || "Thought Topology could not be loaded."), { status: response.status });
        }
        if (response.redirected && new URL(response.url).pathname === "/auth/login") {
          throw Object.assign(new Error("Sign in to view your Thought Topology."), { status: 401 });
        }
        const data = await response.json();
        if (typeof revision === "string" && data?.revision === revision && typeof data.generatedAt === "string" && !("nodes" in data)) return null;
        if (!data || typeof data.revision !== "string" || (revision !== true &&
            (!Array.isArray(data.nodes) || !Array.isArray(data.edges) || !Array.isArray(data.scopeOptions)))) {
          throw new Error("Breadboard returned an incomplete Knowledge map.");
        }
        return data;
      }
      await response.body?.cancel();
    } catch (error) {
      requestSignal.throwIfAborted();
      // Fetch rejects on a lost connection, including a cut response body.
      // The local startup proxy can briefly return HTML while reconnecting.
      if (!(error instanceof TypeError || error instanceof SyntaxError ||
            (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")))) throw error;
    }
    if (attempt + 1 < MAX_ATTEMPTS) await waitForServer(1000 * 2 ** attempt, requestSignal);
  }
  throw new Error("Thought Topology could not be loaded.");
}
