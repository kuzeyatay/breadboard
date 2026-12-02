import type { WebContents } from "electron";
import { runInDocument } from "./first-paint";

// Cold development routes and their first widget requests can exceed 30s.
// This is a diagnostic interval. The owner keeps waiting when work is pending.
export const STARTUP_PAGE_LOAD_MAX_WAIT_MS = 120_000;
let nextProbeId = 0;

/** App pages explicitly report hydration and initial data readiness. External
 * pages have no marker and keep their normal document/paint loading contract. */
export function startupReadinessProbe(maxWaitMs: number, cancelEvent?: string): string {
  return `new Promise((resolve) => {
    const root = document.documentElement;
    if (!root.hasAttribute("data-breadboard-startup")) return resolve(true);
    const cancelEvent = ${JSON.stringify(cancelEvent ?? null)};
    let timer;
    const finish = ready => {
      if (cancelEvent) document.removeEventListener(cancelEvent, cancel);
      resolve(ready);
    };
    const cancel = () => { clearTimeout(timer); finish(false); };
    if (cancelEvent) document.addEventListener(cancelEvent, cancel, { once: true });
    let readySince = null;
    const started = Date.now();
    const imageReady = image => image.loading === "lazy" || image.hasAttribute?.("data-startup-optional") || image.complete;
    const check = () => {
      const ready = root.dataset.breadboardStartup === "ready" &&
        (!document.fonts || document.fonts.status === "loaded") &&
        Array.prototype.every.call(document.images, imageReady);
      if (!ready) readySince = null;
      else if (readySince === null) readySince = Date.now();
      // Let effects triggered by initial responses enroll their follow-up reads.
      if (readySince !== null && Date.now() - readySince >= 250) return finish(true);
      if (Date.now() - started >= ${Math.max(0, maxWaitMs)}) return finish(false);
      timer = setTimeout(check, 50);
    };
    check();
  })`;
}

/** The outer deadline also covers a wedged or destroyed renderer. */
export async function waitForStartupPageReady(contents: WebContents, maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
  if (contents.isDestroyed() || maxWaitMs <= 0 || signal?.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unavailable: () => void = () => {};
  const cancelEvent = signal ? `breadboard:cancel-readiness-${++nextProbeId}` : undefined;
  try {
    return await Promise.race([
      runInDocument(contents, startupReadinessProbe(maxWaitMs, cancelEvent)).then(value => value === true),
      new Promise<boolean>(resolve => {
        unavailable = () => resolve(false);
        contents.once("destroyed", unavailable);
        contents.once("render-process-gone", unavailable);
        signal?.addEventListener("abort", unavailable, { once: true });
        timer = setTimeout(unavailable, maxWaitMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    contents.removeListener("destroyed", unavailable);
    contents.removeListener("render-process-gone", unavailable);
    signal?.removeEventListener("abort", unavailable);
    if (signal?.aborted && cancelEvent && !contents.isDestroyed()) {
      void runInDocument(contents, `document.dispatchEvent(new Event(${JSON.stringify(cancelEvent)}))`).catch(() => {});
    }
  }
}

/** Wait for the document and subresources. A false result is not readiness:
 * the owner distinguishes a slow navigation from a failed or destroyed page. */
export function waitForStartupPageLoad(
  contents: WebContents,
  maxWaitMs = STARTUP_PAGE_LOAD_MAX_WAIT_MS,
): Promise<boolean> {
  if (contents.isDestroyed()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const finish = (loaded: boolean) => {
      clearTimeout(timer);
      contents.removeListener("did-finish-load", loadedPage);
      contents.removeListener("did-stop-loading", stoppedLoading);
      contents.removeListener("did-fail-load", failedPage);
      contents.removeListener("destroyed", unavailable);
      contents.removeListener("render-process-gone", unavailable);
      resolve(loaded);
    };
    const loadedPage = () => finish(true);
    const stoppedLoading = () => {
      if (contents.getURL() && !contents.isLoading()) finish(true);
    };
    const unavailable = () => finish(false);
    const failedPage = (_event: unknown, code: number, _description: string, _url: string, mainFrame: boolean) => {
      if (mainFrame && code !== -3) finish(false);
    };
    timer = setTimeout(() => finish(false), maxWaitMs);
    contents.on("did-finish-load", loadedPage);
    // A base tab can be enrolled from inside its own did-finish-load handler,
    // while Electron still reports isLoading(). Its stop event follows next.
    contents.on("did-stop-loading", stoppedLoading);
    contents.on("did-fail-load", failedPage);
    contents.on("destroyed", unavailable);
    contents.on("render-process-gone", unavailable);
    // loadURL has already been issued. An empty initial document is not ready.
    if (contents.getURL() && !contents.isLoading()) finish(true);
  });
}
