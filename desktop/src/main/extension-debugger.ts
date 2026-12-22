import type { BrowserWindow, Extension, MessageBoxOptions, WebContents } from "electron";
import type { ExtensionTab, ExtensionTabs } from "./extension-tabs";
import { extensionLabel } from "./extension-permissions";

// Electron's debugger transport is more powerful than chrome.debugger. Only
// expose page operations. No browser process, filesystem, native input, network
// interception, cookie jar, arbitrary targets or nested DevTools sessions.
const commands = new Set([
  "Accessibility.enable", "Accessibility.disable", "Accessibility.getAXNodeAndAncestors", "Accessibility.getChildAXNodes",
  "Accessibility.getFullAXTree", "Accessibility.getPartialAXTree", "Accessibility.getRootAXNode", "Accessibility.queryAXTree",
  "Console.enable", "Console.disable", "Console.clearMessages",
  "CSS.enable", "CSS.disable", "CSS.getComputedStyleForNode", "CSS.getMatchedStylesForNode", "CSS.getStyleSheetText",
  "DOM.enable", "DOM.disable", "DOM.describeNode", "DOM.focus", "DOM.getAttributes", "DOM.getBoxModel", "DOM.getContentQuads",
  "DOM.getDocument", "DOM.getFlattenedDocument", "DOM.getFrameOwner", "DOM.getNodeForLocation", "DOM.getOuterHTML",
  "DOM.getSearchResults", "DOM.performSearch", "DOM.discardSearchResults", "DOM.pushNodesByBackendIdsToFrontend",
  "DOM.querySelector", "DOM.querySelectorAll", "DOM.requestChildNodes", "DOM.requestNode", "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded", "DOM.setAttributeValue", "DOM.removeAttribute", "DOM.setNodeValue", "DOM.setOuterHTML",
  "DOMSnapshot.captureSnapshot", "DOMSnapshot.enable", "DOMSnapshot.disable", "DOMSnapshot.getSnapshot",
  "Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride", "Emulation.setEmulatedMedia",
  "Emulation.setFocusEmulationEnabled", "Emulation.setTouchEmulationEnabled", "Emulation.setLocaleOverride", "Emulation.setTimezoneOverride",
  "Input.dispatchKeyEvent", "Input.dispatchMouseEvent", "Input.dispatchTouchEvent", "Input.insertText", "Input.synthesizeScrollGesture",
  "Input.synthesizeTapGesture", "Input.synthesizePinchGesture",
  "Inspector.enable", "Inspector.disable", "Log.enable", "Log.disable", "Log.clear",
  "Overlay.enable", "Overlay.disable", "Overlay.highlightNode", "Overlay.highlightQuad", "Overlay.hideHighlight",
  "Overlay.highlightRect", "Overlay.setInspectMode",
  "Page.enable", "Page.disable", "Page.captureScreenshot", "Page.getFrameTree", "Page.getLayoutMetrics", "Page.getNavigationHistory",
  "Page.getResourceTree", "Page.handleJavaScriptDialog", "Page.reload", "Page.setLifecycleEventsEnabled", "Page.stopLoading",
  "Page.createIsolatedWorld", "Page.navigate", "Performance.enable", "Performance.disable", "Performance.getMetrics",
  "Runtime.enable", "Runtime.disable", "Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.getProperties", "Runtime.awaitPromise",
  "Runtime.addBinding", "Runtime.removeBinding", "Runtime.discardConsoleEntries", "Runtime.releaseObject", "Runtime.releaseObjectGroup",
  "Runtime.runIfWaitingForDebugger", "Runtime.getIsolateId", "Runtime.getHeapUsage", "Target.getTargetInfo",
]);
const eventDomains = new Set([...commands].map(method => method.split(".")[0]!));
eventDomains.delete("Target");

export function allowPageCommand(method: unknown, params: any, url: string): method is string {
  if (typeof method !== "string" || !commands.has(method) || !params || typeof params !== "object" || Array.isArray(params)) return false;
  if (method === "Target.getTargetInfo" && params.targetId !== undefined) return false;
  if (method === "Page.createIsolatedWorld" && (params.grantUniversalAccess || params.grantUniveralAccess)) return false;
  if (method === "Page.navigate") {
    try {
      const next = new URL(params.url);
      if (typeof params.url !== "string" || !/^https?:$/.test(next.protocol) || next.username || next.password ||
          next.origin !== new URL(url).origin || params.frameId || params.referrer) return false;
    } catch { return false; }
  }
  return true;
}

type Source = { tabId: number } | { targetId: string };
type Confirmation = (window: BrowserWindow, prompt: MessageBoxOptions) => Promise<boolean>;
interface Attachment {
  page: WebContents;
  source: Source;
  origin: string;
  close(reason?: "target_closed" | "canceled_by_user"): void;
}

/** One owner per debugger connection. Chromium can also attach for DevTools
 * and screenshots, so never send to or detach an existing connection. */
export class ExtensionDebugger {
  private readonly attached = new Map<number, Attachment>();
  private pending = false;
  private disposed = false;

