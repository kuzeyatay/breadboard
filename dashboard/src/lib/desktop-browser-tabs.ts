/**
 * Browser navigation: the tabs a desktop window carries along its caption
 * strip, and the one switch that turns them off.
 *
 * The Electron shell owns the tabs. Each is a whole page of its own — its own
 * history, scroll position and running work — shown one at a time inside the
 * window. The page's part is small: draw the strip from the state the shell
 * sends, and ask for changes by command. Every page in a window receives the
 * same strip state plus its own identity, so a tab brought to the front
 * already has its strip drawn without replacing its page-local browser chrome.
 *
 * None of this exists in a browser. There the browser's own tabs do the job,
 * `desktopTabsBridge` comes back undefined, and callers fall back to ordinary
 * `target="_blank"` links.
 */

import { beginInteraction } from "./performance/client.ts";
import { listenToTabState } from "./desktop-tab-events.ts";
import type { InteractionHandle } from "./performance/interaction-trace.ts";

export interface DesktopTabView {
  /** Temporary app or browser tab opened by an AI task. */
  aiOpened?: boolean;
  highlighted?: boolean;
  find?: { matches: number; activeMatchOrdinal: number };
  groupId?: string;
  id: number;
  generation?: number;
  /** Optional when connected to an older desktop shell. */
  anchored?: boolean;
  title: string;
  url: string;
  loading: boolean;
  pageLoading?: boolean;
  terminalForward?: boolean;
  downloadsOpen?: boolean;
  /** A Learn worker is running in this garden workspace. */
  learnActive?: boolean;
  browser?: {
    /** Temporary tab opened by an AI task. */
    aiOpened?: boolean;
    private?: boolean;
    address: string;
    /** The native document can cover home. Optional for older desktop shells. */
    pageReady?: boolean;
    /** A website PDF drawn in Breadboard's viewer in place of the web view (a dashboard path). */
    pdfViewer?: string;
    uiVisited?: boolean;
    uiKey?: string;
    terminalOrigin?: boolean;
    backToTerminal?: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    terminalOpen: boolean;
    organizationOpen?: boolean;
    organizationWidth?: number;
    annotationTarget?: import("./browser-annotations").BrowserAnnotationTarget;
    /** Enough people flagged this website as AI-generated: outline the address yellow or red. */
    aiFlagLevel?: "yellow" | "red";
    downloadsOpen?: boolean;
    extensionsOpen?: boolean;
    hls?: { streams: import("../../../desktop/src/shared/ipc-contract").BrowserHlsStream[]; available: boolean };
    adBlock?: { enabled: boolean; available: boolean; site: string | null; siteEnabled: boolean; blocked: number };
    vpn?: { enabled: boolean; status: "off" | "connecting" | "on" | "error" };
    terminalWidth: number;
    zoomPercent?: number;
    translation?: { status: "original" | "translating" | "translated" | "error"; language: string; translated: number; error?: string };
    find?: { matches: number; activeMatchOrdinal: number };
    favicon?: string;
    selection?: {
      text: string;
      title: string;
      url: string;
      requestId?: string;
      reference?: import("./chat-text-selection").ChatTextSelectionReference;
      conversationId?: string;
    };
  };
}

export interface DesktopTabsState {
  groups?: DesktopTabGroup[];
  savedGroups?: Array<DesktopTabGroup & { tabCount: number }>;
  windowFocused?: boolean;
  windowMinimized?: boolean;
  /** Focused and someone is actually there (recent input, or pointer on this window's screen). */
  windowAttended?: boolean;
  /** Windows can show this account's notifications while the PC is in use. */
  desktopNotificationsActive?: boolean;
  /** The Profile switch. Off, the strip is empty and every shortcut is inert. */
  enabled: boolean;
  activeId: number | null;
  presentedId?: number | null;
  /** Native content currently in front, including an outgoing page during preparation. */
  visibleId?: number | null;
  retainedBrowserTab?: DesktopTabView;
  /** All physically presented panes, including an unfocused split partner. */
  visibleIds?: number[];
  /** Visibility of a native answer surface that does not own a tab. */
  notificationPageVisible?: boolean;
  /** Uncovered native pixels in this renderer's CSS viewport, independent of focus. */
  notificationVisibleRects?: Array<{ x: number; y: number; width: number; height: number }>;
  /** Available notification layout space in CSS pixels, independent of card bounds. */
  notificationViewport?: { width: number; height: number };
  presentationRevision?: number;
  presentationStatus?: "pending" | "presented" | "failed";
  persistentShell?: boolean;
  /** Zoom factor of Breadboard's own pages (shared per origin). */
  chromeZoom?: number;
  contentHeight?: number;
  theme?: "light" | "dark";
  browserOwnerKey?: string;
  /** The shell retains the visible page until the destination paints. */
  navigationPending?: boolean;
  /** The receiving page's own tab. Optional for older desktop shells. */
  selfId?: number | null;
  /** Initialize the next Terminal's widgets without selecting or focusing it. */
  preparingNewTab?: boolean;
  restoreTicket?: number;
  tabs: DesktopTabView[];
  extensions: DesktopBrowserExtension[];
  browserPreferences?: { organizationSidebarEnabled?: boolean; railHidden?: boolean; aiFlagConfirm?: boolean; notificationsEnabled: boolean; sites: Record<string, "granted" | "denied">; mediaSites?: Record<string, Partial<Record<"microphone" | "camera" | "location", "granted" | "denied">>>; translationLanguage: string; appLinks?: Record<string, string[]> };
  /** Saved website sign-ins: origin and username only, never the password. */
  savedPasswords?: Array<{ origin: string; username: string }>;
}

