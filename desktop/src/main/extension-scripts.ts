import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Extension, IpcMainInvokeEvent, WebContents } from "electron";
import type { ExtensionTabs } from "./extension-tabs";
import { extensionPageUrl, hasPermission } from "./extension-policy";

const maxSource = 8 * 1024 * 1024;
type Reply = { value?: unknown; error?: string };
type Job = { owner: string; page: WebContents; complete(reply: Reply): void };
interface World {
  extension: Extension;
  page: WebContents;
  origin: string;
  number: number;
  key: string;
}

function readSources(extension: Extension, files: unknown, css: boolean) {
  if (!Array.isArray(files) || !files.length || files.length > 100) throw new Error("Invalid extension files.");
  const root = fs.realpathSync(extension.path);
  let total = 0;
  return files.map(input => {
    const url = new URL(extensionPageUrl(extension.id, input));
    const filename = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (/[\\:\0]/.test(filename) || !(css ? /\.css$/i : /\.m?js$/i).test(filename)) throw new Error("Invalid extension filename.");
    const file = fs.realpathSync(path.resolve(root, filename));
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
      throw new Error("Extension script must be in its package.");
    }
    const stat = fs.statSync(file);
    if (!stat.isFile() || (total += stat.size) > maxSource) throw new Error("Invalid extension script size.");
    return { code: fs.readFileSync(file, "utf8"), url: url.href };
  });
}

/** Chromium handles declared host permissions directly. A toolbar click in
 * Electron does not grant Chromium's activeTab token. For these short-lived
 * grants, run only in the approved web guest, in a distinct world per extension.
 * A site never gets an IPC API, a file path or a way to choose the target. */
export class ExtensionScripts {
  private nextWorld = 10_000;
  private readonly worlds = new Map<WebContents, Map<string, World>>();
  private readonly requests = new Map<string, Job>();
  private readonly answers = new Map<string, Job>();

  constructor(
    private readonly tabs: ExtensionTabs,
    private readonly dispatch: (extension: Extension, args: unknown[]) => Promise<boolean>,
    private readonly storage: (extension: Extension, method: string, args: unknown[]) => unknown,
  ) {}

  private allowed(extension: Extension, page: WebContents) {
    const tab = this.tabs.all().find(tab => tab.page === page);
    if (!tab || !hasPermission(extension, "scripting") || !this.tabs.hasTemporaryAccess(extension, tab)) {
      throw new Error("The extension does not have access to this page.");
    }
    return tab;
  }

  private context(extension: Extension, page: WebContents) {
    let worlds = this.worlds.get(page);
    if (!worlds) {
      this.worlds.set(page, worlds = new Map());
      const reset = () => {
        this.worlds.get(page)?.clear();
        for (const jobs of [this.requests, this.answers]) for (const job of jobs.values()) {
          if (job.page === page) job.complete({ error: "The page changed." });
        }
      };
      page.on("did-navigate", reset);
      page.on("render-process-gone", reset);
      page.once("destroyed", () => { reset(); this.worlds.delete(page); });
    }
    let current = worlds.get(extension.id);
    if (!current) {
      if (this.nextWorld >= 1_000_000) throw new Error("Too many script contexts.");
      current = { extension, page, key: randomUUID(), number: this.nextWorld++, origin: new URL(page.getURL()).origin };
      worlds.set(extension.id, current);
    }
    return current;
  }

  forget(extensionId: string) {
    for (const worlds of this.worlds.values()) worlds.delete(extensionId);
    for (const jobs of [this.requests, this.answers]) for (const job of jobs.values()) {
      if (job.owner === extensionId) job.complete({ error: "Extension unloaded." });
    }
  }

