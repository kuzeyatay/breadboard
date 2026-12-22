import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { dialog, ipcMain, webContents, type BrowserWindow, type ContextMenuParams, type Extension, type Input, type MessageBoxOptions,
  type MenuItemConstructorOptions, type ServiceWorkerMain, type Session, type WebContents, type WebFrameMain } from "electron";
import type { BrowserBookmark, BrowserExtensionView, BrowserHistoryEntry } from "../shared/ipc-contract";
import { browserApis } from "../shared/extension-api";
import type { BrowserHistoryChange } from "./browser-history";
import type { BrowserDownloads } from "./browser-downloads";
import { forwardExtensionGesture } from "./extension-gesture";
import { ExtensionCookies } from "./extension-cookies";
import { ExtensionContent } from "./extension-content";
import { extensionContexts } from "./extension-contexts";
import { ExtensionDebugger } from "./extension-debugger";
import { ExtensionIdentity } from "./extension-identity";
import { additionalPermissions, extensionLabel, ExtensionPermissions } from "./extension-permissions";
import { ExtensionDownloads } from "./extension-downloads";
import { ExtensionMenus } from "./extension-menus";
import { ExtensionNotifications } from "./extension-notifications";
import { bookmarkEdit, bookmarkEvents, historyItem, historyVisits, queryBookmarks, searchHistory } from "./extension-profile";
import { extensionOriginId, extensionPageUrl, hasPermission } from "./extension-policy";
import { ExtensionSurfaces } from "./extension-surfaces";
import { ExtensionSyncStorage } from "./extension-storage";
import { ExtensionScripts } from "./extension-scripts";
import { ExtensionTabs, type ExtensionTab, type ExtensionWindow } from "./extension-tabs";
import { atomicWriteFile } from "./runtime-config";

const CHANNEL = "breadboard:extension-api";
const EVENT = "breadboard:extension-event";
const STOP_CONTROL = "breadboard:stop-page-control";
const hosts = new WeakMap<Session, BrowserExtensionHost>();
let framesRegistered = false;

interface Options {
  directory: string;
  downloads?: BrowserDownloads;
  downloadDirectory(): string;
  openPdf(page: WebContents, file: string): Promise<boolean>;
  allowed(url: string): boolean;
  windows(): ExtensionWindow[];
  openWindow(url: string): BrowserWindow | void;
  layout(window: BrowserWindow): void;
  history(): Array<BrowserHistoryEntry & { activeDays?: number }>;
  bookmarks(window: BrowserWindow): { items: BrowserBookmark[]; save(items: BrowserBookmark[]): void } | undefined;
  changed(): void;
  log(line: string): void;
}

interface Panel { enabled: boolean; path?: string }
interface Action { enabled: boolean; title: string; badge: string; popup?: string }
interface State {
  extension: Extension;
  permissions: ExtensionPermissions;
  debugger: ExtensionDebugger;
  identity: ExtensionIdentity;
  commands: ReturnType<typeof commands>;
  menus: ExtensionMenus;
  notifications: ExtensionNotifications;
  sync: ExtensionSyncStorage;
  action: Action;
  actions: Map<number, Partial<Action>>;
  panel: Panel;
  panels: Map<number, Panel>;
  openPanelOnActionClick: boolean;
  workerEvents: Set<string>;
  frames: Map<WebFrameMain, Set<string>>;
  lifecycle?: { event: string; args: unknown[] };
  worker?: ServiceWorkerMain;
  workerId?: number;
  workerContextId?: string;
  workerReady?: boolean;
  waking?: Promise<ServiceWorkerMain>;
  save?: NodeJS.Immediate;
  gestureUntil: number;
  pendingGesture?: { token: string; tabId: number; frameToken: string; expires: number; forwarded: boolean };
}

function checkPermission(extension: Extension, name: string, event = false) {
  const dot = name.indexOf(".");
  const key = name.slice(0, dot);
  const api = key === "browserAction" || key === "pageAction" ? "action" : key;
  const spec = Object.hasOwn(browserApis, api) && browserApis[api];
  if (!spec || !(event ? spec.events : spec.methods).includes(name.slice(dot + 1))) throw new Error("Unknown extension API.");
  if (spec.permission && !hasPermission(extension, spec.permission)) throw new Error("Missing extension permission: " + spec.permission);
}

// Chrome reports API failures to the calling extension, including callbacks
// using runtime.lastError. Keep native stack traces out of the renderer.
async function reply(request: () => unknown) {
  try { return { value: await request() }; }
  catch (error) { return { error: error instanceof Error ? error.message : "Extension request failed." }; }
}

