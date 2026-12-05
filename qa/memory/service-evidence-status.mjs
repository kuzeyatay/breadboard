import { setTimeout as delay } from "node:timers/promises";

const temporarySocketErrors = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET"]);

// Only retry the read-only status request. An acquire or release may already
// have changed a lease when its response is lost.
export async function readServiceStatusUntil(read, deadline, signal, intervalMs = 250) {
  let lastError;
  for (;;) {
    signal.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw lastError ?? new Error("SERVICE_STATUS_TIMEOUT");
    try {
      return await read(Math.min(10_000, remaining));
    } catch (error) {
      signal.throwIfAborted();
      const transient = /^(?:SERVICE_STATUS_UNAVAILABLE|HTTP_50[234])$/u.test(error?.message) ||
        error?.name === "TimeoutError" || temporarySocketErrors.has(error?.cause?.code);
      const left = deadline - Date.now();
      if (!transient || left <= 0) throw error;
      lastError = error;
      await delay(Math.min(intervalMs, left), undefined, { signal });
    }
  }
}
