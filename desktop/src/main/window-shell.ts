import { WebContentsView, type IpcMainInvokeEvent, type WebContents } from "electron";
import * as path from "node:path";
import type { TabsState } from "../shared/ipc-contract";
import { installRendererRecovery } from "./renderer-recovery";
import { trackTransparentNotificationView } from "./notification-visible-region";

/** One bundled renderer per window; it does not load or hydrate a Next route.
 *
 * With `unified`, it is also the window's single renderer: the tab documents
 * are `<webview>` guests inside it (see unified-surfaces). Only then may it
 * attach guests, and only through UnifiedSurfaces' will-attach-webview, which
 * replaces whatever the document asked for with the main process' choices. */
export class WindowShell {
  readonly view: WebContentsView;
  readonly contents: WebContents;
  ready = false;

  constructor(
    getState: () => TabsState | null,
    command: (value: unknown) => boolean | Promise<boolean>,
    ready: () => void,
    readonly unified = false,
  ) {
    this.view = new WebContentsView({ webPreferences: {
      preload: path.join(__dirname, "../preload/window-shell-preload.js"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      // As the window's renderer, the shell draws its pages: its frames and
      // timers (a blur's draft reset, frame application) must not be held
      // back while the window is shown. Guests keep their own throttling.
      webviewTag: unified, spellcheck: false, backgroundThrottling: !unified,
      ...(unified && process.env.BREADBOARD_TAB_PREPARE === "1" ? { additionalArguments: ["--bb-prepare-tabs"] } : {}),
      // A website's HTML fullscreen is passed up to its embedder, the shell, and Electron
      // then resizes the shell's own window through a reference that can be gone: leaving
      // a fullscreen video crashed the app (WebContents::SetHtmlApiFullscreen, 2026-12-11).
      // TabManager already makes the window fullscreen for a website itself.
      disableHtmlFullscreenWindowResize: true,
    } });
    this.contents = this.view.webContents;
    this.view.setBackgroundColor("#00000000");
    trackTransparentNotificationView(this.view, '.desktop-title-bar, .browser-toolbar, .browser-bookmarks-bar, .browser-address-suggestions, .bb-tab-drop-hint, .bb-tab-drop-line, .bb-tab-split-preview > span, .shell-error, [role="menu"], [role="dialog"]');
    const mainFrame = (event: IpcMainInvokeEvent) => event.senderFrame === this.contents.mainFrame;
    this.contents.ipc.handle("breadboard:shell-state", event => mainFrame(event) ? getState() : null);
    this.contents.ipc.handle("breadboard:shell-command", (event, value: unknown) => mainFrame(event) ? command(value) : false);
    this.contents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.contents.on("will-navigate", event => event.preventDefault());
    if (!unified) this.contents.on("will-attach-webview", event => event.preventDefault());
    this.contents.on("dom-ready", () => { this.ready = true; ready(); });
    this.contents.on("render-process-gone", () => { this.ready = false; });
    installRendererRecovery(this.contents, () => {
      if (!this.contents.isDestroyed()) this.contents.reload();
    });
    void this.contents.loadFile(path.join(__dirname, "../window-shell/index.html")).catch(() => undefined);
  }
  close(): void { if (!this.contents.isDestroyed()) this.contents.close(); }
}