function commands(extension: Extension) {
  const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
  return Object.entries(extension.manifest.commands ?? {}).flatMap(([name, value]) => {
    if (!value || typeof value !== "object") return [];
    const { suggested_key, description } = value as { suggested_key?: Record<string, string>; description?: string };
    const shortcut = suggested_key?.[platform] ?? suggested_key?.default;
    return [{ name, description: typeof description === "string" ? description : "", shortcut: typeof shortcut === "string" ? shortcut : "" }];
  });
}

function shortcutMatches(input: Input, shortcut: string) {
  if (!shortcut || input.type !== "keyDown" || input.isAutoRepeat || !(input.control || input.meta || input.alt)) return false;
  const keys = shortcut.toLowerCase().split("+");
  const key = keys.pop();
  return keys.includes("ctrl") === input.control && keys.includes("shift") === input.shift &&
    keys.includes("alt") === input.alt && keys.includes("command") === input.meta &&
    (input.key.toLowerCase() === key || input.code.toLowerCase() === key);
}

/** Browser-owned APIs layered on Electron's native extension runtime. All
 * authority comes from the calling frame or worker and the loaded manifest.
 * No renderer-provided extension id, session, file path or IPC channel is trusted. */
export class BrowserExtensionHost {
  private readonly states = new Map<string, State>();
  private readonly trackedFrames = new WeakSet<WebFrameMain>();
  private readonly downloads: ExtensionDownloads;
  private readonly cookies: ExtensionCookies;
  private readonly prompting = new Set<BrowserWindow>();
  private quitting = false;
  readonly tabs: ExtensionTabs;
  readonly surfaces: ExtensionSurfaces;
  readonly content: ExtensionContent;
  private readonly scripts: ExtensionScripts;

  constructor(private readonly session: Session, private readonly options: Options) {
    const emit = (name: string, ...args: unknown[]) => this.emit(name, args);
    this.content = new ExtensionContent(options.directory);
    this.tabs = new ExtensionTabs(options.windows, options.openWindow, emit, () => !this.quitting && this.states.size > 0, options.allowed);
    this.scripts = new ExtensionScripts(this.tabs, async (extension, args) => {
      const state = this.states.get(extension.id);
      if (state?.extension !== extension) return false;
      return this.dispatch(state, "runtime.onScriptMessage", args);
    }, (extension, method, args) => {
      if (this.states.get(extension.id)?.extension !== extension) throw new Error("Extension is no longer available.");
      return this.invoke(extension.id, method, args);
    });
    this.cookies = new ExtensionCookies(session, () => this.tabs.all().map(tab => tab.page.id), options.allowed);
    session.cookies.on("changed", (_event, cookie, cause, removed) => {
      for (const [id, state] of this.states) {
        if (!this.subscribed(state, "cookies.onChanged") || !this.cookies.visible(state.extension, cookie)) continue;
        this.emit("cookies.onChanged", [{ cookie: { ...cookie, storeId: "0" }, removed,
          cause: cause.startsWith("inserted") ? "explicit" : cause.replace("-", "_") }], id);
      }
    });
    this.downloads = new ExtensionDownloads(session, emit, contents => this.tabs.all().some(tab => tab.page === contents), options.downloads);
    this.surfaces = new ExtensionSurfaces(session, options.layout, (window, url, background) => {
      try { options.windows().find(entry => entry.window === window)?.create(url, background); }
      catch (error) { options.log("Extension link failed: " + String(error)); }
    }, (id, name, details) => this.emit(name, [details], id), id => this.recordInput(id), window => this.prompting.has(window));

    hosts.set(session, this);
    if (!framesRegistered) {
      framesRegistered = true;
      ipcMain.handle("breadboard:extension-content", (event, key, operation, args) => reply(() => {
        const owner = hosts.get(event.sender.session);
        if (!owner) throw new Error("No browser extension session.");
        return owner.scripts.content(event, key, operation, args);
      }));
      ipcMain.handle(CHANNEL, (event, method, args) => reply(() => {
        const owner = hosts.get(event.sender.session);
        const frame = event.senderFrame;
        if (!owner || !frame || frame.isDestroyed() || frame.detached || frame !== event.sender.mainFrame) throw new Error("Invalid extension frame.");
        const id = extensionOriginId(frame.url);
        if (!id || frame.origin !== "chrome-extension://" + id) throw new Error("Invalid extension origin.");
        if (method === "listen") owner.trackFrame(id, event.sender, frame);
        const windowId = owner.surfaces.windowFor(event.sender) ?? owner.tabs.all().find(tab => tab.page === event.sender)?.window.id;
        return owner.invoke(id, method, args, frame, windowId);
      }));
    }
    const filePath = path.join(__dirname, "../preload/extension-preload.js");
    session.registerPreloadScript({ type: "frame", filePath });
    session.registerPreloadScript({ type: "service-worker", filePath });
    session.serviceWorkers.on("running-status-changed", ({ versionId, runningStatus }) => {
      if (runningStatus !== "starting") {
        const state = [...this.states.values()].find(item => item.workerId === versionId);
        if (state) {
          state.workerReady = runningStatus === "running";
          if (state.workerReady) this.deliverLifecycle(state);
          if (runningStatus === "stopped") {
            state.worker = undefined;
            state.workerId = undefined;
            state.workerContextId = undefined;
          }
        }
        return;
      }
      const worker = session.serviceWorkers.getWorkerFromVersionID(versionId);
      if (!worker) return;
      const id = extensionOriginId(worker.scope);
      if (!id || extensionOriginId(worker.scriptURL) !== id) return;
      const state = this.states.get(id);
      if (!state) return;
      state.worker = worker;
      state.workerId = versionId;
      state.workerContextId = randomUUID();
      state.workerReady = false;
      // The same version retains its IPC object across suspension and wake.
      worker.ipc.removeHandler(CHANNEL);
      worker.ipc.handle(CHANNEL, (event, method, args) => reply(() => {
        if (worker.isDestroyed() || event.serviceWorker !== worker || state.worker !== worker || this.states.get(id) !== state) {
          throw new Error("Inactive extension worker.");
        }
        return this.invoke(id, method, args);
      }));
    });
    session.extensions.on("extension-loaded", (_event, extension) => this.loaded(extension));
    session.extensions.on("extension-unloaded", (_event, { id }) => {
      const state = this.states.get(id);
      if (state?.save) { clearImmediate(state.save); this.save(state); }
      this.states.delete(id);
      state?.debugger.dispose();
      state?.identity.dispose();
      state?.notifications.dispose();
      this.surfaces.unload(id);
      this.scripts.forget(id);
      this.tabs.forget(id);
    });
    for (const extension of session.extensions.getAllExtensions()) this.loaded(extension);
  }