export interface DesktopBrowserExtension {
  id: string;
  name: string;
  version: string;
  iconUrl?: string;
  hasOptions?: boolean;
  action?: {
    title: string;
    badge: string;
    shortcut?: string;
    menusOnly?: boolean;
    menus: Array<{id: string; title: string; checked?: boolean}>;
  };
}

export const TAB_GROUP_COLORS = {
  blue: "#85c5ff", purple: "#dca8ff", cyan: "#59dbe5", orange: "#ffb870",
  yellow: "#f6d45f", pink: "#ffadd6", green: "#87dc93", gray: "#b7c2cd", red: "#ff9baa", black: "#000000",
} as const;

export const AI_TAB_GROUP_ID = "breadboard-ai";

export interface DesktopTabGroup {
  id: string;
  parentId?: string;
  name: string;
  color: keyof typeof TAB_GROUP_COLORS;
  collapsed: boolean;
  /** Show the two group members side by side. */
  split?: boolean;
}

export type DesktopTabsCommand = DesktopTabsAction & { targetTabId?: number; generation?: number; presentationRevision?: number };

type DesktopTabsAction =
  | { type: "browser-adblock-enabled"; enabled: boolean }
  | { type: "browser-vpn-enabled"; enabled: boolean }
  | { type: "browser-adblock-site-enabled"; enabled: boolean; site: string }
  | { type: "browser-shell-context"; ownerKey: string }
  | { type: "page-loading"; id: number; documentGeneration: number; pending: boolean }
  | { type: "restore-ready"; id: number; documentGeneration: number; ticket: number }
  | { type: "auth-sync" }
  | { type: "navigation-check"; url: string }
  | { type: "notification-targets"; urls: string[] }
  | { type: "notification-open"; urls: string[] }
  | { type: "notification-chat-delivery"; cards: import('./desktop-notification-overlay').DesktopChatNotification[] }
  | { type: "learn-activity"; gardenId: string; active: boolean }
  | { type: "voice-overlay"; open: boolean }
  | { type: "voice-open"; conversationKey?: string }
  | { type: "browser-notifications-enabled"; enabled: boolean }
  | { type: "browser-organization-enabled"; enabled: boolean }
  | { type: "browser-rail-hidden"; hidden: boolean }
  | { type: "browser-toggle-rail" }
  | { type: "browser-notification-permission"; origin: string; permission: "default" | "granted" | "denied" }
  | { type: "browser-media-permission"; origin: string; media: ("microphone" | "camera" | "location")[]; permission: "default" | "granted" | "denied" }
  | { type: "browser-app-link"; origin: string; scheme: string; allowed: boolean }
  | { type: "browser-password-delete"; origin: string; username: string }
  | { type: "browser-translation-language"; language: string }
  | { type: "browser-translate"; language: string }
  | { type: "browser-translation-menu" }
  | { type: "browser-translation-restore" }
  | { type: "browser-notification-action"; id: string; action: "click" | "close" }
  | { type: "browser-notification-permission-response"; id: string; permission: NotificationPermission }
  | { type: "open"; url: string; background?: boolean }
  | { type: "new" }
  | { type: "activate"; id: number }
  | { type: "close"; id?: number }
  | { type: "anchor"; id: number }
  | { type: "tab-menu"; id: number; x: number; y: number }
  | { type: "move"; id: number; index: number; groupId?: string | null }
  | { type: "group-move"; groupId: string; index: number; parentId?: string | null }
  | { type: "group-tabs"; id: number; targetId: number }
  | { type: "split-tabs"; id: number; targetId: number; side: "left" | "right" }
  | { type: "tab-drag"; active: boolean; preview?: boolean }
  | { type: "group-update"; groupId: string; name?: string; color?: DesktopTabGroup["color"]; collapsed?: boolean; split?: boolean }
  | { type: "group-action"; groupId: string; action: "new-tab" | "new-subgroup" | "ungroup" | "delete" | "copy-links" | "save-close" | "restore" | "delete-saved" | "new-window" | "neutralize" | "show-ai-info" }
  | { type: "group-menu"; groupId?: string; x: number; y: number }
  | { type: "group-menu-resize"; height: number }
  | { type: "group-menu-close" }
  | { type: "reopen" }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "browser"; url?: string; replaceCurrent?: boolean }
  | { type: "browser-agent"; runId: string; url?: string }
  | { type: "browser-agent-close"; runId: string }
  | { type: "browser-navigate"; input: string }
  | { type: "open-local-document"; input: string }
  | { type: "local-document-ready" }
  | { type: "browser-google-attachment"; query?: string }
  | { type: "browser-stop" }
  | { type: "browser-menu"; x: number; y: number; profileLabel: string }
  | { type: "browser-open-settings" }
  | { type: "browser-find"; text: string; forward?: boolean; findNext?: boolean }
  | { type: "browser-find-close" }
  | { type: "browser-downloads-popover"; x: number; y: number }
  | { type: "browser-downloads-resize"; height: number }
  | { type: "browser-downloads-close" }
  | { type: "browser-downloads-show-all" }
  | { type: "browser-extensions-popover"; x: number; y: number }
  | { type: "browser-extensions-resize"; height: number }
  | { type: "browser-selection-resize"; height: number }
  | { type: "browser-selection-close" }
  | { type: "browser-selection-action"; action: "highlight" | "note" | "remove" | "chat" | "inline"; value?: string | null }
  | { type: "browser-selection-conversation"; id: string; url: string; conversationId: string; requestId?: string }
  | { type: "browser-selection-delete"; id: string; url: string }
  | { type: "browser-answer-ready" }
  | { type: "browser-answer-state"; state: import("./browser-inline-answer").BrowserInlineAnswerState }
  | { type: "browser-answer-action"; action: import("./browser-inline-answer").BrowserInlineAnswerAction }
  | { type: "browser-answer-resize"; width: number; height: number; frame: { x: number; y: number; width: number; height: number } }
  | { type: "browser-extensions-close" }
  | { type: "browser-extensions-picture-in-picture" }
  | { type: "browser-hls-download"; id: string }
  | { type: "browser-terminal"; open: boolean; width?: number }
  | { type: "browser-organization"; open: boolean; width?: number }
  /** The trusted page reports how many people flagged its website as AI-generated; the address outline follows. */
  | { type: "browser-ai-flags"; site: string | null; level: "yellow" | "red" | null }
  /** Ask before flagging a website as AI-generated. Resolves true when the person confirms. */
  | { type: "browser-ai-flag-confirm"; site: string }
  | { type: "browser-organization-selection" }
  | { type: "browser-organization-target"; target: import("./browser-annotations").BrowserAnnotationTarget }
  | { type: "browser-organization-markers"; items: Array<{ id: string; target: import("./browser-annotations").BrowserAnnotationTarget; count?: number; preview?: string }> }
  | { type: "browser-address-suggestions"; open: boolean; bottom?: number }
  | { type: "browser-toolbar-error"; open: boolean; bottom?: number }
  | { type: "browser-extension-load" }
  | { type: "browser-extension-action"; id: string; menuId?: string }
  | { type: "browser-extension-options"; id: string }
  | { type: "browser-extension-reload"; id: string }
  | { type: "browser-extension-remove"; id: string };

