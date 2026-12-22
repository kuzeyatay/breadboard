import { randomUUID } from "node:crypto";
import { webFrameMain, type BrowserWindow, type Extension, type Session, type WebContents, type WebFrameMain } from "electron";
import { extensionDocument } from "./extension-contexts";
import { extensionOriginId, extensionPageUrl, hasPageAccess, hasPermission, matchesPage } from "./extension-policy";
import { additionalPermissions } from "./extension-permissions";
import type { TabGroup } from "../shared/tab-groups";

export interface ExtensionTab {
  page: WebContents;
  window: BrowserWindow;
  active: boolean;
  index: number;
  url: string;
  title: string;
  favIconUrl?: string;
  group?: TabGroup;
  activate(): void;
  navigate(url: string): void;
  remove(): void;
  move(index: number): void;
  groupWith(id?: string | null): string | undefined;
}

export interface ExtensionWindow {
  window: BrowserWindow;
  tabs: ExtensionTab[];
  closed: { sessionId: string; url: string; lastModified: number; restore(): number }[];
  create(url: string, background: boolean, openerTabId?: number): number;
  openAuth(): { page: WebContents; signal: AbortSignal; close(): void };
  moveGroup(id: string, index: number): void;
  close(): void;
  changed(): void;
}

type Info = Record<string, any>;
type Notify = (name: string, ...args: unknown[]) => void;

