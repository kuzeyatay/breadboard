import type { ElectronApplication } from "playwright";

type WebContents = {
  id: number;
  getOSProcessId(): number;
  getURL(): string;
  getType(): string;
  executeJavaScript(source: string): Promise<unknown>;
  sendInputEvent(event: { type: "mouseDown" | "mouseUp"; x: number; y: number; clickCount: 1; button: "left" }
    | { type: "char"; keyCode: "q" }): void;
};
type Guest = { webContents: WebContents };
type Host = {
  browserChrome?: { contents: WebContents };
  hiddenBrowserDigest?: string;
  unified: { spare: { app: Guest[]; web: Guest[] }; setPoolMode(mode: "normal" | "small"): void };
  tabs: { contents: WebContents; id: number }[];
  activeId: number;
  preparedNewTab?: { painted: boolean; loaded: boolean; contents: WebContents };
  newTabPreparation?: unknown;
};
type Controller = {
  filterHiddenBrowser: boolean;
  activate(host: Host, id: number, showLoader?: boolean): void;
  stateFor(sender: WebContents): unknown;
  send(contents: WebContents, state: unknown, surfaces?: unknown): void | "unchanged";
  flushBackgroundBroadcast(host: Host): void;
  sparePressure: "normal" | "small";
  commitHeadroom(): number | null;
  unloadIdleTabs(): Promise<void>;
  hostByContents: Map<number, Host>;
  discardPreparedNewTab(host: Host): void;
  scheduleNewTabPreparation(host: Host): void;
};

// Keep every hook in the disposable QA process. Capture the current tab
// manager for this specific sender during a single normal state request.
// No desktop bridge, shipped module or system memory signal is modified.
export async function fixtureController(app: ElectronApplication, id: number, origin: string,
  stage: "populated" | "seed" = "populated") {
  return app.evaluateHandle(async ({ app, webContents }, { id, origin, stage }) => {
    const sender = webContents.fromId(id);
    if (app.isPackaged || process.env.BREADBOARD_QA_MODE !== "1" ||
        !/[\\/]\.tmp-qa-shell-[a-zA-Z0-9]{6}$/.test(app.getAppPath()) ||
        !sender || new URL(sender.getURL()).origin !== origin ||
        !["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname)) {
      throw Error("Controller measurements require the staged local fixture");
    }
    const node = process.getBuiltinModule("node:module");
    const modules = node!.createRequire(app.getAppPath() + "/package.json").cache;
    const matches = Object.values(modules).filter(m => m && /[\\/]main[\\/]tab-manager\.js$/i.test(m.filename));
    if (matches.length !== 1) throw Error("Expected one loaded tab manager, got " + matches.length);
    const prototype: Controller = matches[0]!.exports.TabManager.prototype;
    const original = prototype.stateFor;
    const state: { manager?: Controller } = {};
    prototype.stateFor = function (contents) {
      if (sender === contents) state.manager = this;
      return original.call(this, contents);
    };
    try {
      await sender.executeJavaScript("window.breadboardDesktop.getTabsState().then(() => true)");
    } finally { prototype.stateFor = original; }
    const manager = state.manager;
    const host = manager?.hostByContents.get(sender.id);
    if (!host?.unified || !manager || host.tabs.length !== (stage === "seed" ? 1 : 26) ||
        (stage === "seed" && (host.tabs[0]?.contents !== sender || !new URL(sender.getURL()).pathname.startsWith("/gardens/")))) {
      throw Error("Unexpected unified fixture window");
    }
    return { manager, host, headroom: manager.commitHeadroom };
  }, { id, origin, stage });
}