export interface DesktopTabsBridge {
  getTabsState: () => Promise<DesktopTabsState>;
  onTabsState: (listener: (state: DesktopTabsState) => void) => () => void;
  tabs: (command: DesktopTabsCommand) => Promise<boolean>;
  /** Full card state, or `{ home }`: where the root card's home sits on the webpage (CSS px). */
  onBrowserInlineAnswerState?: (listener: (state: import("./browser-inline-answer").BrowserInlineAnswerViewState | { home: { x: number; y: number } }) => void) => () => void;
  onBrowserInlineAnswerAction?: (listener: (action: import("./browser-inline-answer").BrowserInlineAnswerAction) => void) => () => void;
}

interface DesktopNavigationBridge {
  getBrowserSignIns?: () => Promise<DesktopBrowserSignInsState>;
  openBrowserSignIn?: (url?: string) => Promise<boolean>;
  resetBrowserSignIns?: () => Promise<boolean>;
  getBrowserNavigation?: () => Promise<boolean>;
  setBrowserNavigation?: (enabled: boolean) => Promise<boolean>;
  getBrowserBookmarks?: (ownerKey: string) => Promise<DesktopBrowserBookmark[] | null>;
  setBrowserBookmarks?: (
    ownerKey: string,
    bookmarks: DesktopBrowserBookmark[],
  ) => Promise<boolean>;
  getBrowserShortcuts?: (ownerKey: string) => Promise<DesktopBrowserBookmark[] | null>;
  setBrowserShortcuts?: (ownerKey: string, shortcuts: DesktopBrowserBookmark[]) => Promise<boolean>;
  getBrowserRecentSearches?: (ownerKey: string) => Promise<string[] | null>;
  getBrowserHistory?: (scope?: "suggestions") => Promise<DesktopBrowserHistorySnapshot>;
  browserHistoryCommand?: (command: DesktopBrowserHistoryCommand) => Promise<boolean>;
  onBrowserHistoryChanged?: (listener: () => void) => () => void;
  setBrowserRecentSearches?: (ownerKey: string, searches: string[]) => Promise<boolean>;
  chatgptWebTab?: (request: { foreground: boolean; reset?: boolean; lane?: string; microphone?: boolean; close?: boolean }) => Promise<DesktopChatgptWebTabResult>;
}

