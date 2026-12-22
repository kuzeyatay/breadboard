import { contextBridge, ipcRenderer } from "electron";
import type { TabsCommand, TabsState } from "../shared/ipc-contract";
import type { SurfaceFrame } from "../main/unified-surfaces";

let state: TabsState | undefined;
const listeners = new Set<(value: TabsState) => void>();
let draw: ((frame: SurfaceFrame) => void) | undefined;
let select: ((id: number | null) => boolean) | undefined;
let pendingFrame: SurfaceFrame | undefined;
let nextSelection = 0;
let preview: number | undefined;

ipcRenderer.on("breadboard:browser-bookmarks-changed", (_event, owner: string) => {
  window.dispatchEvent(new StorageEvent("storage", { key: "breadboard:browser-bookmarks:" + owner }));
});

if (process.argv.includes("--bb-prepare-tabs")) {
  let dwell: ReturnType<typeof setTimeout> | undefined;
  let target: HTMLElement | null = null;
  let sent = false;
  const clear = () => {
    clearTimeout(dwell);
    if (sent) ipcRenderer.send("breadboard:shell-prepare", null);
    target = null;
    sent = false;
  };
  const enter = (event: Event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const element = event.target.closest<HTMLElement>("[data-tab-id]");
    if (target === element) return;
    clear();
    if (!element) return;
    target = element;
    dwell = setTimeout(() => {
      const id = Number(element.dataset.tabId);
      if (target !== element || !element.isConnected || document.hidden || preview ||
          !Number.isSafeInteger(id) || state?.activeId === id) return;
      ipcRenderer.send("breadboard:shell-prepare", id);
      sent = true;
    }, 100);
  };
  const leave = (event: MouseEvent | FocusEvent) => {
    if (event.relatedTarget instanceof Node && target?.contains(event.relatedTarget)) return;
    clear();
  };
  document.addEventListener("pointerover", enter, true);
  document.addEventListener("focusin", enter, true);
  document.addEventListener("pointerout", leave, true);
  document.addEventListener("focusout", leave, true);
  document.addEventListener("visibilitychange", clear);
  window.addEventListener("blur", clear);
}

// Keep authoritative updates received during a press, but never let an
// earlier command paint over a newer selection. Reconcile both halves in the
// same task, including when a command was refused and sent no new frame.
function publish(restore = false): void {
  if (preview) return;
  if (pendingFrame && draw) {
    draw(pendingFrame);
    pendingFrame = undefined;
  } else if (restore) select?.(null);
  if (state) for (const listener of listeners) listener(state);
}
ipcRenderer.on("breadboard:tabs-state", (_event, value: TabsState, frame?: SurfaceFrame) => {
  state = value;
  if (frame?.selection === preview) preview = undefined;
  if (frame) pendingFrame = frame;
  publish();
});
ipcRenderer.on("breadboard:shell-surfaces", (_event, frame: SurfaceFrame) => {
  if (!draw || preview) pendingFrame = frame;
  else draw(frame);
});
ipcRenderer.on("breadboard:shell-event", (_event, name: string, detail: unknown) => {
  window.dispatchEvent(new CustomEvent(name, { detail }));
});

// This renderer has no general IPC, process, filesystem, terminal, or service
// access. Its main-frame endpoint validates both the command and its target.
contextBridge.exposeInMainWorld("breadboardDesktop", {
  getTabsState: () => ipcRenderer.invoke("breadboard:shell-state"),
  onTabsState: (listener: (value: TabsState) => void) => {
    listeners.add(listener);
    if (state) listener(state);
    return () => listeners.delete(listener);
  },
  tabs: (command: TabsCommand & { targetTabId?: number; generation?: number; presentationRevision?: number }) => {
    const tab = state?.tabs.find(tab => tab.id === state?.activeId);
    const message = {
      command, targetId: command.targetTabId ?? tab?.id,
      generation: command.generation ?? tab?.generation,
      revision: command.presentationRevision ?? state?.presentationRevision,
    };
    if (command.type !== "activate" || !state || !select) return ipcRenderer.invoke("breadboard:shell-command", message);
    const ahead = state.tabs.some(tab => tab.id === command.id) && select(command.id);
    if (!ahead && !preview) return ipcRenderer.invoke("breadboard:shell-command", message);
    const selection = ++nextSelection;
    preview = selection;
    const reply = ipcRenderer.invoke("breadboard:shell-command", { ...message, selection });
    const next = ahead ? { ...state, activeId: command.id, selfId: command.id, retainedBrowserTab: undefined } : state;
    for (const listener of listeners) listener(next);
    // Success is confirmed by its layout, not the command's Promise. Electron
    // can deliver the reply first, while the previous layout is still current.
    const undo = () => {
      if (preview !== selection) return;
      preview = undefined;
      publish(true);
    };
    return reply.then(ok => { if (!ok) undo(); return ok; }, error => { undo(); throw error; });
  },
  getBrowserBookmarks: (owner: string) => ipcRenderer.invoke("breadboard:get-browser-bookmarks", owner),
  setBrowserBookmarks: (owner: string, items: unknown) => ipcRenderer.invoke("breadboard:set-browser-bookmarks", owner, items),
  getBrowserRecentSearches: (owner: string) => ipcRenderer.invoke("breadboard:get-browser-recent-searches", owner),
  setBrowserRecentSearches: (owner: string, items: unknown) => ipcRenderer.invoke("breadboard:set-browser-recent-searches", owner, items),
  getBrowserHistory: (scope?: "suggestions") =>
    ipcRenderer.invoke("breadboard:get-browser-history", ...(scope === "suggestions" ? [scope] : [])),
  browserHistoryCommand: (command: unknown) => ipcRenderer.invoke("breadboard:browser-history-command", command),
  browserDownloadCommand: (command: unknown) => ipcRenderer.invoke("breadboard:browser-download-command", command),
  getBrowserSuggestions: (query: string) => ipcRenderer.invoke("breadboard:shell-suggestions", query),
  getBrowserDownloads: (view?: "toolbar" | "popover") =>
    ipcRenderer.invoke("breadboard:get-browser-downloads", ...(view === "toolbar" || view === "popover" ? [view] : [])),
  onBrowserDownloads: (listener: (value: unknown) => void) => {
    const receive = (_event: unknown, value: unknown) => listener(value);
    ipcRenderer.on("breadboard:browser-downloads", receive);
    return () => ipcRenderer.removeListener("breadboard:browser-downloads", receive);
  },
  // The single window renderer: the main process lays out the tab documents
  // this shell hosts as <webview> guests, and adopts the spares it warms.
  surfaces: {
    onFrame: (listener: (frame: SurfaceFrame) => void) => {
      draw = listener;
      if (pendingFrame) publish();
      return () => { draw = undefined; };
    },
    onSelect: (listener: (id: number | null) => boolean) => { select = listener; },
    ready: (slot: number, webContentsId: number) => ipcRenderer.invoke("breadboard:shell-surface-ready", slot, webContentsId),
    applied: (seq: number) => ipcRenderer.send("breadboard:shell-surfaces-applied", seq),
  },
});
