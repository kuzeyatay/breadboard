import { gardenBusyRetryDelay } from "./pdf-save-retry.ts";

/** Legacy Markdown pages and the delete button have no autosave session.
 * Retry only an explicit refusal before any write, keeping the original version. */
export async function requestGardenDocumentWrite(
  url: string,
  init: RequestInit & { method: "PATCH" | "DELETE"; signal: AbortSignal },
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (;;) {
    init.signal.throwIfAborted();
    const response = await fetch(url, { ...init, headers });
    if (response.status !== 409) return response;
    const body = await response.clone().json().catch(() => null);
    const delay = gardenBusyRetryDelay(body, response.status);
    if (delay === null) return response;
    if (init.method === "DELETE") {
      const version = response.headers.get("ETag");
      if (!version || (headers.has("If-Match") && headers.get("If-Match") !== version)) return response;
      headers.set("If-Match", version);
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(init.signal.reason); };
      const timer = setTimeout(() => {
        init.signal.removeEventListener("abort", abort);
        resolve();
      }, delay);
      init.signal.addEventListener("abort", abort, { once: true });
      if (init.signal.aborted) abort();
    });
  }
}