  private loaded(extension: Extension) {
    const { id, name, manifest } = extension;
    let saved: { version?: string; menus?: unknown; sync?: unknown; optional?: unknown; openPanelOnActionClick?: boolean } = {};
    try {
      saved = JSON.parse(fs.readFileSync(this.filename(id), "utf8")) ?? {};
    } catch { /* First install, or stale extension metadata. */ }
    const action = manifest.action ?? manifest.browser_action ?? manifest.page_action;
    const panel = manifest.side_panel?.default_path;
    const sameVersion = saved.version === extension.version;
    const state: State = {
      extension, commands: commands(extension),
      permissions: new ExtensionPermissions(extension, saved.optional, (event, details) => {
        if (event === "permissions.onRemoved") {
          if (details.permissions.includes("activeTab")) this.tabs.revokeActiveTab(id);
          if (details.permissions.includes("identity")) state.identity.dispose();
          if (details.permissions.includes("sidePanel")) this.surfaces.close(id);
          if (details.permissions.includes("notifications")) state.notifications.dispose();
        }
        this.scheduleSave(state);
        this.emit(event, [details], id);
        this.options.changed();
      }),
      debugger: new ExtensionDebugger(extension, this.tabs, this.options.allowed,
        (name, ...args) => this.emit(name, args, id), this.options.changed),
      identity: new ExtensionIdentity(extension, this.session, this.tabs, this.options.allowed),
      action: { title: action?.default_title || name, popup: action?.default_popup, badge: "", enabled: action?.default_state !== "disabled" },
      panel: { path: panel, enabled: Boolean(panel) }, openPanelOnActionClick: sameVersion && saved.openPanelOnActionClick === true,
      menus: new ExtensionMenus(sameVersion ? saved.menus : undefined),
      notifications: new ExtensionNotifications(extension, (name, ...args) => {
        if (name === "notifications.onClicked" || name === "notifications.onButtonClicked") state.gestureUntil = Date.now() + 5000;
        this.emit(name, args, id);
      }),
      sync: new ExtensionSyncStorage(saved.sync),
      frames: new Map(), workerEvents: new Set(), actions: new Map(), panels: new Map(), gestureUntil: 0,
      lifecycle: sameVersion ? { event: "runtime.onStartup", args: [] } : {
        event: "runtime.onInstalled", args: [{ reason: saved.version ? "update" : "install", previousVersion: saved.version }],
      },
    };
    this.states.set(id, state);
    this.tabs.changed();
    this.scheduleSave(state);
  }