/**
 * The shell answering a request for its ChatGPT tab: where CDP can find it, or
 * why not. `lane` is echoed by a shell that keeps a page per lane; an older
 * shell leaves it out and ChatMock shares its one page as before.
 */
export type DesktopChatgptWebTabResult =
  | { ok: true; cdpPort: number; targetId: string; lane?: string }
  | { ok: false; error: string };

/**
 * Ask the shell for the built-in browser tab it lends to ChatMock's
 * "OpenAI (web)" provider. Null where there is no shell, or an older one.
 * `reset` asks for a replacement page, which is how ChatMock recovers from
 * one that has stopped answering DevTools. `close` asks for the lane's idle
 * page to be closed instead; a shell that predates it just hands the page back.
 */
export function requestChatgptWebTabInDesktop(
  foreground: boolean,
  reset = false,
  lane?: string,
  microphone?: boolean,
  close = false,
): Promise<DesktopChatgptWebTabResult> | null {
  const desktop = bridge();
  if (typeof desktop?.chatgptWebTab !== "function") return null;
  return desktop.chatgptWebTab({
    foreground, reset, ...(lane ? { lane } : {}), ...(microphone === undefined ? {} : { microphone }),
    ...(close ? { close: true } : {}),
  }).catch((error: unknown) => ({
    ok: false as const,
    error: error instanceof Error ? error.message : String(error),
  }));
}

/** Whether this page can relay ChatGPT tab requests at all. */
export function chatgptWebTabRelayAvailable(): boolean {
  return typeof bridge()?.chatgptWebTab === "function";
}

export interface DesktopBrowserSignInsState {
  sites: string[];
  openPages: number;
}

/** The persistent session used by Breadboard's browser and desktop browser agents. */
export function browserSignInsControl() {
  const desktop = bridge();
  if (!desktop?.getBrowserSignIns || !desktop.openBrowserSignIn || !desktop.resetBrowserSignIns) return null;
  return {
    read: () => desktop.getBrowserSignIns!(),
    open: (url?: string) => desktop.openBrowserSignIn!(url),
    reset: () => desktop.resetBrowserSignIns!(),
  };
}

export interface DesktopBrowserBookmark {
  url: string;
  title: string;
  iconUrl: string;
}

export interface DesktopBrowserHistoryEntry {
  url: string;
  title: string;
  visitedAt: number;
}

export interface DesktopBrowserHistorySnapshot {
  items: DesktopBrowserHistoryEntry[];
  error: string | null;
}

export type DesktopBrowserHistoryCommand = { type: "clear" | "import-personal" } | { type: "remove"; url: string };

export function browserHistoryControl() {
  const desktop = bridge();
  if (!desktop?.getBrowserHistory || !desktop.browserHistoryCommand || !desktop.onBrowserHistoryChanged) return null;
  return {
    read: (scope?: "suggestions") => scope ? desktop.getBrowserHistory!(scope) : desktop.getBrowserHistory!(),
    command: (command: DesktopBrowserHistoryCommand) => desktop.browserHistoryCommand!(command),
    subscribe: (listener: () => void) => desktop.onBrowserHistoryChanged!(listener),
  };
}