  constructor(
    private readonly extension: Extension,
    private readonly tabs: ExtensionTabs,
    private readonly allowed: (url: string) => boolean,
    private readonly emit: (name: string, ...args: unknown[]) => void,
    private readonly changed: () => void,
  ) {}

  get active() { return this.attached.size > 0; }

  stop() { for (const connection of this.attached.values()) connection.close("canceled_by_user"); }
  dispose() { this.disposed = true; this.stop(); }

  private permitted(tab: ExtensionTab) {
    if (this.disposed || tab.page.isDestroyed()) return false;
    const url = tab.page.getURL();
    return url === tab.url && (url === "about:blank" || this.allowed(url));
  }

  private resolve(target: any) {
    if (!target || target.sessionId !== undefined || target.extensionId !== undefined ||
        (target.tabId !== undefined) === (target.targetId !== undefined)) throw new Error("Expected one regular browser tab.");
    const tab = target.tabId !== undefined ? this.tabs.tab(target.tabId) :
      this.tabs.all().find(t => t.page.getOrCreateDevToolsTargetId() === target.targetId);
    if (!tab || !this.permitted(tab)) throw new Error("Cannot debug this target.");
    return tab;
  }

  reconcile() {
    if (!this.active) return;
    const all = this.tabs.all();
    for (const connection of this.attached.values()) {
      const tab = all.find(tab => tab.page === connection.page);
      if (!tab || !this.permitted(tab) || new URL(tab.url).origin !== connection.origin) connection.close("target_closed");
    }
  }

  async invoke(method: string, [target, command, params = {}]: any[], confirm: Confirmation) {
    if (method === "debugger.getTargets") return this.tabs.all().filter(t => this.permitted(t)).map(tab => {
      const info = this.tabs.describe(this.extension, tab);
      return { tabId: tab.page.id, type: "page", id: tab.page.getOrCreateDevToolsTargetId(),
        title: info.title ?? "", url: info.url ?? "", attached: tab.page.debugger.isAttached() };
    });
    const tab = this.resolve(target);
    const { page, window, url } = tab;
    const id = page.id;
    const transport = page.debugger;
    if (method === "debugger.attach") {
      if (!["1.0", "1.1", "1.2", "1.3"].includes(command)) throw new Error("Unsupported debugger protocol version.");
      if (this.pending || transport.isAttached()) throw new Error("A debugger is already attached or waiting for approval.");
      this.pending = true;
      try {
        const site = url === "about:blank" ? "a new blank tab" : new URL(url).origin;
        const approved = await confirm(window, {
          type: "question", title: "Extension access",
          message: "Let " + extensionLabel(this.extension) + " inspect and control " + site + "?",
          detail: "This extension can read the page, take screenshots and act on your behalf in this tab. Access ends when it disconnects, changes site or you choose Stop page control in Extensions.\n\nExtension ID " + this.extension.id,
          buttons: ["Allow for this tab", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
        });
        if (!approved || this.disposed || window.isDestroyed()) throw new Error("Debugger access was denied.");
        const verified = this.resolve(target);
        if (verified.page !== page || verified.url !== url || verified.window !== window || transport.isAttached()) {
          throw new Error("Debug target changed while awaiting permission.");
        }
        transport.attach(command);
      } finally { this.pending = false; }

      const source: Source = target.tabId === undefined ? { targetId: page.getOrCreateDevToolsTargetId() } : { tabId: id };
      const origin = new URL(url).origin;
      const message = (_event: unknown, name: string, details: unknown, sessionId?: string) => {
        if (sessionId || !eventDomains.has(name.split(".")[0]!) || this.attached.get(id) !== connection) return;
        this.emit("debugger.onEvent", source, name, details);
      };
      const detached = () => close("target_closed");
      const navigating = (_event: unknown, next: string, _inPlace: boolean, main: boolean) => {
        if (main && (next === "about:blank" ? url !== next : !this.allowed(next) || new URL(next).origin !== origin)) detached();
      };
      const close = (reason?: "target_closed" | "canceled_by_user") => {
        if (this.attached.get(id) !== connection) return;
        this.attached.delete(id);
        page.removeListener("destroyed", detached);
        page.removeListener("did-start-navigation", navigating);
        transport.removeListener("message", message);
        transport.removeListener("detach", detached);
        if (!page.isDestroyed() && transport.isAttached()) transport.detach();
        if (reason && !this.disposed) this.emit("debugger.onDetach", source, reason);
        if (!this.disposed) this.changed();
      };
      const connection = { page, source, origin, close };
      this.attached.set(id, connection);
      transport.on("message", message);
      transport.once("detach", detached);
      page.on("did-start-navigation", navigating);
      page.once("destroyed", detached);
      this.changed();
      return;
    }
    const owner = this.attached.get(id);
    if (!owner || owner.page !== page || !transport.isAttached() || new URL(page.getURL()).origin !== owner.origin) {
      throw new Error("Debugger is not attached to this tab.");
    }
    if (method === "debugger.detach") return owner.close();
    if (method !== "debugger.sendCommand" || !allowPageCommand(command, params, url)) throw new Error("Unsupported debugger command.");
    const result = await transport.sendCommand(command, params);
    if (this.attached.get(id) !== owner) throw new Error("Debugger disconnected.");
    return result;
  }
}