  private filename(id: string) { return path.join(this.options.directory, id + ".json"); }

  private save(state: State) {
    state.save = undefined;
    try {
      fs.mkdirSync(this.options.directory, { recursive: true });
      atomicWriteFile(this.filename(state.extension.id), JSON.stringify({
        version: state.extension.version, menus: state.menus.snapshot(), openPanelOnActionClick: state.openPanelOnActionClick,
        sync: state.sync.snapshot(), optional: additionalPermissions(state.extension),
      }));
    } catch (error) { this.options.log("Could not save extension settings: " + String(error)); }
  }

  private scheduleSave(state: State) {
    state.save ??= setImmediate(() => this.save(state));
  }

  removed(id: string) {
    try { fs.rmSync(this.filename(id), { force: true }); } catch { /* Already removed. */ }
  }

  setQuitting(quitting: boolean) {
    this.quitting = quitting;
    if (!quitting) return this.changed();
    // Restorable tabs remain open across a normal quit. Treating the frozen
    // session as an empty window would wake workers to delete their tab state
    // after Chromium has already started closing the storage backend.
    for (const state of this.states.values()) {
      state.gestureUntil = 0;
      state.pendingGesture = undefined;
      if (state.save) { clearImmediate(state.save); this.save(state); }
    }
  }

  changed() {
    if (!this.states.size) return;
    this.tabs.changed();
    for (const state of this.states.values()) state.debugger.reconcile();
  }

  bookmarksChanged(previous: BrowserBookmark[], current: BrowserBookmark[]) {
    if (![...this.states.values()].some(state => hasPermission(state.extension, "bookmarks"))) return;
    bookmarkEvents(previous, current, (name, ...args) => this.emit(name, args));
  }

  historyChanged(change: BrowserHistoryChange) {
    if (change.type !== "visit") {
      this.emit("history.onVisitRemoved", [{ allHistory: change.type === "clear", urls: change.type === "clear" ? [] : [change.url] }]);
    } else if ([...this.states.values()].some(state => this.subscribed(state, "history.onVisited"))) {
      const entry = this.options.history().find(item => item.url === change.url);
      if (entry) this.emit("history.onVisited", [historyItem(entry)]);
    }
  }

  private trackFrame(id: string, contents: WebContents, frame: WebFrameMain) {
    if (this.trackedFrames.has(frame)) return;
    this.trackedFrames.add(frame);
    const forget = () => {
      this.states.get(id)?.frames.delete(frame);
      this.trackedFrames.delete(frame);
      contents.removeListener("did-navigate", forget);
      contents.removeListener("destroyed", forget);
    };
    contents.once("did-navigate", forget);
    contents.once("destroyed", forget);
  }

  private subscribed(state: State, name: string) {
    const permission = browserApis[name.split(".")[0]!]?.permission;
    if (permission && !hasPermission(state.extension, permission)) return false;
    return state.workerEvents.has(name) || [...state.frames.values()].some(events => events.has(name));
  }

  private async dispatch(state: State, name: string, args: unknown[], click?: ExtensionTab) {
    const { id } = state.extension;
    checkPermission(state.extension, name, true);
    const frameToken = click?.page.mainFrame.frameToken;
    let delivered = false;
    for (const [frame, events] of state.frames) {
      if (frame.isDestroyed() || frame.detached || extensionOriginId(frame.url) !== id || frame.origin !== "chrome-extension://" + id) {
        state.frames.delete(frame);
      } else if (events.has(name)) {
        frame.send(EVENT, name, args);
        delivered = true;
      }
    }
    if (!state.workerEvents.has(name)) return delivered;
    let worker = state.worker;
    if (!state.workerReady || !worker || worker.isDestroyed()) {
      // Preserve registrations while Chromium idles a Manifest V3 worker.
      state.waking ??= this.session.serviceWorkers.startWorkerForScope(state.extension.url)
        .finally(() => { state.waking = undefined; });
      worker = await state.waking;
    }
    if (this.states.get(id) !== state || worker.isDestroyed() || extensionOriginId(worker.scope) !== id || !this.subscribed(state, name)) return delivered;
    // Only physical action clicks, keyboard commands and menu selections
    // can transfer activation. Startup and navigation events never can.
    let token: string | undefined;
    if (click && frameToken && Date.now() <= state.gestureUntil && hasPermission(state.extension, "scripting") &&
        !click.page.isDestroyed() && click.page.mainFrame.frameToken === frameToken) {
      token = "breadboard:click:" + randomUUID();
      state.pendingGesture = { token, tabId: click.page.id, frameToken, expires: state.gestureUntil, forwarded: false };
    }
    worker.send(EVENT, name, args, token);
    return true;
  }