function bridge(): (Partial<DesktopTabsBridge> & DesktopNavigationBridge) | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as Window & {
      breadboardDesktop?: Partial<DesktopTabsBridge> & DesktopNavigationBridge;
    }
  ).breadboardDesktop;
}

/** The shell's tabs, or undefined anywhere there is no shell. */
export function desktopTabsBridge(): DesktopTabsBridge | undefined {
  const desktop = bridge();
  if (
    !desktop ||
    typeof desktop.getTabsState !== "function" ||
    typeof desktop.onTabsState !== "function" ||
    typeof desktop.tabs !== "function"
  ) {
    return undefined;
  }
  return desktop as DesktopTabsBridge;
}

/**
 * Ask the shell to open `href` in a tab of this window. Resolves false when
 * there is no shell, the tabs are switched off, or the address is not one of
 * Breadboard's own — the caller then falls back to a window or a link.
 */
export function openInDesktopTab(
  href: string,
  options: { background?: boolean } = {},
): Promise<boolean> {
  const desktop = desktopTabsBridge();
  if (!desktop) return Promise.resolve(false);
  let url: string;
  try {
    url = new URL(href, window.location.href).toString();
  } catch {
    return Promise.resolve(false);
  }
  return desktop
    .tabs({ type: "open", url, background: options.background === true })
    .then((ok) => ok === true, () => false);
}

export function sendDesktopTabsCommand(command: DesktopTabsCommand): Promise<boolean> {
  const desktop = desktopTabsBridge();
  if (!desktop) return Promise.resolve(false);
  // `tab-input-to-visible` is measured from the click or key press through to
  // the state update that actually puts this tab in front, not to the shell
  // acknowledging the command.
  const interaction =
    command.type === "activate" ? beginTabActivation(command.id) : null;
  return desktop.tabs(command).then(
    (ok) => {
      if (interaction && ok !== true) endTabActivation(command.type === "activate" ? command.id : -1, "failed");
      return ok === true;
    },
    () => {
      if (interaction) endTabActivation(command.type === "activate" ? command.id : -1, "failed");
      return false;
    },
  );
}

/** Activations still waiting for the state update that shows their tab. */
const pendingActivations = new Map<number, InteractionHandle>();

function beginTabActivation(id: number): InteractionHandle {
  // A second click on the same tab replaces the first: only the latest
  // activation is the one the person is waiting on.
  pendingActivations.get(id)?.end("cancelled");
  const interaction = beginInteraction("tab-input-to-visible");
  interaction.mark("command-sent");
  pendingActivations.set(id, interaction);
  return interaction;
}

function endTabActivation(id: number, outcome: "usable" | "failed"): void {
  const interaction = pendingActivations.get(id);
  if (!interaction) return;
  pendingActivations.delete(id);
  interaction.end(outcome);
}

/**
 * Ask the shell for its embedded Chromium browser. The page below Breadboard's
 * trusted toolbar is sandboxed and has no access to this preload bridge.
 */
export function openBrowserInDesktop(
  options: { url?: string; replaceCurrent?: boolean } = {},
): Promise<boolean> {
  return sendDesktopTabsCommand({
    type: "browser",
    ...(options.url !== undefined ? { url: options.url } : {}),
    ...(options.replaceCurrent ? { replaceCurrent: true } : {}),
  });
}

/** Home can be an app page or the trusted surface of an existing browser tab. */
export async function navigateBrowserFromHome(url: string, state: DesktopTabsState | null): Promise<boolean> {
  const page = state?.tabs.find(tab => tab.id === state.selfId);
  if (state && !page) return false;
  const target = page ? { targetTabId: page.id, generation: page.generation, presentationRevision: state?.presentationRevision } : {};
  const command: DesktopTabsCommand = page?.browser
    ? { type: "browser-navigate", input: url, ...target }
    : { type: "browser", url, replaceCurrent: true, ...target };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sendDesktopTabsCommand(command),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 10_000); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Open the run's page in the background; a sign-in URL explicitly reveals it. */
export function openBrowserAgentRunInDesktop(
  runId: string,
  url?: string,
): Promise<boolean> {
  return sendDesktopTabsCommand({ type: "browser-agent", runId, ...(url ? { url } : {}) });
}

// ------------------------------------------------------------------- store

type Listener = () => void;

type TabsSnapshotWindow = Window & {
  __breadboardTabsSnapshot?: { bridge: DesktopTabsBridge; state: DesktopTabsState };
};

