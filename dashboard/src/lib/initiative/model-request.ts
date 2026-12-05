import { setTimeout as delay } from "node:timers/promises";

/** Initiative only uses this for text generation without tools. Delivery and
 * agent turns have separate state and must never be replayed as model reads. */
export function retryingModelFetch(fetcher: typeof fetch = fetch, claimRetry?: () => boolean): typeof fetch {
  return async (url, init) => {
    const request = url instanceof Request ? url : undefined;
    const signal = init?.signal ?? request?.signal;
    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set("X-Breadboard-Purpose", "initiative");
    const options = { ...init, headers };
    for (let attempt = 0; ; attempt++) {
      let response: Response | undefined;
      let wait = 1000 * (2 ** attempt);
      try {
        response = await fetcher(url, options);
        if (![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
        const after = response.headers.get("retry-after");
        if (after) {
          const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
          if (Number.isFinite(ms)) wait = Math.max(wait, ms);
        }
        if (attempt === 2 || wait > 60_000 || signal?.aborted) return response;
      } catch (error) {
        if (attempt === 2 || signal?.aborted) throw error;
      }
      try {
        await delay(wait, undefined, { signal });
      } catch (error) {
        await response?.body?.cancel();
        throw error;
      }
      if (claimRetry && !claimRetry()) {
        if (response) return response;
        throw new Error("No background model calls remain for this retry.");
      }
      await response?.body?.cancel();
    }
  };
}