  private emit(name: string, args: unknown[], target?: string) {
    if (this.quitting) return;
    if (name === "tabs.onRemoved") this.surfaces.tabRemoved(args[0] as number);
    for (const [id, state] of this.states) {
      if (target && id !== target) continue;
      if (name === "tabs.onRemoved") {
        state.panels.delete(args[0] as number);
        state.actions.delete(args[0] as number);
      }
      if (!this.subscribed(state, name)) continue;
      const filtered = this.tabs.eventArgs(state.extension, name, args);
      if (filtered) void this.dispatch(state, name, filtered).catch(error => this.options.log("Extension event failed: " + String(error)));
    }
  }

  private listen(state: State, name: string, enabled: boolean, frame?: WebFrameMain) {
    if (typeof name !== "string" || !/^[a-zA-Z]+\.on[A-Za-z]{1,48}$/.test(name)) throw new Error("Invalid extension event.");
    checkPermission(state.extension, name, true);
    const events = frame ? state.frames.get(frame) ?? new Set<string>() : state.workerEvents;
    if (enabled) events.add(name);
    else events.delete(name);
    if (frame && events.size) state.frames.set(frame, events);
    else if (frame) state.frames.delete(frame);
    if (enabled && (!frame || !state.extension.manifest.background?.service_worker)) this.deliverLifecycle(state);
    if (name.endsWith(".onClicked")) this.options.changed();
  }

  private deliverLifecycle(state: State) {
    const lifecycle = state.lifecycle;
    if (!lifecycle || !this.subscribed(state, lifecycle.event)) return;
    // Electron accepts worker.send() while the script is still starting but
    // drops the event. Wait for top-level registration to finish on both
    // sides regardless of which notification arrived first.
    if (state.extension.manifest.background?.service_worker && !state.workerReady) return;
    state.lifecycle = undefined;
    setImmediate(() => {
      if (this.states.get(state.extension.id) === state) this.emit(lifecycle.event, lifecycle.args, state.extension.id);
    });
  }

  private action(state: State, tabId?: number) {
    return { ...state.action, ...(tabId === undefined ? undefined : state.actions.get(tabId)) };
  }

  private clickEvent(state: State): string {
    return ["action.onClicked", "browserAction.onClicked", "pageAction.onClicked"].find(name => this.subscribed(state, name)) ?? "action.onClicked";
  }

  view(id: string, tabId?: number): BrowserExtensionView["action"] {
    const state = this.states.get(id);
    if (!state) return;
    const action = this.action(state, tabId);
    const menus = hasPermission(state.extension, "contextMenus") ? state.menus.actions().filter(item => item.id !== STOP_CONTROL) : [];
    if (state.debugger.active) menus.unshift({ id: STOP_CONTROL, title: "Stop page control" });
    const panel = tabId === undefined ? state.panel : state.panels.get(tabId) ?? state.panel;
    const manifest = state.extension.manifest;
    const runnable = action.enabled && (action.popup || (panel.enabled && panel.path && hasPermission(state.extension, "sidePanel")) ||
      manifest.options_page || manifest.options_ui?.page || this.subscribed(state, this.clickEvent(state)));
    if (!runnable && !menus.length) return;
    const shortcut = state.commands.find(command => command.name.startsWith("_execute_"))?.shortcut;
    return { title: action.title, badge: state.debugger.active ? "ON" : action.badge, menus, ...(shortcut && { shortcut }), ...(!runnable && { menusOnly: true }) };
  }

  recordInput(id: string) {
    const state = this.states.get(id);
    if (state) state.gestureUntil = Date.now() + 5000;
  }

  private gesture(state: State, tab: ExtensionTab) {
    if (!tab.active || tab.page.isDestroyed() || tab.page.session !== this.session) throw new Error("Open a regular browser tab first.");
    this.recordInput(state.extension.id);
    this.tabs.grant(state.extension, tab);
    return this.tabs.describe(state.extension, tab);
  }

  private async clickMenu(state: State, tab: ExtensionTab, id: string | number, params?: ContextMenuParams) {
    const info = state.menus.click(id, params);
    const target = this.gesture(state, tab);
    this.scheduleSave(state);
    this.options.changed();
    return this.dispatch(state, "contextMenus.onClicked", [info, target], tab);
  }