function cachedTabsSnapshot(): DesktopTabsState | null {
  if (typeof window === "undefined") return null;
  const cached = (window as TabsSnapshotWindow).__breadboardTabsSnapshot;
  return cached?.bridge === desktopTabsBridge() ? cached?.state ?? null : null;
}

// Fast Refresh can replace this module while the window and preload stay alive.
// Keep the last shell snapshot in this document so that replacement never
// empties the caption strip while its asynchronous state read is pending.
// Binding it to the bridge prevents reuse by another window or shell session.
let snapshot: DesktopTabsState | null = cachedTabsSnapshot();
let detach: (() => void) | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempts = 0;
let connectionGeneration = 0;
let pushedStateRevision = 0;
let stateReadRevision = 0;
const listeners = new Set<Listener>();
const pendingReads = new Set<() => void>();

function publish(next: DesktopTabsState): void {
  snapshot = next;
  // Finish renderer telemetry at the native presentation commit, not selection.
  // Physical input-to-pixel latency is measured separately by the desktop probe.
  if (pendingActivations.size > 0) {
    for (const id of [...pendingActivations.keys()]) {
      if (id === next.presentedId && next.presentationStatus === "presented") endTabActivation(id, "usable");
      else if (!next.tabs.some((tab) => tab.id === id)) endTabActivation(id, "failed");
    }
  }
  const desktop = desktopTabsBridge();
  if (desktop) (window as TabsSnapshotWindow).__breadboardTabsSnapshot = { bridge: desktop, state: next };
  retryAttempts = 0;
  clearBridgeRetry();
  for (const listener of listeners) listener();
}

function clearBridgeRetry(): void {
  if (!retryTimer) return;
  clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleBridgeRetry(): void {
  if (retryTimer || listeners.size === 0) return;
  // Stop probing ordinary browsers, but let an existing desktop shell recover
  // from an outage longer than the initial burst of retries.
  if (retryAttempts >= 28 && !bridge()) return;
  const delay = retryAttempts >= 28 ? 5_000 : 180;
  retryAttempts = Math.min(retryAttempts + 1, 28);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    // An existing push subscription does not mean the failed read recovered.
    if (detach) void refreshDesktopTabsState();
    else connectDesktopTabsBridge();
  }, delay);
}

function readTabsState(desktop: DesktopTabsBridge): Promise<DesktopTabsState> {
  return new Promise((resolve, reject) => {
    const cancel = () => finish(new Error("Tab state read interrupted"));
    const timer = setTimeout(() => finish(new Error("Tab state read timed out")), 2_000);
    const finish = (error: unknown, state?: DesktopTabsState) => {
      clearTimeout(timer);
      pendingReads.delete(cancel);
      if (state === undefined) reject(error);
      else resolve(state);
    };
    pendingReads.add(cancel);
    try {
      desktop.getTabsState().then(state => finish(null, state), error => finish(error));
    } catch (error) {
      finish(error);
    }
  });
}

function connectDesktopTabsBridge(): void {
  if (listeners.size === 0 || detach) return;
  const desktop = desktopTabsBridge();
  if (!desktop) {
    scheduleBridgeRetry();
    return;
  }

  clearBridgeRetry();
  const generation = ++connectionGeneration;
  try {
    detach = listenToTabState(desktop, (state) => {
      if (generation !== connectionGeneration) return;
      pushedStateRevision += 1;
      publish(state);
    });
  } catch {
    detach = null;
    scheduleBridgeRetry();
    return;
  }

  void refreshDesktopTabsState();
}

/**
 * One subscription to the shell shared by every strip and menu on the page.
 * `useSyncExternalStore`-shaped so components read the same snapshot without
 * each asking the shell for it.
 */
export function subscribeDesktopTabs(listener: Listener): () => void {
  listeners.add(listener);
  connectDesktopTabsBridge();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearBridgeRetry();
      retryAttempts = 0;
      const unsubscribe = detach;
      detach = null;
      connectionGeneration += 1;
      for (const cancel of pendingReads) cancel();
      try {
        unsubscribe?.();
      } catch {
        // The renderer or preload may already be gone.
      }
    }
  };
}

export function getDesktopTabsSnapshot(): DesktopTabsState | null {
  return snapshot;
}

/** A site can be in front while its original Terminal remains mounted. */
export function isTerminalBrowsing(state = getDesktopTabsSnapshot()): boolean {
  return state?.tabs.find(tab => tab.id === state.selfId)?.browser?.terminalOrigin === true;
}