function validateUrl(extension: Extension, value: unknown): string {
  if (value === "about:blank") return value;
  if (typeof value === "string" && (!/^[\s]*[a-z][a-z0-9+.-]*:/i.test(value) || /^chrome-extension:/i.test(value))) {
    return extensionPageUrl(extension.id, value);
  }
  if (typeof value !== "string" || value.length > 32_768 || !/^https?:\/\//i.test(value)) throw new Error("Expected an HTTP or HTTPS tab URL.");
  const url = new URL(value);
  if (url.username || url.password) throw new Error("Invalid tab URL.");
  return url.href;
}

const documents = new WeakMap<WebFrameMain, string>();
function documentId(frame: WebFrameMain) {
  if (!documents.has(frame)) documents.set(frame, randomUUID());
  return documents.get(frame)!;
}

function frameDetails(frame: WebFrameMain) {
  const parent = frame.parent;
  return {
    documentId: documentId(frame), ...(parent && { parentDocumentId: documentId(parent) }),
    frameId: parent ? frame.frameTreeNodeId : 0,
    parentFrameId: parent ? parent.parent ? parent.frameTreeNodeId : 0 : -1,
    frameType: parent ? "sub_frame" : "outermost_frame",
    documentLifecycle: "active", url: frame.url, errorOccurred: false,
  };
}

function frames(page: WebContents) {
  return page.mainFrame.framesInSubtree.filter(frame => !frame.isDestroyed() && !frame.detached && /^https?:\/\//i.test(frame.url)).map(frameDetails);
}

function asWindow(win: BrowserWindow) {
  const { x, y, width, height } = win.getBounds();
  return {
    id: win.id, type: "normal", focused: win.isFocused(), incognito: false, alwaysOnTop: win.isAlwaysOnTop(),
    left: x, top: y, width, height,
    state: win.isFullScreen() ? "fullscreen" : win.isMinimized() ? "minimized" : win.isMaximized() ? "maximized" : "normal",
  };
}

/** Chromium's extension tab IDs are WebContents IDs. Never expose the shell,
 * dashboard, private tabs, background receivers or automation surfaces here. */
export class ExtensionTabs {
  private readonly groupIds = new Map<string, number>();
  private nextGroupId = 1;
  private readonly grants = new Map<number, Map<string, string>>();
  private previous = new Map<number, Info>();
  private previousWindows = new Map<number, boolean>();
  private previousGroups = new Map<number, Info>();
  private previousClosed?: string[];
  private readonly openers = new Map<number, number>();
  private readonly ownedWindows = new Map<BrowserWindow, string>();
  private readonly captures = new Map<string, number[]>();
  private scheduled = false;
  private lastFocused?: number;

  constructor(
    readonly windows: () => ExtensionWindow[],
    private readonly openWindow: (url: string) => BrowserWindow | void,
    private readonly notify: Notify,
    private readonly enabled: () => boolean,
    private readonly allowed: (url: string) => boolean = url => /^https?:\/\//i.test(url),
  ) {}

  all(): ExtensionTab[] { return this.windows().flatMap(win => win.tabs); }

  contexts(id: string, session: Session) {
    return this.all().flatMap(tab => {
      if (tab.window.isDestroyed() || extensionOriginId(tab.url) !== id) return [];
      const document = extensionDocument(tab.page, session, id);
      if (!document || document.url !== tab.url) return [];
      const key = documentId(document.frame);
      return [{
        contextType: "TAB", contextId: key, documentId: key, windowId: tab.window.id, tabId: tab.page.id, frameId: 0,
        documentUrl: tab.url, documentOrigin: document.origin, incognito: false,
      }];
    });
  }

  tab(id: unknown): ExtensionTab {
    const tab = this.all().find(tab => tab.page.id === id);
    if (!tab) throw new Error("Unknown browser tab.");
    return tab;
  }

  current(id?: number): ExtensionWindow {
    const windows = this.windows();
    const found = id !== undefined && id !== -2 ? windows.find(win => win.window.id === id)
      : windows.find(win => win.window.isFocused()) ?? windows.find(win => win.window.id === this.lastFocused) ?? windows[0];
    if (!found) throw new Error("No regular browser window.");
    return found;
  }

  grant(extension: Extension, tab: ExtensionTab) {
    if (!hasPermission(extension, "activeTab") || !this.allowed(tab.url)) return;
    const grants = this.grants.get(tab.page.id) ?? new Map<string, string>();
    grants.set(extension.id, new URL(tab.url).origin);
    this.grants.set(tab.page.id, grants);
  }

  revokeActiveTab(extensionId: string): void {
    for (const grants of this.grants.values()) grants.delete(extensionId);
  }

  hasTemporaryAccess(extension: Extension, tab: ExtensionTab): boolean {
    if (tab.page.isDestroyed() || tab.page.getURL() !== tab.url || !this.allowed(tab.url)) return false;
    return this.grants.get(tab.page.id)?.get(extension.id) === new URL(tab.url).origin ||
      additionalPermissions(extension).origins.some(pattern => matchesPage(pattern, tab.url));
  }

  forget(extensionId: string): void {
    this.revokeActiveTab(extensionId);
    this.captures.delete(extensionId);
    for (const [win, id] of this.ownedWindows) if (id === extensionId) this.ownedWindows.delete(win);
    if (!this.enabled()) {
      this.grants.clear();
      this.groupIds.clear();
      this.previous.clear();
      this.previousGroups.clear();
      this.previousWindows.clear();
      this.openers.clear();
      this.previousClosed = undefined;
    }
  }

  opened(source: WebContents, target: WebContents, url: string) {
    if (!this.enabled() || !/^https?:\/\//i.test(url) || source.session !== target.session) return;
    this.openers.set(target.id, source.id);
    this.notify("webNavigation.onCreatedNavigationTarget", {
      sourceTabId: source.id, sourceFrameId: 0, tabId: target.id, timeStamp: Date.now(), url,
    });
  }

  private groupId(id: string) {
    if (!this.groupIds.has(id)) this.groupIds.set(id, this.nextGroupId++);
    return this.groupIds.get(id)!;
  }

  private group(tab: ExtensionTab) {
    const group = tab.group!;
    return { id: this.groupId(group.id), windowId: tab.window.id, title: group.name, collapsed: group.collapsed,
      color: group.color === "gray" ? "grey" : group.color };
  }

  private snapshot(tab: ExtensionTab) {
    const { page, window, title, active, index, url, favIconUrl, group } = tab;
    return {
      id: page.id, windowId: window.id, index, active, highlighted: active, selected: active, incognito: false, pinned: false,
      openerTabId: this.openers.get(page.id),
      groupId: group ? this.groupId(group.id) : -1, url, title, favIconUrl, status: page.isLoadingMainFrame() ? "loading" : "complete",
      audible: page.isCurrentlyAudible(), discarded: false, mutedInfo: { muted: page.isAudioMuted() },
    };
  }

  describe(extension: Extension, tab: ExtensionTab): Info { return this.redact(extension, this.snapshot(tab)); }

  private redact(extension: Extension, snapshot: Info, details = snapshot): Info {
    if (extensionOriginId(snapshot.url) === extension.id || hasPermission(extension, "tabs") || hasPageAccess(extension, snapshot.url) ||
        this.grants.get(snapshot.id)?.get(extension.id) === new URL(snapshot.url).origin) return details;
    const { url, title, favIconUrl, pendingUrl, ...publicDetails } = details;
    return publicDetails;
  }

  eventArgs(extension: Extension, name: string, args: unknown[]): unknown[] | undefined {
    if (name === "tabs.onCreated") return [this.redact(extension, args[0] as Info)];
    if (name !== "tabs.onUpdated") return args;
    const tab = args[2] as Info;
    const diff = this.redact(extension, tab, args[1] as Info);
    if (Object.keys(diff).length) return [args[0], diff, this.redact(extension, tab)];
    return undefined;
  }

  // Coalesce the many UI broadcasts in one tab transition, without polling
  // all web contents or emitting spurious activations when focus is in a popup.
  changed() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.enabled()) return;
      const windows = this.windows();
      const closed = windows.flatMap(win => win.closed.map(item => item.sessionId));
      if (this.previousClosed && (this.previousClosed.length !== closed.length ||
          closed.some((url, i) => url !== this.previousClosed![i]))) this.notify("sessions.onChanged");
      this.previousClosed = closed;
      const next = new Map<number, Info>();
      const groups = new Map<number, Info>();
      const focused = windows.find(win => win.window.isFocused())?.window.id;
      if (focused !== undefined) this.lastFocused = focused;
      const windowStates = new Map(windows.map(({ window }) => [window.id, window.isFocused()]));
      for (const { window, tabs } of windows) {
        if (!this.previousWindows.has(window.id)) this.notify("windows.onCreated", asWindow(window));
        for (const tab of tabs) {
          const info = this.snapshot(tab);
          next.set(info.id, info);
          const old = this.previous.get(info.id);
          if (!old) this.notify("tabs.onCreated", info);
          else {
            if (old.windowId !== info.windowId) {
              this.notify("tabs.onDetached", info.id, { oldWindowId: old.windowId, oldPosition: old.index });
              this.notify("tabs.onAttached", info.id, { newWindowId: info.windowId, newPosition: info.index });
            } else if (old.index !== info.index) this.notify("tabs.onMoved", info.id, { windowId: info.windowId, fromIndex: old.index, toIndex: info.index });
            const diff: Info = {};
            for (const key of ["status", "url", "title", "favIconUrl", "audible", "groupId"] as const) {
              if (old[key] !== info[key]) diff[key] = info[key];
            }
            if (old.mutedInfo.muted !== info.mutedInfo.muted) diff.mutedInfo = info.mutedInfo;
            if (Object.keys(diff).length) this.notify("tabs.onUpdated", info.id, diff, info);
          }
          if (info.active && (!old?.active || old.windowId !== info.windowId)) {
            this.notify("tabs.onActivated", { tabId: info.id, windowId: info.windowId });
            this.notify("tabs.onHighlighted", { tabIds: [info.id], windowId: info.windowId });
          }
          if (tab.group && !groups.has(info.groupId)) {
            const group = this.group(tab);
            groups.set(info.groupId, group);
            const before = this.previousGroups.get(info.groupId);
            if (!before) this.notify("tabGroups.onCreated", group);
            else if (JSON.stringify(before) !== JSON.stringify(group)) this.notify("tabGroups.onUpdated", group);
          }
        }
      }
      for (const [id, old] of this.previous) if (!next.has(id)) {
        this.grants.delete(id);
        this.notify("tabs.onRemoved", id, { windowId: old.windowId, isWindowClosing: !windowStates.has(old.windowId) });
      }
      for (const [id, opener] of this.openers) if (!next.has(id) || !next.has(opener)) this.openers.delete(id);
      for (const [id, group] of this.previousGroups) if (!groups.has(id)) this.notify("tabGroups.onRemoved", group);
      for (const [key, id] of this.groupIds) if (!groups.has(id)) this.groupIds.delete(key);
      for (const id of this.previousWindows.keys()) if (!windowStates.has(id)) this.notify("windows.onRemoved", id);
      if (focused !== [...this.previousWindows].find(([, active]) => active)?.[0]) this.notify("windows.onFocusChanged", focused ?? -1);
      this.previousWindows = windowStates;
      this.previous = next;
      this.previousGroups = groups;
    });
  }

  watch(page: WebContents, visibleToExtensions: () => boolean) {
    const commits = new WeakMap<WebFrameMain, string>();
    const frameFor = (main: boolean, processId: number, routingId: number) =>
      main ? page.mainFrame : webFrameMain.fromId(processId, routingId);
    const send = (name: string, url: string, frame: WebFrameMain | undefined, extra?: Info) => {
      if (!this.enabled() || !frame || frame.isDestroyed() || frame.detached || !/^https?:\/\//i.test(url) || !visibleToExtensions()) return;
      this.notify("webNavigation." + name, { ...frameDetails(frame), url, tabId: page.id, timeStamp: Date.now(), ...extra });
    };
    page.on("did-frame-navigate", (_event, url, _code, _text, main, processId, routingId) => {
      const frame = frameFor(main, processId, routingId);
      if (main) {
        const grants = this.grants.get(page.id);
        if (grants) for (const [id, origin] of grants) if (new URL(url).origin !== origin) grants.delete(id);
      }
      if (frame && this.enabled()) { commits.set(frame, url); documents.set(frame, randomUUID()); }
      send("onCommitted", url, frame, { transitionType: main ? "link" : "auto_subframe", transitionQualifiers: [] });
    });
    page.on("dom-ready", () => send("onDOMContentLoaded", page.getURL(), page.mainFrame));
    page.on("did-frame-finish-load", (_event, main, processId, routingId) => {
      const frame = frameFor(main, processId, routingId);
      if (frame && !frame.isDestroyed()) send("onCompleted", frame.url, frame);
    });
    page.on("did-navigate-in-page", (_event, url, main, processId, routingId) => {
      const frame = frameFor(main, processId, routingId);
      if (!frame || !this.enabled()) return;
      const old = commits.get(frame);
      commits.set(frame, url);
      const fragment = old !== url && old?.split("#")[0] === url.split("#")[0];
      send(fragment ? "onReferenceFragmentUpdated" : "onHistoryStateUpdated", url, frame, { transitionType: "link", transitionQualifiers: [] });
    });
    page.on("did-fail-load", (_event, _code, error, url, main, processId, routingId) =>
      send("onErrorOccurred", url, frameFor(main, processId, routingId), { error, errorOccurred: true }));
    return (url: string, main: boolean, processId: number, routingId: number) =>
      send("onBeforeNavigate", url, frameFor(main, processId, routingId));
  }

  // Capture the active page's own surface, never the desktop or shell. Check
  // the grant again after Chromium returns the pixels in case the tab changed.
  private async capture(extension: Extension, win: ExtensionWindow, options: Info = {}) {
    const tab = win.tabs.find(t => t.active);
    if (!tab) throw new Error("No active browser tab.");
    const { page, url } = tab;
    const valid = () => {
      if (page.isDestroyed() || page.getURL() !== url || !this.allowed(url) || page.isLoadingMainFrame()) return false;
      const hosts = extension.manifest.manifest_version === 2 ? extension.manifest.permissions : extension.manifest.host_permissions;
      return hosts?.includes("<all_urls>") || additionalPermissions(extension).origins.includes("<all_urls>") ||
        this.grants.get(page.id)?.get(extension.id) === new URL(url).origin;
    };
    if (!valid()) throw new Error("Capturing this page requires all URLs or activeTab access.");
    const { format = "jpeg", quality = 92 } = options;
    if (!["png", "jpeg"].includes(format) || !Number.isInteger(quality) || quality < 0 || quality > 100) {
      throw new Error("Invalid image format or quality.");
    }
    const now = Date.now();
    const recent = (this.captures.get(extension.id) ?? []).filter(time => now - time < 1000);
    if (recent.length >= 2) throw new Error("MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota exceeded.");
    this.captures.set(extension.id, [...recent, now]);
    const image = await page.capturePage();
    if (image.isEmpty() || !valid() || !this.all().some(t => t.page === page && t.window === win.window && t.active && t.url === url)) {
      throw new Error("The visible tab changed during capture.");
    }
    const data = format === "png" ? image.toPNG() : image.toJPEG(quality);
    return "data:image/" + format + ";base64," + data.toString("base64");
  }

  invoke(extension: Extension, method: string, args: any[], windowId?: number, gesture = false): unknown {
    const [first, second] = args;
    const current = (id?: number) => this.current(id === undefined || id === -2 ? windowId : id);
    const activeTab = () => current().tabs.find(t => t.active);
    const windowInfo = (win: ExtensionWindow, options?: Info) => ({
      ...asWindow(win.window), ...(options?.populate && { tabs: win.tabs.map(tab => this.describe(extension, tab)) }),
    });
    switch (method) {
      case "search.query": {
        if (typeof first?.text !== "string" || !first.text.trim() || first.text.length > 4096 ||
            (first.tabId !== undefined && first.disposition !== undefined)) throw new Error("Invalid browser search.");
        const url = "https://www.google.com/search?q=" + encodeURIComponent(first.text.trim());
        const destination = first.disposition ?? "CURRENT_TAB";
        if (destination === "NEW_WINDOW") this.invoke(extension, "windows.create", [{ url }], windowId, gesture);
        else if (destination === "NEW_TAB") current().create(url, !gesture);
        else if (destination === "CURRENT_TAB") {
          const tab = first.tabId === undefined ? activeTab() : this.tab(first.tabId);
          if (!tab) throw new Error("No active browser tab.");
          tab.navigate(url);
        } else throw new Error("Invalid search destination.");
        return;
      }
      case "webNavigation.getAllFrames": return frames(this.tab(first.tabId).page);
      case "webNavigation.getFrame": {
        const pages = first.tabId !== undefined ? [this.tab(first.tabId)] : this.all();
        if (first.frameId === undefined && first.documentId === undefined) throw new Error("Missing frame or document id.");
        return pages.flatMap(t => frames(t.page)).find(frame => (first.frameId === undefined || frame.frameId === first.frameId) &&
          (first.documentId === undefined || frame.documentId === first.documentId)) ?? null;
      }
      case "tabs.get": return this.describe(extension, this.tab(first));
      case "tabs.query": {
        const query = first ?? {};
        const windows = this.windows();
        if (!windows.length) return [];
        const target = query.currentWindow || query.lastFocusedWindow || query.windowId === -2 ? current().window.id : query.windowId;
        return windows.flatMap(win => win.tabs).map(tab => this.describe(extension, tab)).filter(info => {
          if (target !== undefined && target !== info.windowId) return false;
          for (const key of ["active", "index", "highlighted", "incognito", "groupId", "pinned", "status", "audible", "discarded"]) {
            if (query[key] !== undefined && query[key] !== info[key]) return false;
          }
          if (query.muted !== undefined && query.muted !== info.mutedInfo.muted) return false;
          if (query.url !== undefined && (!info.url || ![query.url].flat().some(pattern => matchesPage(pattern, info.url)))) return false;
          if (typeof query.title === "string" && !info.title?.includes(query.title.replaceAll("*", ""))) return false;
          return true;
        });
      }
      case "tabs.create": {
        const win = current(first.windowId);
        if (first.openerTabId !== undefined && !win.tabs.some(tab => tab.page.id === first.openerTabId)) throw new Error("Invalid opener tab.");
        // A worker starting up or waking for a timer must not take focus.
        const id = win.create(validateUrl(extension, first.url ?? "about:blank"), !gesture || first.active === false, first.openerTabId);
        if (first.openerTabId !== undefined) this.openers.set(id, first.openerTabId);
        const tab = this.tab(id);
        if (Number.isInteger(first.index)) tab.move(first.index);
        return this.describe(extension, this.tab(id));
      }
      case "tabs.duplicate": {
        const tab = this.tab(first);
        const id = current(tab.window.id).create(validateUrl(extension, tab.url), !gesture);
        return this.describe(extension, this.tab(id));
      }
      case "tabs.captureVisibleTab": return typeof first === "number" ?
        this.capture(extension, current(first), second) : this.capture(extension, current(), first ?? second);
      case "tabs.highlight": {
        const win = current(first.windowId);
        const indices = [first.tabs].flat();
        const tab = win.tabs[indices[0]];
        if (indices.length !== 1 || !Number.isInteger(indices[0]) || !tab) throw new Error("Expected one browser tab index.");
        tab.activate();
        return windowInfo(current(win.window.id), { populate: true });
      }
      case "tabs.getZoomSettings": case "tabs.detectLanguage":
      case "tabs.reload": case "tabs.goBack": case "tabs.goForward": case "tabs.getZoom": case "tabs.setZoom": {
        const hasId = typeof first === "number" && (method !== "tabs.setZoom" || second !== undefined);
        const tab = hasId ? this.tab(first) : activeTab();
        if (!tab) throw new Error("No active browser tab.");
        const { page } = tab;
        if (method === "tabs.detectLanguage") {
          if (!this.allowed(tab.url) || tab.url !== page.getURL()) return "und";
          return page.executeJavaScriptInIsolatedWorld(1001, [{ code: "document.documentElement?.lang || ''" }])
            .then((lang: unknown) => typeof lang === "string" && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(lang) ? lang : "und");
        }
        if (method === "tabs.reload") return (hasId ? second : first)?.bypassCache ? page.reloadIgnoringCache() : page.reload();
        if (method === "tabs.getZoom") return page.getZoomFactor();
        const zoomSettings = { mode: "automatic", scope: "per-origin", defaultZoomFactor: 1 };
        if (method === "tabs.getZoomSettings") return zoomSettings;
        if (method === "tabs.setZoom") {
          const factor = hasId ? second : first;
          if (factor !== 0 && (!Number.isFinite(factor) || factor < 0.25 || factor > 5)) throw new Error("Invalid zoom factor.");
          const oldZoomFactor = page.getZoomFactor();
          page.setZoomFactor(factor || 1);
          const newZoomFactor = page.getZoomFactor();
          if (newZoomFactor !== oldZoomFactor) this.notify("tabs.onZoomChange", { tabId: page.id, oldZoomFactor, newZoomFactor, zoomSettings });
          return;
        }
        const history = page.navigationHistory;
        if (method === "tabs.goBack" && history.canGoBack()) return history.goBack();
        if (method === "tabs.goForward" && history.canGoForward()) return history.goForward();
        throw new Error("No matching navigation history entry.");
      }
      case "tabs.update": {
        const tab = typeof first === "number" ? this.tab(first) : activeTab();
        const options = typeof first === "number" ? second : first;
        if (!tab) throw new Error("No active browser tab.");
        if (options.url !== undefined) tab.navigate(validateUrl(extension, options.url));
        if (typeof options.muted === "boolean") tab.page.setAudioMuted(options.muted);
        if (options.active || options.highlighted) tab.activate();
        return this.describe(extension, this.tab(tab.page.id));
      }
      case "tabs.remove": return [first].flat().map(id => this.tab(id)).forEach(tab => tab.remove());
      case "tabs.move": {
        if (!Number.isInteger(second.index)) throw new Error("Invalid tab index.");
        const results = [first].flat().map((id, i) => {
          const tab = this.tab(id);
          if (second.windowId !== undefined && second.windowId !== tab.window.id) throw new Error("Cannot move tabs between windows.");
          tab.move(second.index < 0 ? -1 : second.index + i);
          return this.describe(extension, this.tab(id));
        });
        return Array.isArray(first) ? results : results[0];
      }
      case "tabs.group": {
        const tabs = [first.tabIds].flat().map(id => this.tab(id));
        const group = first.groupId === undefined ? undefined : tabs[0]?.window && this.all().find(tab =>
          tab.window === tabs[0]?.window && tab.group && this.groupId(tab.group.id) === first.groupId)?.group;
        if (!tabs.length || tabs.some(tab => tab.window !== tabs[0]?.window) || (first.groupId !== undefined && !group)) throw new Error("Invalid tab group.");
        let id = group?.id;
        for (const tab of tabs) id = tab.groupWith(id);
        if (!id) throw new Error("Could not create tab group.");
        return this.groupId(id);
      }
      case "tabs.ungroup": return [first].flat().map(id => this.tab(id)).forEach(tab => tab.groupWith(null));
      case "tabGroups.get": case "tabGroups.query": case "tabGroups.update": case "tabGroups.move": {
        const groups = new Map(this.all().filter(t => t.group).map(t => [this.groupId(t.group!.id), t]));
        if (method === "tabGroups.query") return [...groups.values()].map(tab => this.group(tab)).filter(group =>
          ["windowId", "color", "title", "collapsed"].every(key => first?.[key] === undefined || (group as Info)[key] === first[key]));
        const tab = groups.get(first);
        if (!tab?.group) throw new Error("Unknown tab group.");
        if (method === "tabGroups.move") {
          if (!Number.isInteger(second.index) || second.index < -1 ||
              (second.windowId !== undefined && second.windowId !== tab.window.id)) throw new Error("Invalid group destination.");
          current(tab.window.id).moveGroup(tab.group.id, second.index);
          this.notify("tabGroups.onMoved", this.group(tab));
        }
        if (method === "tabGroups.update") {
          if (typeof second.title === "string") tab.group.name = second.title.slice(0, 80);
          if (typeof second.collapsed === "boolean") tab.group.collapsed = second.collapsed;
          if (["blue", "purple", "cyan", "orange", "yellow", "pink", "green", "grey", "red"].includes(second.color)) {
            tab.group.color = second.color === "grey" ? "gray" : second.color;
          }
          current(tab.window.id).changed();
        }
        return this.group(tab);
      }
      case "windows.getCurrent": case "windows.getLastFocused": return windowInfo(current(), first);
      case "windows.getAll": return this.windows().map(win => windowInfo(win, first));
      case "windows.get": return windowInfo(current(first), second);
      case "windows.create": {
        if (!gesture) throw new Error("Opening a browser window requires a user gesture.");
        if (first?.incognito || first?.tabId !== undefined) throw new Error("Only new regular browser windows are available.");
        const urls = [first?.url ?? "about:blank"].flat().map(value => validateUrl(extension, value));
        if (!urls.length || urls.length > 32) throw new Error("Invalid set of browser tabs.");
        const win = this.openWindow(urls[0]!);
        if (win) {
          const opened = current(win.id);
          this.ownedWindows.set(win, extension.id);
          win.once("closed", () => this.ownedWindows.delete(win));
          for (const url of urls.slice(1)) opened.create(url, true);
          return windowInfo(current(win.id), { populate: true });
        }
        throw new Error("Could not open browser window.");
      }
      case "windows.update": {
        const win = current(first);
        if (second.focused && !gesture) throw new Error("Focusing a browser window requires a user gesture.");
        if (second.focused) { win.window.restore(); win.window.focus(); }
        return windowInfo(win);
      }
      case "windows.remove": {
        const win = current(first);
        if (this.ownedWindows.get(win.window) !== extension.id) throw new Error("Extensions can close only their own browser windows.");
        return win.close();
      }
      case "sessions.getRecentlyClosed": case "sessions.restore": {
        const entries = this.windows().flatMap(win => win.closed.map(item => ({ ...item, windowId: win.window.id })))
          .sort((a, b) => b.lastModified - a.lastModified);
        if (method === "sessions.restore") {
          const item = first === undefined ? entries[0] : entries.find(t => t.sessionId === first);
          if (!item) throw new Error("No matching closed browser tab.");
          const tab = this.tab(item.restore());
          return { lastModified: Math.floor(item.lastModified / 1000), tab: this.describe(extension, tab) };
        }
        return entries.slice(0, Math.min(25, Math.max(0, first?.maxResults ?? 25))).map(({ sessionId, windowId, lastModified, url }) => ({
          lastModified: Math.floor(lastModified / 1000), tab: { url, sessionId, windowId, incognito: false },
        }));
      }
      default: throw new Error("Unknown browser tab operation.");
    }
  }
}
