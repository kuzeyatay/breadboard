import { WebContentsView, type Extension, type Session, type WebContents } from "electron";
import type { ExtensionTabs, ExtensionWindow } from "./extension-tabs";
import { allowExternalBrowserNavigationFor, revokeExternalBrowserNavigationFor } from "./security";

export function authDestination(extensionId: string, value: unknown, allowed: (url: string) => boolean) {
  if (typeof value !== "string" || value.length > 32768) return "invalid";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return "invalid";
    if (url.hostname === "chromiumapp.org" || url.hostname.endsWith(".chromiumapp.org")) {
      return url.hostname === extensionId + ".chromiumapp.org" && !url.port ? "callback" : "invalid";
    }
    return allowed(url.href) ? "provider" : "invalid";
  } catch { return "invalid"; }
}

/** Silent flows have no native window. Interactive flows use one sandboxed
 * browser tab, so the provider's real origin and the close button are visible.
 * Intercept the extension-specific OAuth callback before a request is made. */
export class ExtensionIdentity {
  private cancel?: () => void;

  constructor(
    private readonly extension: Extension,
    private readonly session: Session,
    private readonly tabs: ExtensionTabs,
    private readonly allowed: (url: string) => boolean,
  ) {}

  dispose() { this.cancel?.(); }

  async launch(details: any, windowId: number | undefined, gesture: boolean): Promise<string> {
    const classify = (url: string) => authDestination(this.extension.id, url, this.allowed);
    if (classify(details?.url) !== "provider") throw new Error("Invalid sign-in URL.");
    if (this.cancel) throw new Error("An authentication flow is already in progress.");
    const interactive = details.interactive === true;
    if (interactive && !gesture) throw new Error("Interactive sign-in requires a user gesture.");
    const timeout = interactive ? 300_000 : details.timeoutMsForNonInteractive ?? 10_000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > (interactive ? 300_000 : 60_000)) throw new Error("Invalid sign-in timeout.");

    let view: WebContentsView | undefined;
    let interactiveTab: ReturnType<ExtensionWindow["openAuth"]> | undefined;
    let page: WebContents;
    if (interactive) {
      const win = this.tabs.current(windowId);
      if (!win.tabs.some(t => t.active)) throw new Error("No active browser tab.");
      interactiveTab = win.openAuth();
      page = interactiveTab.page;
    } else {
      view = new WebContentsView({ webPreferences: {
        session: this.session, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webviewTag: false, disableDialogs: true, backgroundThrottling: false,
      } });
      view.setVisible(false);
      page = view.webContents;
      const id = page.id;
      allowExternalBrowserNavigationFor(id);
      page.once("destroyed", () => revokeExternalBrowserNavigationFor(id));
      page.setAudioMuted(true);
      page.setWindowOpenHandler(() => ({ action: "deny" }));
    }

    return new Promise<string>((resolve, reject) => {
      let finished = false;
      const finish = (result?: string, message = "The authentication flow was canceled.") => {
        if (finished) return;
        finished = true;
        this.cancel = undefined;
        clearTimeout(timer);
        interactiveTab?.signal.removeEventListener("abort", cancel);
        page.removeListener("destroyed", cancel);
        page.removeListener("render-process-gone", cancel);
        page.removeListener("will-navigate", navigate);
        page.removeListener("will-redirect", redirect);
        page.removeListener("did-finish-load", loaded);
        // Closing a WebContents while it is dispatching will-redirect can
        // re-enter Chromium. Defer destruction until the navigation is unwound.
        setImmediate(() => {
          if (!page.isDestroyed()) {
            if (view) page.close({ waitForBeforeUnload: false });
            else interactiveTab?.close();
          }
        });
        if (result !== undefined) resolve(result);
        else reject(new Error(message));
      };
      const cancel = () => finish();
      const navigate = (event: Electron.Event, url: string) => {
        const route = classify(url);
        if (route === "provider") return;
        event.preventDefault();
        if (route === "callback") finish(url);
        else finish(undefined, "Invalid authentication redirect.");
      };
      const redirect = (event: Electron.Event, url: string, _inPlace: boolean, main: boolean) => {
        if (main) navigate(event, url);
      };
      const loaded = () => {
        if (!interactive && details.abortOnLoadForNonInteractive !== false) finish(undefined, "User interaction required.");
      };
      const timer = setTimeout(() => finish(undefined, "The authentication flow timed out."), timeout);
      this.cancel = cancel;
      interactiveTab?.signal.addEventListener("abort", cancel, { once: true });
      page.once("destroyed", cancel);
      page.once("render-process-gone", cancel);
      page.prependListener("will-navigate", navigate);
      page.prependListener("will-redirect", redirect);
      page.on("did-finish-load", loaded);
      void page.loadURL(details.url).catch(error => {
        if (error?.code !== "ERR_ABORTED" && error?.errno !== -3) finish(undefined, "The sign-in page could not be loaded.");
      });
    });
  }
}