  contextMenu(page: WebContents, params: ContextMenuParams, valid: () => boolean): MenuItemConstructorOptions[] {
    if (page.session !== this.session || params.formControlType === "input-password") return [];
    const items: MenuItemConstructorOptions[] = [];
    for (const [id, state] of this.states) {
      if (!hasPermission(state.extension, "contextMenus")) continue;
      const group = state.menus.template(params, item => {
        if (!valid() || this.states.get(id) !== state) return;
        const tab = this.tabs.all().find(tab => tab.page === page);
        if (!tab?.active) return;
        void this.clickMenu(state, tab, item, params).catch(error => this.options.log("Extension menu failed: " + String(error)));
      });
      if (group.length > 1) items.push({ label: state.extension.name.replace(/&/g, "&&"), submenu: group });
      else items.push(...group);
    }
    return items;
  }

  private optionsPage(state: State, tab: ExtensionTab) {
    const manifest = state.extension.manifest;
    if (manifest.options_ui?.open_in_tab) {
      const url = extensionPageUrl(state.extension.id, manifest.options_ui.page);
      const win = this.tabs.current(tab.window.id);
      const existing = win.tabs.find(t => t.url === url);
      if (existing) existing.activate();
      else win.create(url, false);
      return;
    }
    return this.surfaces.show(state.extension, tab, manifest.options_ui?.page ?? manifest.options_page, "popup");
  }

  async openOptions(id: string, page: WebContents): Promise<boolean> {
    const state = this.states.get(id);
    if (!state || page.isDestroyed()) return false;
    const tab = this.tabs.tab(page.id);
    if (!tab.active) return false;
    await this.optionsPage(state, tab);
    return true;
  }

  async activate(id: string, page: WebContents, menuId?: string): Promise<boolean> {
    const state = this.states.get(id);
    if (!state || page.isDestroyed()) return false;
    const tab = this.tabs.tab(page.id);
    if (menuId === STOP_CONTROL) {
      state.gestureUntil = 0;
      state.debugger.stop();
      return true;
    }
    if (menuId !== undefined) {
      checkPermission(state.extension, "contextMenus.onClicked", true);
      return this.clickMenu(state, tab, menuId);
    }
    const { enabled, popup } = this.action(state, page.id);
    if (!enabled) return false;
    const target = this.gesture(state, tab);
    const panel = state.panels.get(page.id) ?? state.panel;
    if (state.openPanelOnActionClick && panel.enabled && panel.path && hasPermission(state.extension, "sidePanel")) {
      await this.surfaces.togglePanel(state.extension, tab, panel.path, state.panels.has(page.id));
    } else if (popup) await this.surfaces.show(state.extension, tab, popup, "popup");
    else if (await this.dispatch(state, this.clickEvent(state), [target], tab)) return true;
    else if (panel.enabled && panel.path && hasPermission(state.extension, "sidePanel")) {
      await this.surfaces.togglePanel(state.extension, tab, panel.path, state.panels.has(page.id));
    } else if (state.extension.manifest.options_ui?.page || state.extension.manifest.options_page) await this.optionsPage(state, tab);
    else return false;
    return true;
  }

  shortcut(page: WebContents, input: Input): boolean {
    if (input.type !== "keyDown" || input.isAutoRepeat || !(input.control || input.meta || input.alt)) return false;
    for (const [id, state] of this.states) {
      const command = state.commands.find(item => shortcutMatches(input, item.shortcut));
      if (!command) continue;
      if (command.name.startsWith("_execute_") ? !this.action(state, page.id).enabled : !this.subscribed(state, "commands.onCommand")) continue;
      const tab = this.tabs.all().find(tab => tab.page === page && tab.active);
      if (!tab) return false;
      if (command.name.startsWith("_execute_")) {
        void this.activate(id, page).catch(error => this.options.log("Extension shortcut failed: " + String(error)));
      } else {
        void this.dispatch(state, "commands.onCommand", [command.name, this.gesture(state, tab)], tab)
          .catch(error => this.options.log("Extension shortcut failed: " + String(error)));
      }
      return true;
    }
    return false;
  }

  private async confirm(state: State, window: BrowserWindow, prompt: MessageBoxOptions) {
    if (Date.now() > state.gestureUntil || window.isDestroyed() || this.prompting.has(window)) return false;
    if (!this.options.windows().some(entry => entry.window === window && entry.tabs.some(tab => tab.active))) return false;
    this.prompting.add(window);
    try {
      const { response } = await dialog.showMessageBox(window, prompt);
      return response === 0 && !window.isDestroyed() && this.states.get(state.extension.id) === state &&
        this.options.windows().some(entry => entry.window === window && entry.tabs.some(tab => tab.active));
    } finally { this.prompting.delete(window); }
  }