/** Electron can keep an unpresented, prewarmed document visible to Chromium. */
export function isAmbientTabPresented(): boolean {
  if (!desktopTabsBridge()) return true;
  const state = getDesktopTabsSnapshot();
  if (!state || state.preparingNewTab || isTerminalBrowsing(state)) return false;
  if (!state.enabled) return true;
  if (state.selfId == null) return state.notificationPageVisible ?? true;
  if (state.visibleIds) return state.visibleIds.includes(state.selfId);
  return state.selfId === (state.visibleId === undefined ? state.presentedId ?? state.activeId : state.visibleId);
}

/**
 * Re-read the window state after a renderer/preload race or a recovered shell.
 * The normal store subscription remains the source of truth; this is the
 * explicit escape hatch used by a recoverable browser startup screen.
 */
export async function refreshDesktopTabsState(): Promise<boolean> {
  const desktop = desktopTabsBridge();
  if (!desktop) {
    retryAttempts = 0;
    connectDesktopTabsBridge();
    return false;
  }
  const generation = connectionGeneration;
  const revisionBeforeRead = pushedStateRevision;
  const readRevision = ++stateReadRevision;
  try {
    const state = await readTabsState(desktop);
    // Refreshes race tab selection, close, and renderer reconnection just like
    // the initial read. An obsolete reply must never resurrect their old strip.
    if (generation === connectionGeneration && readRevision === stateReadRevision &&
        pushedStateRevision === revisionBeforeRead) publish(state);
    return true;
  } catch {
    if (generation === connectionGeneration && readRevision === stateReadRevision &&
        pushedStateRevision === revisionBeforeRead) scheduleBridgeRetry();
    return false;
  }
}

// ------------------------------------------------------------------ switch

export interface BrowserNavigationControl {
  read(): Promise<boolean>;
  write(enabled: boolean): Promise<boolean>;
}

/** The Profile switch, or null anywhere there is no shell to hold the tabs. */
export function browserNavigationControl(): BrowserNavigationControl | null {
  const desktop = bridge();
  const read = desktop?.getBrowserNavigation;
  const write = desktop?.setBrowserNavigation;
  if (typeof read !== "function" || typeof write !== "function") return null;
  return {
    // An unanswerable read reports the tabs as on, which is what a shell that
    // has never been switched off actually does.
    read: () =>
      Promise.resolve(read.call(desktop)).then((enabled) => enabled !== false, () => true),
    write: (enabled) =>
      Promise.resolve(write.call(desktop, enabled)).then((ok) => ok === true, () => false),
  };
}

export interface BrowserBookmarksControl {
  /** Null means this profile has never had a desktop bookmark record. */
  read(): Promise<DesktopBrowserBookmark[] | null>;
  write(bookmarks: DesktopBrowserBookmark[]): Promise<boolean>;
}

/** Durable, profile-scoped bookmarks, or null in an ordinary web browser. */
export function browserBookmarksControl(ownerKey: string): BrowserBookmarksControl | null {
  const desktop = bridge();
  const read = desktop?.getBrowserBookmarks;
  const write = desktop?.setBrowserBookmarks;
  if (typeof read !== "function" || typeof write !== "function") return null;
  return {
    read: () => Promise.resolve().then(() => read.call(desktop, ownerKey)),
    write: (bookmarks) =>
      Promise.resolve().then(() => write.call(desktop, ownerKey, bookmarks)).then(
        (ok) => ok === true,
        () => false,
      ),
  };
}

export function browserRecentSearchesControl(ownerKey: string) {
  const desktop = bridge();
  const read = desktop?.getBrowserRecentSearches;
  const write = desktop?.setBrowserRecentSearches;
  if (typeof read !== "function" || typeof write !== "function") return null;
  return {
    read: (): Promise<string[] | null> => Promise.resolve().then(() => read.call(desktop, ownerKey)),
    write: (searches: string[]): Promise<boolean> =>
      Promise.resolve().then(() => write.call(desktop, ownerKey, searches)).then(
        (ok) => ok === true,
        () => false,
      ),
  };
}

export function browserShortcutsControl(ownerKey: string): BrowserBookmarksControl | null {
  const desktop = bridge();
  const read = desktop?.getBrowserShortcuts;
  const write = desktop?.setBrowserShortcuts;
  if (typeof read !== "function" || typeof write !== "function") return null;
  return {
    read: () => Promise.resolve().then(() => read.call(desktop, ownerKey)),
    write: (shortcuts) =>
      Promise.resolve().then(() => write.call(desktop, ownerKey, shortcuts)).then(
        (ok) => ok === true,
        () => false,
      ),
  };
}

// ------------------------------------------------------------------ labels

