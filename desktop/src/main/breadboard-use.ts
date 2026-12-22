import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { BrowserWindow, dialog, type WebContents } from "electron";
import { desktopGardenRequest, desktopSessionAccountId, finishedAutomationTabOwners } from "./desktop-session-auth";
import { AutomationTabCleanup } from "./automation-tab-cleanup";
import type { TabManager } from "./tab-manager";
import { breadboardDomOperation } from "./breadboard-use-dom";
import { readOutlookPreviews } from "./browser-outlook-inbox";
import { capturePageWithFreshFrame } from "./capture-page";
import { waitForRevealFrame } from "./first-paint";
import { ScreenRecordingManager } from "./screen-recording";
import { openApp } from "./open-app";
import { atomicWriteFile } from "./runtime-config";
import { AgentApiError, CodingAgentApi, type CodingAgentGrant, type CodingAgentScope } from "./coding-agent-api";
import type { BrowserDownloads } from "./browser-downloads";

const ROUTES: Record<string, string> = {
  garden: "/garden", dashboard: "/terminal", home: "/terminal", settings: "/settings", profile: "/settings",
  calendar: "/calendar", plan: "/plan", workflows: "/workflows", processes: "/processes",
};
const KEYS = new Set(["Enter", "Escape", "Tab", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Backspace", "Delete"]);
const KEY_CODES: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Space: 32, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, Delete: 46 };
const POINTER_ACTIONS = new Set(["mouse_move", "mouse_click", "mouse_drag", "mouse_wheel", "type_text"]);
const ACTIONS = new Set(["state", "open", "navigate", "activate", "close", "snapshot", "screenshot", "click", "set_checked", "fill", "press", "scroll", "close_voice", ...POINTER_ACTIONS]);
const AGENT_ACTIONS = new Set([...ACTIONS].filter(action => action !== "close_voice"));
// CDP modifier bits.
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MAX_DRAG_POINTS = 100;
const MAX_DRAG_STEPS = 300;
type InputStep = [string, Record<string, unknown>] | (() => Promise<unknown>);

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The page did not respond. Inspect fresh state before retrying.")), 8_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export type BreadboardUseArgs = Record<string, unknown> & { action: string };

/** Local control of the same Electron views used by QA, without exposing CDP
 * or executable scripts to the model. The receipt is private service state. */
export class BreadboardUseBridge {
  private server: http.Server | null = null;
  private opening?: Promise<void>;
  private retryTimer?: NodeJS.Timeout;
  private closed = false;
  private token = randomBytes(32).toString("hex");
  // One snapshot per tab *and agent*: a helper agent and its parent may inspect the
  // same tab, and one looking must not invalidate the other's refs. Any action on
  // the page still drops every agent's snapshot of it, since the page changed.
  private snapshots = new Map<string, { id: string; url: string; expires: number; sessionId: string }>();

  private snapshotKey(contentsId: number, agent: string): string { return `${contentsId}:${agent}`; }

  private dropSnapshots(contentsId: number): void {
    const prefix = `${contentsId}:`;
    for (const key of [...this.snapshots.keys()]) if (key.startsWith(prefix)) this.snapshots.delete(key);
  }
  /** The coordinate frame of the last screenshot per page. Pointer actions
   * take points in that image's pixels, like a computer-use screenshot, and
   * stay valid across several strokes until the page navigates. */
  private views = new Map<number, { url: string; expires: number; sessionId: string; scaleX: number; scaleY: number; width: number; height: number }>();
  private busy = false;
  private signInPending = false;
  private releasedRuns = new Set<string>();
  private recordings: ScreenRecordingManager;
  private cleanup = new AutomationTabCleanup({
    owners: () => [...this.options.tabs.automationTabOwners(), ...this.recordings.owners()],
    finished: async (owners, signal) => {
      const base = this.options.dashboardUrl();
      const target = base && this.targets().find(target => target.kind !== "browser" &&
        new URL(target.contents.getURL()).origin === new URL(base).origin);
      if (!base || !target) return [];
      return finishedAutomationTabOwners(base, target.contents.session, owners, signal);
    },
    release: owner => this.releaseOwner(owner),
  });

  private readonly codingAgents?: CodingAgentApi;

  constructor(private options: {
    tabs: TabManager;
    dataRoot: string;
    dashboardUrl: () => string | null;
    cdpPort?: () => number | null;
    log?: (line: string) => void;
    agentApi?: {
      directory: string;
      downloads?: BrowserDownloads;
      approve: (scope: CodingAgentScope, signal: AbortSignal) => Promise<boolean>;
    };
  }) {
    this.recordings = new ScreenRecordingManager(options.dataRoot, () => this.targets().map(target => ({
      contents: target.contents, prepare: () => this.options.tabs.prepareBreadboardUseInput(target.contents),
    })));
    if (options.agentApi) this.codingAgents = new CodingAgentApi({
      account: async () => {
        const base = this.options.dashboardUrl();
        const target = base && this.agentAppTarget(base);
        if (!base || !target) return undefined;
        const session = target.contents.session;
        const id = await desktopSessionAccountId(base, session);
        if (!id) return undefined;
        return { id,
          gardenFiles: (slug, request) => desktopGardenRequest(base, session, slug, "files", request),
          gardenVideos: (slug, request) => desktopGardenRequest(base, session, slug, "video-transcriptions", request),
        };
      },
      approve: options.agentApi.approve,
      action: (args, grant, signal) => this.executeCodingAgent(args, grant, signal),
      release: id => this.releaseOwner(this.agentOwner(id)),
    });
  }

  start(): Promise<void> {
    if (this.opening) return this.opening;
    if (this.closed || this.server) return Promise.resolve();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.opening = this.listen().catch(async error => {
      await this.disconnect();
      this.retryLater(error);
    }).finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private async listen(): Promise<void> {
    this.codingAgents?.reconnect();
    const server = http.createServer((req, res) => {
      const handle = async () => {
        const endpoint = server.address() as AddressInfo | null;
        if (endpoint && await this.codingAgents?.handle(req, res, endpoint.port)) return;
        await this.handle(req, res);
      };
      void handle().catch(() => res.destroy());
    });
    server.requestTimeout = this.codingAgents ? 10 * 60_000 : 15_000;
    server.headersTimeout = 15_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    this.server = server;
    server.unref();
    server.on("error", error => {
      if (this.server !== server) return;
      void this.disconnect();
      this.retryLater(error);
    });
    if (this.closed) return;
    this.token = randomBytes(32).toString("hex");
    atomicWriteFile(this.receiptPath, JSON.stringify({
      protocolVersion: 1, port: (server.address() as AddressInfo).port, token: this.token,
    }));
    if (this.agentEndpointPath) {
      try {
        const { port } = server.address() as AddressInfo;
        atomicWriteFile(this.agentEndpointPath, JSON.stringify({ version: 1, url: `http://127.0.0.1:${port}/v1/coding-agent` }));
      } catch {
        this.options.log?.("[desktop] Could not publish the coding agent API endpoint.");
      }
    }
    this.cleanup.start();
  }

  private retryLater(error: unknown): void {
    if (this.closed || this.retryTimer) return;
    this.options.log?.(`[desktop] AI tab control unavailable, retrying in 30s: ${error instanceof Error ? error.message : String(error)}`);
    this.retryTimer = setTimeout(() => { void this.start(); }, 30_000);
    this.retryTimer.unref();
  }

  private get receiptPath() { return path.join(this.options.dataRoot, "breadboard-use.json"); }
  private get agentEndpointPath(): string | undefined {
    return this.options.agentApi && path.join(this.options.agentApi.directory, "coding-agent-api.json");
  }

  /** Remove our token receipt so no client can find this bridge any more. */
  private revokeReceipt(): void {
    try {
      const file = fs.lstatSync(this.receiptPath);
      if (file.isFile() && file.size <= 4096 && JSON.parse(fs.readFileSync(this.receiptPath, "utf8")).token === this.token) fs.unlinkSync(this.receiptPath);
    } catch { /* An absent receipt is already revoked. */ }
  }

  private async disconnect(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.codingAgents?.disconnect();
    this.revokeReceipt();
    const endpointPath = this.agentEndpointPath;
    if (endpointPath) {
      try {
        const { port } = server.address() as AddressInfo;
        const file = fs.lstatSync(endpointPath);
        if (file.isFile() && file.size <= 1024 && JSON.parse(fs.readFileSync(endpointPath, "utf8")).url === `http://127.0.0.1:${port}/v1/coding-agent`) {
          fs.unlinkSync(endpointPath);
        }
      } catch { /* An absent endpoint is already unpublished. */ }
    }
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.codingAgents?.disconnect();
    clearTimeout(this.retryTimer);
    this.cleanup.stop();
    this.snapshots.clear();
    this.views.clear();
    // Revoke access at once; stopping recordings and the server can take a while.
    if (this.server) this.revokeReceipt();
    // A replacement bridge after a failed quit needs the old listener gone,
    // even if recording cleanup failed first.
    const results = await Promise.allSettled([
      this.recordings.close(),
      Promise.resolve(this.opening).then(() => this.disconnect()),
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  private targets() { return this.options.tabs.breadboardUseTargets(); }

  disconnectCodingAgents(): void {
    this.codingAgents?.disconnect();
    this.codingAgents?.reconnect();
  }

  private agentAppTarget(base: string) {
    const origin = new URL(base).origin;
    const targets = this.targets().filter(target => !target.isPrivate && target.kind !== "browser" &&
      new URL(target.contents.getURL()).origin === origin);
    return targets.find(target => target.active && target.focusedWindow) ?? targets[0];
  }

  private agentOwner(id: string): string {
    return JSON.stringify(["coding-agent", id]);
  }

  private async requestCodingAgentSignIn(base: string, rawUrl: unknown, grant: CodingAgentGrant, signal: AbortSignal) {
    if (this.signInPending) throw new AgentApiError(409, "A website sign-in request is already open.");
    let url: URL;
    try { url = new URL(this.webUrl(rawUrl)); }
    catch { throw new AgentApiError(400, "Provide an approved HTTPS website sign-in URL."); }
    if (url.protocol !== "https:" || url.username || url.password || !grant.origins.includes(url.origin)) {
      throw new AgentApiError(403, "That website was not approved for this session.");
    }
    const host = this.agentAppTarget(base);
    const window = host && BrowserWindow.fromId(host.windowId);
    if (!host || !window || window.isDestroyed()) throw new AgentApiError(409, "Open a regular Breadboard window first.");
    this.signInPending = true;
    try {
      const { response } = await dialog.showMessageBox(window, {
        type: "question", title: "Website sign-in requested",
        message: "Open a protected sign-in tab for " + url.origin + "?",
        detail: grant.label + " requested this sign-in. Breadboard will ask before using a saved password or submitting a verification code.",
        buttons: ["Cancel", "Open sign-in tab"], defaultId: 0, cancelId: 0, noLink: true, signal,
      });
      if (response !== 1 || signal.aborted) return { opened: false };
      if (!this.options.tabs.openBrowserSignIn(host.chrome, url.href, { origins: grant.origins, signal: grant.signal })) {
        throw new AgentApiError(409, "Breadboard could not open the sign-in tab.");
      }
      return { opened: true };
    } finally { this.signInPending = false; }
  }

  private async executeCodingAgent(raw: Record<string, unknown>, grant: CodingAgentGrant, signal: AbortSignal): Promise<unknown> {
    const action = raw.action;
    const base = this.options.dashboardUrl();
    if (typeof action !== "string" || !base) throw new AgentApiError(400, "Provide a Breadboard action.");
    const origin = new URL(base).origin;
    const owner = this.agentOwner(grant.id);
    const ownTargets = () => this.targets().filter(target => {
      if (target.isPrivate || target.automationOwner !== owner || target.kind === "chrome") return false;
      const url = new URL(target.contents.getURL());
      return target.kind === "app" ? grant.app && url.origin === origin : grant.origins.includes(url.origin);
    });
    const state = () => ({ targets: ownTargets().map(({ contents, kind }) => ({
      targetId: contents.id, kind, title: contents.getTitle(), url: contents.getURL(), loading: contents.isLoading(),
      ...(kind === "browser" ? { muted: contents.isAudioMuted() } : {}),
    })) });
    if (action === "state") return state();
    if (action === "request_sign_in") return this.requestCodingAgentSignIn(base, raw.url, grant, signal);
    if (action === "hls_status") {
      if (typeof raw.id !== "string" || !grant.downloads.has(raw.id)) throw new AgentApiError(404, "Choose a download started by this session.");
      const download = this.options.agentApi?.downloads?.snapshot().items.find(item => item.id === raw.id);
      if (!download) throw new AgentApiError(404, "That download is no longer in Breadboard's history.");
      const { id, filename, state, receivedBytes, totalBytes, savePath, error, progress } = download;
      return { id, filename, state, receivedBytes, totalBytes, savePath, error, progress };
    }
    if (this.busy) throw new AgentApiError(409, "Another Breadboard action is running. Read fresh state and retry.");
    this.busy = true;
    try {
      grant.signal.throwIfAborted();
      if (action === "open") {
        const host = this.agentAppTarget(base);
        if (!host) throw new Error("Open a regular Breadboard window first.");
        const surface = raw.surface;
        if (surface === "browser") {
          const url = this.webUrl(raw.url);
          if (!grant.origins.includes(new URL(url).origin)) throw new Error("That website was not approved.");
          if (!this.options.tabs.openBreadboardUseBrowser(host.chrome, url, owner, raw.muted !== false)) throw new Error("Could not open the website.");
        } else {
          if (!grant.app) throw new Error("Breadboard app access was not approved.");
          const route = surface === "garden" && typeof raw.garden === "string" && /^[a-z0-9][a-z0-9-]{0,119}$/.test(raw.garden)
            ? `/gardens/${raw.garden}`
            : typeof surface === "string" && Object.hasOwn(ROUTES, surface) ? ROUTES[surface] : undefined;
          if (!route || !this.options.tabs.openBreadboardUseApp(host.chrome, new URL(route, base).href, owner)) {
            throw new Error("Choose an available Breadboard surface.");
          }
        }
        return state();
      }
      const target = ownTargets().find(item => item.contents.id === raw.targetId);
      if (!target) throw new Error("Choose an approved target from this session's state.");
      if (action === "set_muted") {
        if (target.kind !== "browser" || typeof raw.muted !== "boolean") {
          throw new Error("Set muted to true or false on an approved browser tab.");
        }
        target.contents.setAudioMuted(raw.muted);
        return { muted: target.contents.isAudioMuted() };
      }
      if (action === "hls_list" || action === "hls_start") {
        if (target.kind !== "browser" || !grant.downloadDirectory) throw new Error("Downloads were not approved for this target.");
        if (action === "hls_list") return this.options.tabs.listCodingAgentHls(target.contents);
        if (typeof raw.streamId !== "string") throw new Error("Choose a stream ID returned by hls_list.");
        const job = await this.options.tabs.startCodingAgentHls(target.contents, raw.streamId, grant.downloadDirectory, grant.signal);
        grant.downloads.add(job.id);
        return job;
      }
      if (!AGENT_ACTIONS.has(action)) throw new Error("Unsupported coding agent action.");
      if (action === "navigate") {
        const url = this.webUrl(raw.url);
        if (target.kind !== "browser" || !grant.origins.includes(new URL(url).origin)) throw new Error("That website was not approved.");
        await this.execute({ action, url, targetId: target.contents.id }, "coding-agent", grant.id, grant.id);
        return state();
      }
      const result = await this.execute({ ...raw, action, targetId: target.contents.id }, "coding-agent", grant.id, grant.id);
      grant.signal.throwIfAborted();
      if (action === "close" || action === "activate") return state();
      if (!ownTargets().some(item => item.contents.id === target.contents.id)) {
        throw new Error("The page left the approved scope. Read fresh state.");
      }
      return result;
    } catch (error) {
      if (error instanceof AgentApiError) throw error;
      throw new AgentApiError(400, error instanceof Error ? error.message.slice(0, 250) : "Breadboard could not perform the action.");
    } finally { this.busy = false; }
  }

  private async releaseOwner(owner: string): Promise<void> {
    this.releasedRuns.add(owner);
    const recordingsStopped = this.recordings.release(owner);
    if (this.releasedRuns.size > 1_000) this.releasedRuns.delete(this.releasedRuns.values().next().value!);
    try {
      this.options.tabs.closeAutomationTabs(owner);
      const liveIds = new Set(this.targets().map(target => target.contents.id));
      for (const key of [...this.snapshots.keys()]) if (!liveIds.has(Number(key.split(":")[0]))) this.snapshots.delete(key);
      for (const id of this.views.keys()) if (!liveIds.has(id)) this.views.delete(id);
    } finally {
      await recordingsStopped;
    }
  }

  private state() {
    return { capturedAt: new Date().toISOString(), targets: this.targets().map(({ contents, chrome, automationOwner, isPrivate, ...info }) => ({
      ...info, targetId: contents.id, url: contents.getURL(), title: contents.getTitle(), loading: contents.isLoading(),
    })) };
  }

  private async dom(contents: WebContents, args: Record<string, unknown>) {
    const result = await bounded(contents.executeJavaScript(`(() => {
      try { return { ok: true, value: (${breadboardDomOperation.toString()})(${JSON.stringify(args)}) }; }
      catch (error) { return { ok: false, error: error.message || 'Page interaction failed.' }; }
    })()`, !["snapshot", "viewport"].includes(String(args.action)) && !String(args.action).startsWith("cursor_")));
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }

  /** Chromium input addressed to one page, without focusing its native window. */
  private async browserInput(contents: WebContents, commands: InputStep[], prepare?: () => Promise<unknown>) {
    const release = await this.options.tabs.prepareBreadboardUseInput(contents);
    const inspector = contents.debugger;
    const attachedHere = !inspector.isAttached();
    try {
      if (attachedHere) inspector.attach("1.3");
      await bounded(inspector.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }));
      if (prepare) await prepare();
      for (const step of commands) {
        if (typeof step === "function") await step();
        else await bounded(inspector.sendCommand(step[0], step[1]));
      }
      await waitForRevealFrame(contents, 1500);
    } finally {
      if (!contents.isDestroyed() && inspector.isAttached()) {
        await bounded(inspector.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false })).catch(() => undefined);
        if (attachedHere && inspector.isAttached()) inspector.detach();
      }
      release();
    }
  }

  async execute(args: BreadboardUseArgs, sessionId: string, runId = sessionId, agent = ""): Promise<Record<string, unknown>> {
    const ownSnapshot = (contentsId: number) => this.snapshotKey(contentsId, agent);
    const owner = JSON.stringify([sessionId, runId]);
    if (args.action === "flow_tab") {
      // The authenticated bridge lends only this dedicated hidden page. Never
      // activate a normal browser tab or honor a caller's foreground/lane input.
      const result = await this.options.tabs.openChatgptWebTab({
        foreground: false, lane: "google-flow", cdpPort: this.options.cdpPort?.() ?? null,
      });
      if (!result.ok) throw new Error(result.error);
      return { cdpPort: result.cdpPort, targetId: result.targetId, hidden: true };
    }
    if (args.action === "release_run") {
      await this.releaseOwner(owner);
      return { released: true };
    }
    if (this.releasedRuns.has(owner)) throw new Error("This task has finished. Start a new task to operate the browser.");
    // Internal account-checked dashboard read. No tool-supplied target, URL or JavaScript.
    if (args.action === "initiative_outlook_inbox" && sessionId === "initiative-outlook" && !agent) {
      return { rows: await bounded(readOutlookPreviews(this.options.tabs.personalBrowserPages())) };
    }
    if (args.action === "recording_sources") return { sources: await this.recordings.sources() };
    if (args.action === "recording_start") {
      const recording = await this.recordings.start(owner, args);
      if (this.releasedRuns.has(owner)) { await this.recordings.release(owner); throw new Error("This task ended during recording startup."); }
      return { recording };
    }
    if (args.action === "recording_status") return { recording: this.recordings.status(owner, args.recordingId) };
    if (args.action === "recording_stop") return { recording: await this.recordings.stop(owner, args.recordingId) };
    if (!ACTIONS.has(args.action)) throw new Error("Unsupported Breadboard action.");
    const targets = this.targets();
    const base = this.options.dashboardUrl();
    if (!base || !targets.length) throw new Error("Breadboard is still starting. Try again when the dashboard is ready.");
    if (args.action === "state") return this.state();
    if (!["open", "close_voice"].includes(args.action) && !Number.isInteger(args.targetId)) {
      throw new Error("Choose a targetId from state.");
    }
    if (args.action === "close_voice") {
      let closed = false;
      for (const target of targets.filter(t => t.kind !== "browser" && t.active &&
        (args.targetId === undefined || args.targetId === t.contents.id)).sort((a, b) => Number(b.focusedWindow) - Number(a.focusedWindow))) {
        if (new URL(target.contents.getURL()).origin !== new URL(base).origin) continue;
        closed = (await this.dom(target.contents, { action: "close_voice" })).closed || closed;
        if (closed) break;
      }
      return { closed, ...this.state() };
    }
    const target = args.targetId === undefined
      ? targets.find(t => t.active && t.focusedWindow && t.kind !== "browser") ?? targets.find(t => t.active && t.kind !== "browser")
      : targets.find(t => t.contents.id === args.targetId);
    if (!target) throw new Error("Target is no longer open. Read state and choose a targetId.");
    const contents = target.contents;
    const command = (value: Parameters<TabManager["handleCommand"]>[1]) => this.options.tabs.handleCommand(target.chrome, value);
    if (args.action === "open") {
      const surface = String(args.surface ?? "browser");
      let ok: boolean;
      if (surface === "browser") {
        let url: string | undefined;
        if (typeof args.query === "string" && args.query.trim()) url = `https://www.google.com/search?q=${encodeURIComponent(args.query.trim())}`;
        else if (args.url !== undefined) url = this.webUrl(args.url);
        // App surfaces and artifact viewers need the authenticated app session.
        // API endpoints and untrusted HTML previews stay in the web sandbox.
        const appPage = url && new URL(url).origin === new URL(base).origin && (
          [...Object.values(ROUTES), "/profile"].includes(new URL(url).pathname.replace(/\/$/, "")) ||
          /^\/gardens?\//.test(new URL(url).pathname) ||
          /^\/artifacts\/art_[A-Za-z0-9-]+\/(pdf|markdown|video)$/.test(new URL(url).pathname));
        ok = appPage && url
          ? this.options.tabs.openBreadboardUseApp(target.chrome, url, owner)
          : this.options.tabs.openBreadboardUseBrowser(target.chrome, url, owner);
      } else {
        const route = ROUTES[surface];
        if (!route) throw new Error(`Choose browser or ${Object.keys(ROUTES).join(", ")}.`);
        const url = new URL(route, base).href;
        ok = this.options.tabs.openBreadboardUseApp(target.chrome, url, owner);
      }
      if (!ok) throw new Error("Breadboard could not open that page. Check whether tab navigation is enabled.");
      return { performed: true, ...this.state() };
    }
    if (args.action === "activate" || args.action === "close" || args.action === "navigate") {
      let ok: boolean;
      if (args.action === "navigate") {
        if (target.kind !== "browser" && target.kind !== "chrome") throw new Error("Choose a browser target to navigate.");
        const input = typeof args.query === "string" && args.query.trim()
          ? `https://www.google.com/search?q=${encodeURIComponent(args.query.trim())}` : this.webUrl(args.url);
        ok = this.options.tabs.navigateBreadboardUseBrowser(target.windowId, target.tabId, input);
      } else ok = await command({ type: args.action, id: target.tabId });
      if (!ok) throw new Error("Breadboard could not perform that tab action.");
      this.dropSnapshots(contents.id);
      this.views.delete(contents.id);
      return { performed: true, ...this.state() };
    }
    const inspecting = args.action === "snapshot" || args.action === "screenshot";
    const backgroundInput = target.kind === "browser" || (target.kind === "app" && target.aiOpened);
    // Inspections often arrive after the user has switched tabs. Read the
    // requested page in place; only an explicit activation may bring it back.
    if (!inspecting && !backgroundInput && !this.targets().some(t => t.contents.id === contents.id && t.active)) {
      throw new Error("Activate this target's tab before interacting with it.");
    }
    if (contents.isLoadingMainFrame()) throw new Error("The page is loading. Read state again before interacting.");
    if (inspecting) {
      this.snapshots.delete(ownSnapshot(contents.id));
      const id = randomUUID();
      const url = contents.getURL();
      let navigated = false;
      const onNavigation = (_event: unknown, _url: string, _inPlace: boolean, mainFrame: boolean) => { if (mainFrame) navigated = true; };
      contents.on("did-start-navigation", onNavigation);
      // Keep a compositor available until the pixels are copied, even when the
      // requested page is detached. This never selects or focuses its tab.
      let release = () => {};
      let page;
      let screenshot;
      let view: { scaleX: number; scaleY: number; width: number; height: number } | undefined;
      try {
        if (args.action === "screenshot" || (target.kind === "app" && target.aiOpened)) {
          release = await this.options.tabs.prepareBreadboardUseInput(contents);
        }
        page = await this.dom(contents, { action: "snapshot", snapshotId: id, offset: args.offset });
        if (args.action === "screenshot") {
          // The user may have switched tabs while the DOM snapshot was in
          // flight. Recheck placement immediately before requesting pixels.
          const releaseCapture = await this.options.tabs.prepareBreadboardUseInput(contents);
          let capture;
          try {
            await this.dom(contents, { action: "cursor_hide" });
            capture = await capturePageWithFreshFrame(contents);
          }
          finally {
            if (!contents.isDestroyed()) await this.dom(contents, { action: "cursor_show" }).catch(() => undefined);
            releaseCapture();
          }
          if (capture.isEmpty()) throw new Error("No screenshot is available yet. Wait for the page to finish rendering and retry.");
          const size = capture.getSize();
          if (Math.max(size.width, size.height) > 1600) capture = capture.resize(size.width >= size.height ? { width: 1600 } : { height: 1600 });
          const image = capture.getSize();
          const viewport = await this.dom(contents, { action: "viewport" }) as { width: number; height: number };
          screenshot = { dataUrl: `data:image/jpeg;base64,${capture.toJPEG(80).toString("base64")}`, ...image };
          view = { scaleX: viewport.width / image.width, scaleY: viewport.height / image.height, width: image.width, height: image.height };
        }
      } finally {
        release();
        contents.removeListener("did-start-navigation", onNavigation);
      }
      if (navigated || contents.isDestroyed() || contents.getURL() !== url || contents.isLoadingMainFrame()) throw new Error("The page changed during capture. Take another snapshot.");
      const current = this.targets().find(t => t.contents.id === contents.id);
      if (!current) throw new Error("The target tab closed during capture. Read fresh state and choose a targetId.");
      this.snapshots.set(ownSnapshot(contents.id), { id, url, expires: Date.now() + 120_000, sessionId });
      if (view) this.views.set(contents.id, { ...view, url, expires: Date.now() + 600_000, sessionId });
      return { targetId: contents.id, url, title: contents.getTitle(), active: current.active, ...page,
        ...(screenshot ? { screenshot, pointer: `mouse_* actions take x,y in this ${view!.width}x${view!.height} image's pixels and use your own cursor in this tab, without the user's mouse or window focus.` } : {}) };
    }
    if (POINTER_ACTIONS.has(args.action)) return this.pointer(contents, args, sessionId);
    const snapshot = this.snapshots.get(ownSnapshot(contents.id));
    if (!snapshot || snapshot.sessionId !== sessionId) throw new Error("Snapshot expired or not taken: actions consume the snapshot, so take a fresh snapshot of this target before acting.");
    // A missing snapshotId means "my latest snapshot". Each action consumes its snapshot, so this
    // can never reuse refs across an action; the URL and age checks below still apply.
    if (args.snapshotId === undefined || args.snapshotId === null || args.snapshotId === "") args = { ...args, snapshotId: snapshot.id };
    else if (snapshot.id !== args.snapshotId) throw new Error(`Snapshot expired: snapshotId does not match the latest snapshot of this target. Use "${snapshot.id}" or take a new snapshot.`);
    if (snapshot.url !== contents.getURL()) throw new Error("Snapshot expired: the page navigated since it was taken. Take another snapshot before acting.");
    if (snapshot.expires < Date.now()) throw new Error("Snapshot expired (older than 2 minutes). Take another snapshot before acting.");
    if (["click", "fill", "set_checked"].includes(args.action) && typeof args.ref !== "string") throw new Error("Choose a ref from the snapshot.");
    if (args.action === "set_checked" && typeof args.checked !== "boolean") throw new Error("Provide checked as true or false.");
    if (args.action === "fill" && (typeof args.text !== "string" || args.text.length > 10000)) throw new Error("Provide text up to 10,000 characters.");
    if (args.action === "scroll" && !["up", "down", "top", "bottom"].includes(String(args.direction))) throw new Error("Choose up, down, top, or bottom.");
    let outcome: Record<string, unknown> = {};
    if (args.action === "press") {
      if (!KEYS.has(String(args.key))) throw new Error("Unsupported key.");
      if (backgroundInput) {
        const code = String(args.key);
        const key = code === "Space" ? " " : code;
        const params = { key, code, windowsVirtualKeyCode: KEY_CODES[code] };
        this.dropSnapshots(contents.id);
        await this.browserInput(contents, [
          ["Input.dispatchKeyEvent", { ...params, type: "keyDown", ...(code === "Enter" ? { text: "\r" } : code === "Space" ? { text: " " } : {}) }],
          ["Input.dispatchKeyEvent", { ...params, type: "keyUp" }],
        ], args.ref ? () => this.dom(contents, { ...args, action: "focus" }) : undefined);
      } else {
        if (args.ref) await this.dom(contents, { ...args, action: "focus" });
        contents.sendInputEvent({ type: "keyDown", keyCode: args.key as string });
        contents.sendInputEvent({ type: "keyUp", keyCode: args.key as string });
      }
    } else {
      if (backgroundInput && args.action === "scroll") {
        const release = await this.options.tabs.prepareBreadboardUseInput(contents);
        try {
          outcome = await this.dom(contents, args);
          // Feeds load their next posts from the scroll event on a render frame.
          await waitForRevealFrame(contents, 1500);
        } finally { release(); }
      } else outcome = await this.dom(contents, args);
      if (args.action === "click" && outcome.mouseTarget) {
        this.dropSnapshots(contents.id);
        const { x, y } = outcome.mouseTarget as { x: number; y: number };
        if (backgroundInput) {
          await this.browserInput(contents, [
            ["Input.dispatchMouseEvent", { type: "mouseMoved", x, y }],
            ["Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }],
            ["Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }],
          ]);
        } else {
          contents.sendInputEvent({ type: "mouseMove", x, y });
          contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
          contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
        }
        outcome = {};
      } else if (args.action === "fill" && outcome.requiresTextInsertion === true) {
        // Consume before dispatch so an uncertain edit cannot reuse its refs.
        this.dropSnapshots(contents.id);
        if (backgroundInput) await this.browserInput(contents, [["Input.insertText", { text: args.text }]]);
        else await bounded(contents.insertText(args.text as string));
        outcome = {};
      }
    }
    this.dropSnapshots(contents.id);
    return { ...outcome, performed: true, targetId: contents.id, next: "Take a fresh snapshot to verify the result and any save error before reporting success." };
  }

  /** The agent's own mouse: CDP input addressed to this page only, with the
   * page-local cursor following every point. It never moves the system
   * pointer, raises the window, or selects the tab, so the user keeps working. */
  private async pointer(contents: WebContents, args: BreadboardUseArgs, sessionId: string): Promise<Record<string, unknown>> {
    const view = this.views.get(contents.id);
    if (!view || view.sessionId !== sessionId || view.url !== contents.getURL() || view.expires < Date.now()) {
      throw new Error("Take a screenshot of this target first; mouse coordinates are pixels in its latest screenshot.");
    }
    const point = (value: unknown, label: string) => {
      const pair = Array.isArray(value) ? value : [(value as { x?: unknown })?.x, (value as { y?: unknown })?.y];
      const x = Number(pair[0]), y = Number(pair[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > view.width || y > view.height) {
        throw new Error(`${label} must lie inside the ${view.width}x${view.height} screenshot.`);
      }
      return { x: Math.round(x * view.scaleX * 100) / 100, y: Math.round(y * view.scaleY * 100) / 100 };
    };
    const modifierList = args.modifiers === undefined ? [] : Array.isArray(args.modifiers) ? args.modifiers : [args.modifiers];
    let modifiers = 0;
    for (const name of modifierList) {
      const bit = Object.hasOwn(MODIFIERS, String(name)) ? MODIFIERS[String(name)] : undefined;
      if (bit === undefined) throw new Error("Modifiers are Alt, Control, Meta, or Shift.");
      modifiers |= bit;
    }
    const button = args.button === undefined ? "left" : String(args.button);
    if (!["left", "right", "middle"].includes(button)) throw new Error("Choose the left, right, or middle button.");
    const buttons = { left: 1, right: 2, middle: 4 }[button as "left" | "right" | "middle"];
    const cursor = (at: { x: number; y: number }, step = false) => () => this.dom(contents, { action: "cursor_move", ...at, step }).catch(() => undefined);
    const mouse = (type: string, at: { x: number; y: number }, extra: Record<string, unknown> = {}): InputStep =>
      ["Input.dispatchMouseEvent", { type, ...at, modifiers, ...extra }];
    const steps: InputStep[] = [];
    if (args.action === "type_text") {
      if (typeof args.text !== "string" || !args.text || args.text.length > 10000) throw new Error("Provide text up to 10,000 characters.");
      steps.push(["Input.insertText", { text: args.text }]);
    } else if (args.action === "mouse_move") {
      const at = point(args, "The point");
      steps.push(cursor(at), mouse("mouseMoved", at));
    } else if (args.action === "mouse_click") {
      const at = point(args, "The point");
      const clickCount = args.clickCount === undefined ? 1 : Number(args.clickCount);
      if (![1, 2, 3].includes(clickCount)) throw new Error("clickCount is 1, 2, or 3.");
      steps.push(cursor(at), mouse("mouseMoved", at));
      for (let count = 1; count <= clickCount; count++) {
        steps.push(mouse("mousePressed", at, { button, buttons, clickCount: count }), mouse("mouseReleased", at, { button, buttons: 0, clickCount: count }));
      }
    } else if (args.action === "mouse_wheel") {
      const at = point(args, "The point");
      const deltaX = Number(args.deltaX ?? 0), deltaY = Number(args.deltaY ?? 0);
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || (!deltaX && !deltaY) || Math.abs(deltaX) > 5000 || Math.abs(deltaY) > 5000) {
        throw new Error("Provide deltaX or deltaY in pixels, up to 5000.");
      }
      steps.push(cursor(at), mouse("mouseMoved", at), mouse("mouseWheel", at, { deltaX, deltaY }));
    } else {
      // A drag presses at the first point, travels through every waypoint in
      // small moves (apps such as drawing canvases ignore a single jump), and
      // releases at the last, like Playwright's mouse.down/move(steps)/up.
      if (!Array.isArray(args.path) || args.path.length < 2 || args.path.length > MAX_DRAG_POINTS) {
        throw new Error(`Provide path as 2 to ${MAX_DRAG_POINTS} [x, y] points.`);
      }
      const path = args.path.map((value, index) => point(value, `Path point ${index + 1}`));
      const start = path[0]!, end = path[path.length - 1]!;
      const segments = path.slice(1).map((to, index) => ({ from: path[index]!, to }));
      const lengths = segments.map(({ from, to }) => Math.hypot(to.x - from.x, to.y - from.y));
      const total = lengths.reduce((sum, length) => sum + length, 0);
      const stride = Math.max(6, total / MAX_DRAG_STEPS);
      const pause = () => new Promise(resolve => setTimeout(resolve, 4));
      steps.push(cursor(start), mouse("mouseMoved", start), pause,
        mouse("mousePressed", start, { button, buttons, clickCount: 1 }), pause);
      segments.forEach(({ from, to }, index) => {
        const count = Math.max(1, Math.ceil(lengths[index]! / stride));
        for (let step = 1; step <= count; step++) {
          const at = { x: from.x + ((to.x - from.x) * step) / count, y: from.y + ((to.y - from.y) * step) / count };
          steps.push(mouse("mouseMoved", at, { button, buttons }), cursor(at, true), pause);
        }
      });
      steps.push(mouse("mouseReleased", end, { button, buttons: 0, clickCount: 1 }));
    }
    const url = contents.getURL();
    await this.browserInput(contents, steps);
    // Ref snapshots no longer describe the page; the screenshot frame stays
    // usable for the next stroke unless the page navigated.
    this.dropSnapshots(contents.id);
    if (contents.isDestroyed() || contents.getURL() !== url) this.views.delete(contents.id);
    return { performed: true, targetId: contents.id, next: "Take a screenshot to verify the result before reporting success." };
  }

  private webUrl(value: unknown): string {
    if (typeof value !== "string" || value.length > 4096) throw new Error("Provide an http or https URL, or a search query.");
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Only http and https URLs without embedded credentials are supported.");
    return url.href;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(data));
    };
    const token = Buffer.from(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
    const secret = Buffer.from(this.token);
    if (req.method !== "POST" || (req.url !== "/breadboard-use" && req.url !== "/open-app") || req.headers.origin ||
      token.length !== secret.length || !timingSafeEqual(token, secret)) {
      send(403, { error: "Breadboard access denied." }); return;
    }
    if (req.url === "/open-app") { await this.handleOpenApp(req, send); return; }
    let acquired = false;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) { send(413, { error: "Request too large." }); return; }
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!body || typeof body.sessionId !== "string" || !body.sessionId || typeof body.args?.action !== "string") throw new Error("A session and action are required.");
      if (typeof body.runId !== "string" || !body.runId || body.runId.length > 256) throw new Error("A current run is required.");
      // Finalization can arrive while a page operation is awaiting Chromium.
      // It must revoke that run even then, without releasing another call's lock.
      if (body.args.action !== "release_run") {
        if (this.busy) { send(409, { error: "Another Breadboard action is running. Read fresh state and retry." }); return; }
        this.busy = true;
        acquired = true;
      }
      const base = this.options.dashboardUrl();
      const appTarget = base && this.targets().find(target => target.kind !== "browser" &&
        new URL(target.contents.getURL()).origin === new URL(base).origin);
      if (!Number.isInteger(body.userId) || body.userId <= 0 || !appTarget) {
        send(403, { error: "Sign into the Breadboard desktop app first." }); return;
      }
      // Check the desktop cookie session, not a model-supplied account. This
      // prevents a web-only account from controlling another user's desktop.
      const signedInId = await desktopSessionAccountId(base!, appTarget.contents.session);
      if (signedInId !== String(body.userId)) {
        send(403, { error: "The desktop app is signed into a different account." }); return;
      }
      const agent = typeof body.agent === "string" && body.agent.length <= 128 ? body.agent : "";
      send(200, await this.execute(body.args, body.sessionId, body.runId, agent));
    } catch (error) { send(400, { error: error instanceof Error ? error.message : "Breadboard action failed." }); }
    finally { if (acquired) this.busy = false; }
  }

  /** Launch an app from this process, outside Runtime V2's kill-on-close job. */
  private async handleOpenApp(req: http.IncomingMessage, send: (status: number, data: unknown) => void) {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) { send(413, { error: "Request too large." }); return; }
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!body || typeof body.target !== "string" || !body.target.trim()) throw new Error("A target is required.");
      const base = this.options.dashboardUrl();
      const appTarget = base && this.targets().find(target => target.kind !== "browser" &&
        new URL(target.contents.getURL()).origin === new URL(base).origin);
      if (!Number.isInteger(body.userId) || body.userId <= 0 || !appTarget) {
        send(403, { error: "Sign into the Breadboard desktop app first." }); return;
      }
      const signedInId = await desktopSessionAccountId(base!, appTarget.contents.session);
      if (signedInId !== String(body.userId)) {
        send(403, { error: "The desktop app is signed into a different account." }); return;
      }
      const args = Array.isArray(body.args) ? body.args.filter((value: unknown): value is string => typeof value === "string") : undefined;
      send(200, await openApp({ target: body.target, args, cwd: typeof body.cwd === "string" ? body.cwd : undefined }));
    } catch (error) { send(400, { error: error instanceof Error ? error.message : "The app could not be opened." }); }
  }
}
