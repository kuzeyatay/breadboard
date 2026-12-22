import { randomUUID } from "node:crypto";
import { WebContentsView, type BrowserWindow, type Extension, type Session, type Size, type WebContents } from "electron";
import { extensionOriginId, extensionPageUrl } from "./extension-policy";
import { extensionDocument } from "./extension-contexts";
import { allowExternalBrowserNavigationFor, revokeExternalBrowserNavigationFor } from "./security";
import type { ExtensionTab } from "./extension-tabs";

const HEADER_HEIGHT = 36;
const sandbox = { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false };

function panelHeader(name: string) {
  const title = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return "data:text/html;charset=utf-8," + encodeURIComponent(
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<style> :root{color-scheme:light dark}body{display:flex;align-items:center;margin:0;height:36px;background:light-dark(#f6f7f5,#222321);' +
    'color:light-dark(#252a27,#e5e9e6);font:600 13px system-ui;border-bottom:1px solid #8883;box-sizing:border-box}' +
    'span{padding:0 12px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}a{width:26px;height:26px;display:grid;place-items:center;' +
    'margin-right:6px;border-radius:6px;color:inherit;text-decoration:none}a:hover{background:#8883}</style>' +
    '<span>' + title + '</span><a href="breadboard-extension://close/" aria-label="Close side panel" title="Close side panel">' +
    '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M4 4L12 12M4 12L12 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></a>',
  );
}

interface Surface {
  id: string;
  contextId: string;
  window: BrowserWindow;
  tabId?: number;
  view: WebContentsView;
  header?: WebContentsView;
  size: Size;
  url: string;
  loaded: boolean;
  close(): void;
}

/** Extension documents are separate sandboxed views in the regular browser
 * partition. They never inherit a toolbar preload or the shell's session. */
export class ExtensionSurfaces {
  private readonly panels = new Map<number, Surface>();
  private readonly popups = new Map<number, Surface>();

  constructor(
    private readonly session: Session,
    private readonly layout: (window: BrowserWindow) => void,
    private readonly openUrl: (window: BrowserWindow, url: string, background: boolean) => void,
    private readonly emit: (id: string, name: string, details: unknown) => void,
    private readonly gesture: (id: string) => void,
    private readonly prompting: (window: BrowserWindow) => boolean,
  ) {}

  windowFor(contents: WebContents): number | undefined {
    return [...this.panels.values(), ...this.popups.values()].find(item => item.view.webContents === contents)?.window.id;
  }

  contexts(id: string) {
    return [...this.panels.values(), ...this.popups.values()].flatMap(item => {
      if (item.id !== id || item.window.isDestroyed()) return [];
      const document = extensionDocument(item.view.webContents, this.session, id);
      if (!document) return [];
      return [{
        contextType: item.header ? "SIDE_PANEL" : "POPUP", contextId: item.contextId, documentId: item.contextId,
        windowId: item.window.id, tabId: item.header ? item.tabId ?? -1 : -1, frameId: 0,
        documentUrl: document.url, documentOrigin: document.origin, incognito: false,
      }];
    });
  }

  close(id: string, windowId?: number, tabId?: number) {
    for (const panel of this.panels.values()) {
      if (panel.id === id && (windowId === undefined || windowId === panel.window.id) &&
          (tabId === undefined || tabId === panel.tabId)) panel.close();
    }
  }

  closeWindow(window: BrowserWindow) {
    this.panels.get(window.id)?.close();
    this.popups.get(window.id)?.close();
  }

  async togglePanel(extension: Extension, tab: ExtensionTab, path: string, tabSpecific: boolean) {
    const panel = this.panels.get(tab.window.id);
    if (panel?.id === extension.id && panel.tabId === (tabSpecific ? tab.page.id : undefined)) return panel.close();
    return this.show(extension, tab, path, "panel", tabSpecific);
  }

  unload(id: string) {
    this.close(id);
    for (const popup of this.popups.values()) if (popup.id === id) popup.close();
  }

  tabRemoved(tabId: number) {
    for (const panel of [...this.panels.values(), ...this.popups.values()]) if (panel.tabId === tabId) panel.close();
  }

  async show(extension: Extension, tab: ExtensionTab, path: string, kind: "panel" | "popup", tabSpecific = false) {
    const { window, page } = tab;
    const windowId = window.id;
    const tabId = tabSpecific || kind === "popup" ? page.id : undefined;
    const url = extensionPageUrl(extension.id, path);
    const list = kind === "panel" ? this.panels : this.popups;
    const old = list.get(windowId);
    if (old && old.url === url && old.tabId === tabId && old.view.webContents && !old.view.webContents.isDestroyed()) {
      old.view.webContents.focus();
      return;
    }
    old?.close();
    const view = new WebContentsView({ webPreferences: {
      ...sandbox, session: this.session, enablePreferredSizeMode: kind === "popup",
    } });
    const contents = view.webContents;
    const contentsId = contents.id;
    // Replace the product's global navigation guard with the owner-only
    // policy below, so relative links in popups and settings can navigate.
    allowExternalBrowserNavigationFor(contentsId);
    contents.once("destroyed", () => revokeExternalBrowserNavigationFor(contentsId));
    const header = kind === "panel" ? new WebContentsView({ webPreferences: sandbox }) : undefined;
    const details = { windowId, tabId, path };
    // Native focus callbacks can run inside Chromium's window teardown.
    // Removing a focused child view during that callback is re-entrant.
    const dismiss = () => { if (!this.prompting(window)) setImmediate(close); };
    const close = () => {
      if (list.get(windowId) !== surface) return;
      list.delete(windowId);
      window.removeListener("closed", close);
      window.removeListener("blur", dismiss);
      for (const layer of [header, view]) {
        if (!layer) continue;
        if (!window.isDestroyed()) window.contentView.removeChildView(layer);
        if (layer.webContents && !layer.webContents.isDestroyed()) layer.webContents.close();
      }
      if (header && surface.loaded) this.emit(extension.id, "sidePanel.onClosed", details);
      if (!window.isDestroyed()) this.layout(window);
    };
    const surface: Surface = {
      id: extension.id, contextId: randomUUID(), view, header, window, tabId, url,
      size: { width: 360, height: 480 }, loaded: false, close,
    };
    list.set(windowId, surface);
    window.once("closed", close);
    contents.once("render-process-gone", close);
    contents.once("destroyed", close);
    contents.on("before-mouse-event", (_event, input) => {
      if (input.type === "mouseDown" && view.getVisible()) this.gesture(extension.id);
    });
    contents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && !input.isAutoRepeat && view.getVisible()) this.gesture(extension.id);
      if (input.type === "keyDown" && input.key === "Escape") { event.preventDefault(); close(); }
    });
    contents.setWindowOpenHandler(({ url, disposition }) => {
      if (/^https?:\/\//i.test(url) || extensionOriginId(url) === extension.id) this.openUrl(window, url, disposition === "background-tab");
      return { action: "deny" };
    });
    contents.on("will-navigate", (event, url) => {
      if (extensionOriginId(url) === extension.id) return;
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) this.openUrl(window, url, false);
    });
    contents.on("will-redirect", (event, url, _inPlace, main) => {
      if (main && extensionOriginId(url) !== extension.id) event.preventDefault();
    });
    contents.on("did-navigate", (_event, target) => {
      if (extensionOriginId(target) !== extension.id) close();
      else { surface.url = target; surface.contextId = randomUUID(); }
    });
    contents.on("did-navigate-in-page", (_event, target, main) => {
      if (main && extensionOriginId(target) === extension.id) surface.url = target;
    });
    if (header) {
      header.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      header.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        if (url === "breadboard-extension://close/") close();
      });
    } else {
      window.on("blur", dismiss);
      // Replacing an extension document briefly blurs its render widget.
      // Dismiss on an outside click, not a link within the same popup.
      contents.on("blur", () => {
        if (surface.loaded && !contents.isDestroyed() && !contents.isLoadingMainFrame()) dismiss();
      });
      contents.on("preferred-size-changed", (_event, size) => {
        if (size.width < 1 || size.height < 1) return;
        surface.size = size;
        if (surface.loaded) this.layout(window);
      });
      view.setBorderRadius(8);
    }
    try {
      await Promise.all([contents.loadURL(url), header?.webContents.loadURL(panelHeader(extension.name))]);
      if (list.get(windowId) !== surface || window.isDestroyed()) return;
      surface.loaded = true;
      this.layout(window);
      if (header) this.emit(extension.id, "sidePanel.onOpened", details);
      if (view.getVisible()) contents.focus();
    } catch (error) {
      close();
      throw error;
    }
  }

  width(window: BrowserWindow, tabId: number, available: number) {
    const panel = this.panels.get(window.id);
    if (!panel?.loaded || (panel.tabId !== undefined && tabId !== panel.tabId)) return 0;
    return Math.max(0, Math.min(440, Math.max(320, Math.round(available * 0.34)), available - 1));
  }

  /** Return visible layers in stacking order, below toolbar menus. */
  views(window: BrowserWindow, tabId: number | undefined, top: number, available: number): WebContentsView[] {
    const result: WebContentsView[] = [];
    const { width, height } = window.getContentBounds();
    const panel = this.panels.get(window.id);
    if (panel?.loaded && panel.header) {
      const w = tabId === undefined ? 0 : this.width(window, tabId, available);
      panel.header.setVisible(w > 0);
      panel.view.setVisible(w > 0);
      if (w) {
        panel.header.setBounds({ x: width - w, y: top, width: w, height: HEADER_HEIGHT });
        panel.view.setBounds({ x: width - w, y: top + HEADER_HEIGHT, width: w, height: Math.max(1, height - top - HEADER_HEIGHT) });
        result.push(panel.header, panel.view);
      }
    }
    const popup = this.popups.get(window.id);
    if (popup?.loaded) {
      if (tabId !== popup.tabId) { popup.close(); return result; }
      const w = Math.max(1, Math.min(Math.max(120, popup.size.width), 800, width - 16));
      const h = Math.max(1, Math.min(Math.max(60, popup.size.height), 600, height - top - 8));
      popup.view.setBounds({ x: Math.max(0, width - w - 8), y: top, width: w, height: h });
      result.push(popup.view);
    }
    return result;
  }
}