  private invoke(id: string, method: string, args: any[], frame?: WebFrameMain, windowId?: number): unknown {
    const state = this.states.get(id);
    if (!state || typeof method !== "string" || !Array.isArray(args)) throw new Error("Invalid extension request.");
    const { extension } = state;
    const [first, second] = args;
    if (method === "listen") return this.listen(state, first, second === true, frame);
    if (method === "gesture") {
      const click = state.pendingGesture;
      if (frame || !click || click.forwarded || first !== click.token || Date.now() > click.expires) {
        throw new Error("No pending extension gesture.");
      }
      click.forwarded = true;
      return forwardExtensionGesture(this.session, extension, first);
    }
    checkPermission(extension, method);
    const prompt = (details: MessageBoxOptions) => this.confirm(state, this.tabs.current(windowId).window, details);
    if (method.startsWith("permissions.")) return state.permissions.invoke(method, first, prompt);
    if (method.startsWith("scripting.") || method === "tabs.sendMessage") {
      // Only a synchronous call from the native click listener can carry
      // its activation into a temporary script world. Consume it once.
      const click = state.pendingGesture;
      const activate = !frame && method === "scripting.executeScript" && click?.forwarded && second === click.token &&
        first?.target?.tabId === click.tabId && Date.now() <= click.expires;
      if (activate) state.pendingGesture = undefined;
      return this.scripts.invoke(extension, method, args, activate ? click.frameToken : undefined);
    }
    if (method === "runtime.answerScript") return this.scripts.answer(extension, args);
    if (method === "identity.launchWebAuthFlow") return state.identity.launch(first, windowId, Date.now() <= state.gestureUntil);
    if (method.startsWith("cookies.")) return this.cookies.invoke(extension, method, first);
    if (method.startsWith("debugger.")) return state.debugger.invoke(method, args, (window, details) => this.confirm(state, window, details));
    if (method === "tabs.getCurrent") {
      const current = frame && webContents.fromFrame(frame);
      const tab = current && this.tabs.all().find(tab => tab.page === current);
      return tab ? this.tabs.describe(extension, tab) : undefined;
    }
    if (method.startsWith("contextMenus.")) {
      state.menus.change(method.slice(13), args);
      this.scheduleSave(state);
      this.options.changed();
      return;
    }
    if (method.startsWith("downloads.")) return this.downloads.invoke(extension, method.slice(10), args, {
      directory: this.options.downloadDirectory,
      openPdf: file => this.options.openPdf(this.active(windowId).page, file),
      confirm: prompt,
    }, frame);
    if (method.startsWith("notifications.")) return state.notifications.invoke(method, first, second);
    if (method.startsWith("storage.sync.")) return state.sync.invoke(method.slice("storage.sync.".length), first, changes => {
      this.scheduleSave(state);
      this.emit("storage.onChanged", [changes, "sync"], id);
      this.emit("storage.onSyncChanged", [changes], id);
    });
    if (method === "commands.getAll") return state.commands;
    if (method === "history.search") return searchHistory(this.options.history(), first);
    if (method === "history.getVisits") return historyVisits(this.options.history(), first?.url);
    if (method === "topSites.get") return this.options.history()
      .sort((a, b) => (b.activeDays ?? 0) - (a.activeDays ?? 0) || b.visitedAt - a.visitedAt)
      .slice(0, 10).map(({ url, title }) => ({ url, title }));
    if (method.startsWith("bookmarks.")) return this.bookmarks(state, this.tabs.current(windowId).window, method, args);
    if (method === "runtime.getBrowserContexts") {
      const workerId = state.worker && !state.worker.isDestroyed() ? state.workerContextId : undefined;
      return extensionContexts(extension, this.session, workerId,
        () => [...this.surfaces.contexts(id), ...this.tabs.contexts(id, this.session)], () => webContents.getAllWebContents(), first);
    }
    const gesture = Date.now() <= state.gestureUntil;
    if (method === "runtime.openOptionsPage") {
      if (gesture) return this.optionsPage(state, this.active(windowId));
      const { options_ui, options_page } = extension.manifest;
      this.tabs.current(windowId).create(extensionPageUrl(id, options_ui?.page ?? options_page), true);
      return;
    }
    if (method.startsWith("sidePanel.")) return this.sidePanel(state, method, first ?? {}, windowId);
    if (method.startsWith("action.")) return this.actionApi(state, method, first, windowId);
    return this.tabs.invoke(extension, method, args, windowId, gesture);
  }