  private pending(jobs: Map<string, Job>, context: World, send: (id: string) => void | Promise<void>) {
    if (jobs.size >= 128) throw new Error("Too many pending extension messages.");
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const complete = (result: Reply) => {
        if (!jobs.delete(id)) return;
        clearTimeout(timeout);
        if (result?.error) { reject(new Error(String(result.error))); return; }
        try {
          this.allowed(context.extension, context.page);
          resolve(result?.value);
        } catch (error) { reject(error); }
      };
      const timeout = setTimeout(() => complete({ error: "Extension message timed out." }), 30_000);
      timeout.unref();
      jobs.set(id, { page: context.page, owner: context.extension.id, complete });
      try { void Promise.resolve(send(id)).catch(() => complete({ error: "Extension message failed." })); }
      catch { complete({ error: "Extension message failed." }); }
    });
  }

  // This is the entire surface exposed to temporary content scripts. Each
  // request must match an existing, still-authorized main-frame capability.
  content(event: IpcMainInvokeEvent, key: string, operation: string, args: any[]) {
    const page = event.sender;
    if (!event.senderFrame || page.isDestroyed() || event.senderFrame !== page.mainFrame) throw new Error("Invalid script frame.");
    const context = [...(this.worlds.get(page)?.values() ?? [])].find(item => item.key === key);
    if (!context || event.senderFrame.origin !== context.origin || !Array.isArray(args)) throw new Error("Unknown script context.");
    const { extension } = context;
    const tab = this.allowed(extension, page);
    if (operation === "complete") {
      const job = this.requests.get(args[0]);
      if (job?.page === page && job.owner === extension.id) job.complete(args[1]);
      return;
    }
    if (operation === "runtime.sendMessage") {
      const sender = { id: extension.id, tab: this.tabs.describe(extension, tab), url: tab.url, origin: context.origin, frameId: 0 };
      return this.pending(this.answers, context, async requestId => {
        if (!await this.dispatch(extension, [args[0], sender, requestId])) {
          this.answers.get(requestId)?.complete({ error: "Could not establish connection. Receiving end does not exist." });
        }
      });
    }
    if (typeof operation === "string" && operation.startsWith("storage.sync.")) return this.storage(extension, operation, args);
    throw new Error("Unknown script operation.");
  }

  answer(extension: Extension, [id, reply]: any[]) {
    const job = this.answers.get(id);
    if (job?.owner === extension.id) job.complete(reply);
  }

  async invoke(extension: Extension, method: string, args: any[], activationFrame?: string) {
    const [details, message, options] = args;
    const messaging = method === "tabs.sendMessage";
    const target = messaging ? { ...options, tabId: details } : details?.target;
    const tab = this.tabs.tab(target?.tabId);
    const { page } = this.allowed(extension, tab.page);
    if (target.documentId || target.documentIds || (target.frameId != null && target.frameId !== 0) ||
        (target.frameIds !== undefined && (target.frameIds.length !== 1 || target.frameIds[0] !== 0))) {
      throw new Error("Temporary grants apply to the top frame.");
    }
    const data: Record<string, unknown> = {};
    if (messaging) {
      if (!this.worlds.get(page)?.has(extension.id)) throw new Error("Could not establish connection. Receiving end does not exist.");
      data.message = message;
    } else {
      const css = method === "scripting.insertCSS" || method === "scripting.removeCSS";
      if ((details.files !== undefined) === (details[css ? "css" : "source"] !== undefined)) throw new Error("Expected one script source.");
      if (details.world !== undefined && !["MAIN", "ISOLATED"].includes(details.world)) throw new Error("Invalid execution world.");
      if (details.files !== undefined) data.sources = readSources(extension, details.files, css);
      else {
        const input = css ? details.css : details.source;
        if (typeof input !== "string" || input.length > maxSource || (!css && details.args !== undefined && !Array.isArray(details.args))) {
          throw new Error("Invalid extension script.");
        }
        const code = css ? input : "(" + input + ")(..." + JSON.stringify(details.args ?? []) + ")";
        data.sources = [{ code }];
      }
      data.main = !css && details.world === "MAIN";
      data.user = css && details.origin === "USER";
    }
    const context = this.context(extension, page);
    const value = await this.pending(this.requests, context, requestId => {
      page.mainFrame.send("breadboard:extension-script", {
        requestId, method, ...data, id: extension.id, manifest: extension.manifest,
        activationFrame: tab.active && page.mainFrame.frameToken === activationFrame ? activationFrame : undefined,
        world: context.number, key: context.key, url: tab.url,
      });
    });
    return method === "scripting.executeScript" ? [{ frameId: 0, result: value }] : value;
  }
}
