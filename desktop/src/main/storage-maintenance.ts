import { powerMonitor, type Session } from "electron";
import crypto from "node:crypto";
import path from "node:path";
import { atomicWriteFile } from "./atomic-file";

/** Must match the dashboard's `MAINTENANCE_KEY_HEADER` and key file. */
export const MAINTENANCE_KEY_HEADER = "x-breadboard-maintenance-key";
export const MAINTENANCE_KEY_FILE = "storage-maintenance.key";

/**
 * Every launch signs the dashboard out, so idle maintenance on a locked app
 * was refused on every tick. A fresh random key per launch, kept in the data
 * folder's config directory, lets the lifecycle owner run idle ticks without a
 * session. Written to a temporary name and renamed, so a reader never sees a
 * partial key; a key from an earlier launch stops working at once.
 */
export function issueMaintenanceKey(configDir: string): string | null {
  try {
    const key = crypto.randomBytes(32).toString("hex");
    atomicWriteFile(path.join(configDir, MAINTENANCE_KEY_FILE), key);
    return key;
  } catch {
    // Without a key the signed-in path still works exactly as before.
    return null;
  }
}

export interface StorageCoordinatorOptions {
  dashboardUrl: () => string | null;
  session: Pick<Session, "cookies">;
  idleSeconds?: () => number;
  fetch?: typeof fetch;
  afterMaintenance?: (result: { housekeepingAllowed: boolean }) => void | Promise<void>;
  maintenanceKey?: () => string | null;
}

/** An unavailable Windows idle clock defers maintenance until the next sample. */
export function storageMaintenanceIdleSeconds(read = () => powerMonitor.getSystemIdleTime()): number {
  try {
    const seconds = read();
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

/** One lifecycle-owned loop; no runtime job or renderer timer is created. */
export function startStorageMaintenance(options: StorageCoordinatorOptions): () => void {
  const idleSeconds = () => storageMaintenanceIdleSeconds(options.idleSeconds);
  const request = options.fetch ?? fetch;
  let stopped = false;
  let nextTick = Date.now() + 15_000;
  let pending: AbortController | null = null;
  const tick = async () => {
    if (stopped || pending || Date.now() < nextTick || idleSeconds() < 120) return;
    nextTick = Date.now() + 15_000;
    const controller = new AbortController();
    pending = controller;
    let interrupt: ReturnType<typeof setInterval> | undefined;
    try {
      const base = options.dashboardUrl();
      if (!base) return;
      const url = new URL("/api/storage/maintenance", base);
      if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password) return;
      interrupt = setInterval(() => { if (idleSeconds() < 120) controller.abort(); }, 250);
      const cookies = await options.session.cookies.get({ url: url.href });
      const idle = idleSeconds();
      if (controller.signal.aborted || idle < 120 || options.dashboardUrl() !== base) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const key = options.maintenanceKey?.();
      const response = await request(url, {
        method: "POST", redirect: "error", cache: "no-store", signal,
        headers: {
          "Content-Type": "application/json",
          Cookie: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "),
          ...(key ? { [MAINTENANCE_KEY_HEADER]: key } : {}),
        },
        body: JSON.stringify({ action: "tick", idleMs: idle * 1000 }),
      });
      if (response.ok) {
        const result = await response.json() as { housekeepingAllowed?: boolean; continueSoon?: boolean };
        if (signal.aborted || idleSeconds() < 120 || options.dashboardUrl() !== base) return;
        if (result.continueSoon) nextTick = Date.now() + 1000;
        await options.afterMaintenance?.({ housekeepingAllowed: result.housekeepingAllowed === true });
      } else {
        await response.body?.cancel();
      }
    } catch { /* The next idle slice retries; diagnostics are bounded server-side. */ }
    finally { clearInterval(interrupt); pending = null; }
  };
  // Startup never waits for a scan or cleanup. The OS idle check is repeated on
  // every tick and during a request, including when the app was opened idle.
  const timer = setInterval(() => void tick(), 1000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); pending?.abort(); };
}