  private async bookmarks(state: State, window: BrowserWindow, method: string, args: any[]) {
    const store = this.options.bookmarks(window);
    if (!["bookmarks.create", "bookmarks.update", "bookmarks.move", "bookmarks.remove", "bookmarks.removeTree"].includes(method)) {
      return queryBookmarks(store?.items ?? [], method, args[0]);
    }
    if (!store) throw new Error("No bookmark profile is available.");
    const { items, result, item, action } = bookmarkEdit(store.items, method, args);
    const approved = await this.confirm(state, window, {
      type: "question", title: "Bookmarks", message: "Let " + extensionLabel(state.extension) + " " + action + "?",
      detail: item.title.replace(/[\x00-\x1f\u007f\u202a-\u202e\u2066-\u2069]/g, " ") + "\n" + item.url + "\n\nExtension ID " + state.extension.id,
      buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (!approved || !hasPermission(state.extension, "bookmarks")) throw new Error("Bookmark change denied.");
    store.save(items);
    return result;
  }

  private active(windowId?: number) {
    const tab = this.tabs.current(windowId).tabs.find(tab => tab.active);
    if (!tab) throw new Error("No active browser tab.");
    return tab;
  }

  private sidePanel(state: State, method: string, details: any, windowId?: number) {
    const tabId = details.tabId;
    const options = (tabId !== undefined && state.panels.get(tabId)) || state.panel;
    switch (method) {
      case "sidePanel.getLayout": return { side: "right" };
      case "sidePanel.setPanelBehavior":
        state.openPanelOnActionClick = details.openPanelOnActionClick === true;
        this.scheduleSave(state);
        return;
      case "sidePanel.getPanelBehavior": return { openPanelOnActionClick: state.openPanelOnActionClick };
      case "sidePanel.getOptions": return { ...options, tabId };
      case "sidePanel.setOptions": {
        const panel = { ...options };
        if (typeof details.enabled === "boolean") panel.enabled = details.enabled;
        if (details.path !== undefined) {
          extensionPageUrl(state.extension.id, details.path);
          panel.path = details.path;
        }
        if (tabId === undefined) state.panel = panel;
        else { this.tabs.tab(tabId); state.panels.set(tabId, panel); }
        if (!panel.enabled) this.surfaces.close(state.extension.id, undefined, tabId);
        return;
      }
      case "sidePanel.open": {
        if (Date.now() > state.gestureUntil) throw new Error("Opening an extension panel requires a user gesture.");
        const tab = tabId === undefined ? this.active(details.windowId ?? windowId) : this.tabs.tab(tabId);
        if (!tab.active || !options.enabled || !options.path) throw new Error("No side panel for the active tab.");
        return this.surfaces.show(state.extension, tab, options.path, "panel", tabId !== undefined);
      }
      case "sidePanel.close": return this.surfaces.close(state.extension.id, details.windowId ?? windowId, tabId);
      default: throw new Error("Unknown side panel operation.");
    }
  }

  private actionApi(state: State, method: string, first: any, windowId?: number) {
    const tabId = typeof first === "number" ? first : first?.tabId;
    if (tabId !== undefined) this.tabs.tab(tabId);
    const action = this.action(state, tabId);
    let change: Partial<Action>;
    switch (method) {
      case "action.getUserSettings": return { isOnToolbar: false };
      case "action.getTitle": return action.title;
      case "action.getBadgeText": return action.badge;
      case "action.getPopup": return action.popup ?? "";
      case "action.isEnabled": return action.enabled;
      case "action.openPopup":
        if (!action.popup || Date.now() > state.gestureUntil) throw new Error("No popup or user gesture.");
        return this.surfaces.show(state.extension, this.active(first?.windowId ?? windowId), action.popup, "popup");
      case "action.setTitle": change = { title: String(first.title ?? "").slice(0, 500) }; break;
      case "action.setBadgeText": change = { badge: String(first.text ?? "").slice(0, 8) }; break;
      case "action.setPopup":
        if (first.popup !== "") extensionPageUrl(state.extension.id, first.popup);
        change = { popup: first.popup }; break;
      case "action.enable": case "action.disable": change = { enabled: method === "action.enable" }; break;
      default: throw new Error("Unknown extension action.");
    }
    if (tabId === undefined) Object.assign(state.action, change);
    else state.actions.set(tabId, { ...state.actions.get(tabId), ...change });
    this.options.changed();
  }
}