/** What kind of place a tab is showing, for the glyph beside its name. */
export type DesktopTabKind =
  | "plan"
  | "organization"
  | "settings"
  | "code"
  | "gestures"
  | "office"
  | "knowledge"
  | "screen-time"
  | "crumbs"
  | "design"
  | "video-studio"
  | "calendar"
  | "gardens"
  | "lessons"
  | "workspace"
  | "pdf"
  | "timer"
  | "browser"
  | "new"
  | "page";

const ROUTE_LABELS: Record<string, { label: string; kind: DesktopTabKind }> = {
  // /new-tab and /dashboard are the Terminal's old addresses; both forward to /terminal.
  "": { label: "Terminal", kind: "new" },
  terminal: { label: "Terminal", kind: "new" },
  dashboard: { label: "Terminal", kind: "new" },
  "new-tab": { label: "Terminal", kind: "new" },
  "ai-tabs": { label: "AI tabs", kind: "page" },
  plan: { label: "Plan", kind: "plan" },
  buzz: { label: "Organization", kind: "organization" },
  settings: { label: "Settings", kind: "settings" },
  profile: { label: "Settings", kind: "settings" },
  code: { label: "Code", kind: "code" },
  gestures: { label: "Gestures", kind: "gestures" },
  office: { label: "Spaces", kind: "office" },
  spaces: { label: "Spaces", kind: "office" },
  knowledge: { label: "Knowledge", kind: "knowledge" },
  "screen-time": { label: "Screen Time", kind: "screen-time" },
  crumbs: { label: "Crumbs", kind: "crumbs" },
  design: { label: "Spaces", kind: "office" },
  "video-studio": { label: "Spaces", kind: "office" },
  calendar: { label: "Calendar", kind: "calendar" },
  garden: { label: "Gardens", kind: "gardens" },
  gardens: { label: "Gardens", kind: "gardens" },
  pomodoro: { label: "Work timer", kind: "timer" },
  browser: { label: "Browser", kind: "browser" },
  map: { label: "Map", kind: "page" },
  hooks: { label: "Hooks", kind: "page" },
  processes: { label: "Processes", kind: "page" },
  workflows: { label: "Workflows", kind: "page" },
  worldmonitor: { label: "World monitor", kind: "page" },
  artifacts: { label: "Artifacts", kind: "page" },
  attachments: { label: "Attachments", kind: "page" },
  "genoffice-docs": { label: "Documents", kind: "page" },
  pdf: { label: "PDF", kind: "pdf" },
};

function humanize(segment: string): string {
  let words = segment;
  try {
    words = decodeURIComponent(segment);
  } catch {
    // Not encoded; the segment stands.
  }
  words = words.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

/**
 * The place a tab's address leads to, named the way the navbar names it.
 *
 * Pages mostly title themselves "breadboard", which tells a person nothing
 * about which tab is which; the route does. A garden's lessons and workspace
 * are named after the garden.
 */
export function describeTabUrl(url: string): { label: string; kind: DesktopTabKind } {
  let segments: string[] = [];
  try {
    segments = new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return { label: "Terminal", kind: "new" };
  }
  const [first = "", second, third, fourth] = segments;
  if (first === "browser" && second === "settings") return { label: "Browser settings", kind: "settings" };
  if (second && third === "pdf" && (first === "artifacts" || first === "attachments")) {
    return { label: "PDF", kind: "pdf" };
  }
  if (first === "garden" && second) {
    return { label: humanize(second), kind: "lessons" };
  }
  if (first === "gardens" && second) {
    if (third === "pdf" && fourth) {
      return { label: humanize(fourth), kind: "pdf" };
    }
    return { label: humanize(second), kind: "workspace" };
  }
  const known = ROUTE_LABELS[first];
  if (known) return known;
  return { label: humanize(segments[segments.length - 1] ?? "") || "Breadboard", kind: "page" };
}

/**
 * The name a tab shows. A page's own title is used when it says something —
 * "Plan — breadboard" is the Plan page — and the route stands in when the
 * title is only the product name or has not arrived yet.
 */
export function tabLabel(title: string, url: string): string {
  const cleaned = title
    .replace(/\s*[—–|·-]\s*breadboard\s*$/i, "")
    .replace(/^\s*breadboard\s*[—–|·-]\s*/i, "")
    .trim();
  const place = describeTabUrl(url);
  if (!cleaned || /^breadboard$/i.test(cleaned)) return place.label;
  if (place.kind === "new" && /^new tab$/i.test(cleaned)) return place.label;
  if (place.kind === "settings" && /^profile$/i.test(cleaned)) return place.label;
  return cleaned;
}
