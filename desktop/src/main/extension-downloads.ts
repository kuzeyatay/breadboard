import * as fs from "node:fs";
import * as path from "node:path";
import { app, shell, webContents, type DownloadItem, type Extension, type MessageBoxOptions, type Session, type WebContents, type WebFrameMain } from "electron";
import { extensionLabel } from "./extension-permissions";
import { hasPermission } from "./extension-policy";
import { isBrowserPdfHandoff } from "./browser-web-pdf";
import type { BrowserDownloads } from "./browser-downloads";
import { relativeDownloadName, suggestDownload } from "./download-settings";

interface Pending {
  extension: Extension;
  source?: WebContents;
  url: string;
  filename?: string;
  prompt: boolean;
  finish(id?: number): void;
}

interface DownloadActions {
  directory(): string;
  openPdf(file: string): Promise<boolean>;
  confirm(prompt: MessageBoxOptions): Promise<boolean>;
}

interface Entry {
  id: number;
  url: string;
  finalUrl: string;
  filename: string;
  startTime: string;
  endTime?: string;
  mime: string;
  state: "in_progress" | "complete" | "interrupted";
  error?: string;
  paused: boolean;
  canResume: boolean;
  bytesReceived: number;
  totalBytes: number;
  fileSize: number;
  exists: boolean;
  byExtensionId?: string;
  byExtensionName?: string;
  incognito: false;
}

function searchable(entry: Entry, query: Record<string, unknown>): boolean {
  for (const key of ["id", "url", "finalUrl", "filename", "state", "paused", "exists", "mime", "error", "totalBytes"] as const) {
    if (query[key] !== undefined && entry[key] !== query[key]) return false;
  }
  if (typeof query.startedAfter === "string" && entry.startTime <= query.startedAfter) return false;
  if (typeof query.startedBefore === "string" && entry.startTime >= query.startedBefore) return false;
  if (typeof query.endedAfter === "string" && (!entry.endTime || entry.endTime <= query.endedAfter)) return false;
  if (typeof query.endedBefore === "string" && (!entry.endTime || entry.endTime >= query.endedBefore)) return false;
  if (typeof query.totalBytesGreater === "number" && entry.totalBytes <= query.totalBytesGreater) return false;
  if (typeof query.totalBytesLess === "number" && entry.totalBytes >= query.totalBytesLess) return false;
  const text = (entry.filename + " " + entry.url + " " + entry.finalUrl).toLowerCase();
  return !Array.isArray(query.query) || query.query.every(term =>
    typeof term === "string" && (term.startsWith("-") ? !text.includes(term.slice(1).toLowerCase()) : text.includes(term.toLowerCase())));
}

/** Chrome IDs index only downloads in the regular web session. The product
 * session, PDF viewer's intermediate files and private tabs are out of scope. */
export class ExtensionDownloads {
  private nextId = 1;
  private readonly pending = new Set<Pending>();
  private readonly requests = new WeakMap<DownloadItem, Pending>();
  private readonly history = new Map<number, Entry>();
  private readonly browserIds = new Map<number, string>();
  private readonly live = new Map<number, DownloadItem>();

  constructor(
    private readonly session: Session,
    private readonly emit: (name: string, value: unknown) => void,
    isTab: (contents: WebContents) => boolean,
    private readonly downloads?: BrowserDownloads,
  ) {
    downloads?.onRemoved(ids => {
      for (const [id, browserId] of this.browserIds) {
        if (!ids.has(browserId)) continue;
        this.browserIds.delete(id);
        this.history.delete(id);
        this.emit("downloads.onErased", id);
      }
    });
    // A blob belongs to its creating extension document. Ordinary URL
    // downloads use the session, never a site navigating to the same URL.
    session.prependListener("will-download", (_event, item: DownloadItem, contents?: WebContents) => {
      if (!this.pending.size) return;
      const url = item.getURLChain()[0] ?? item.getURL();
      const request = [...this.pending].find(entry => entry.url === url &&
        (entry.source ? entry.source === contents : !contents && !item.getInitiatorOrigin()));
      if (!request) return;
      this.pending.delete(request);
      this.requests.set(item, request);
      suggestDownload(item, request.filename, request.prompt);
    });
    session.on("will-download", (_event, item, contents) => {
      const request = this.requests.get(item);
      if (!request && (!contents || !isTab(contents) || isBrowserPdfHandoff(item))) return;
      const id = this.nextId++;
      const entry: Entry = {
        id, url: item.getURLChain()[0] ?? item.getURL(), finalUrl: item.getURL(),
        filename: item.getSavePath() || item.getFilename(), mime: item.getMimeType(), incognito: false,
        state: "in_progress", startTime: new Date(item.getStartTime() * 1000).toISOString(),
        paused: false, canResume: false, bytesReceived: item.getReceivedBytes(), totalBytes: item.getTotalBytes(),
        fileSize: -1, exists: false,
        ...(request && { byExtensionId: request.extension.id, byExtensionName: request.extension.name }),
      };
      this.history.set(id, entry);
      const browserId = downloads?.idFor(item);
      if (browserId) this.browserIds.set(id, browserId);
      this.live.set(id, item);
      request?.finish(id);
      this.emit("downloads.onCreated", { ...entry });
      const update = (done?: string) => {
        const previous = { ...entry };
        entry.paused = !done && item.isPaused();
        entry.canResume = !done && item.canResume();
        entry.bytesReceived = item.getReceivedBytes();
        entry.totalBytes = item.getTotalBytes();
        entry.filename = item.getSavePath() || item.getFilename();
        if (done) {
          this.live.delete(id);
          entry.endTime = new Date().toISOString();
          entry.state = done === "completed" ? "complete" : "interrupted";
          entry.exists = done === "completed";
          if (entry.exists) entry.fileSize = entry.bytesReceived;
          else entry.error = done === "cancelled" ? "USER_CANCELED" : "NETWORK_FAILED";
          if (this.history.size > 1000) {
            for (const key of this.history.keys()) if (!this.live.has(key)) {
              this.history.delete(key);
              this.browserIds.delete(key);
              break;
            }
          }
        }
        const changes: Record<string, unknown> = {};
        for (const key of ["state", "endTime", "paused", "canResume", "exists", "filename", "fileSize", "error", "totalBytes"] as const) {
          if (entry[key] !== previous[key]) changes[key] = { previous: previous[key], current: entry[key] };
        }
        if (Object.keys(changes).length) this.emit("downloads.onChanged", { id, ...changes });
      };
      item.on("updated", () => update());
      item.once("done", (_e, state) => update(state));
    });
  }

  private download(extension: Extension, options: Record<string, unknown>, frame?: WebFrameMain): Promise<number> {
    if (typeof options.url !== "string" || options.url.length > 8 * 1024 * 1024) throw new Error("Invalid download URL.");
    const url = new URL(options.url);
    let source: WebContents | undefined;
    if (url.protocol === "blob:") {
      if (!frame || !url.href.startsWith("blob:chrome-extension://" + extension.id + "/")) throw new Error("Invalid download URL.");
      source = webContents.fromFrame(frame);
      if (!source || source.session !== this.session || source.mainFrame !== frame) throw new Error("Invalid download source.");
    } else if (!["http:", "https:", "data:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid download URL.");
    if (options.body !== undefined || (options.method && options.method !== "GET") || options.headers) throw new Error("Only ordinary GET downloads are available.");
    if (this.pending.size >= 64) throw new Error("Too many pending downloads.");
    const filename = relativeDownloadName(options.filename);
    return new Promise((resolve, reject) => {
      const request: Pending = {
        extension, source, url: url.href, filename,
        prompt: options.saveAs === true || options.conflictAction === "prompt" || options.conflictAction === "overwrite",
        finish: id => {
          clearTimeout(timer);
          this.pending.delete(request);
          if (id === undefined) reject(new Error("Download failed to start."));
          else resolve(id);
        },
      };
      const timer = setTimeout(() => request.finish(), 30_000);
      timer.unref();
      this.pending.add(request);
      try { (source ?? this.session).downloadURL(request.url); }
      catch { request.finish(); }
    });
  }

  async invoke(extension: Extension, method: string, [value, options]: any[], actions: DownloadActions, frame?: WebFrameMain) {
    const details = value && typeof value === "object" ? value as Record<string, unknown> : {};
    if (method === "download") return this.download(extension, details, frame);
    const authorize = async (action: string, info: string) => {
      if (!await actions.confirm({
        type: "question", title: "Downloads", message: "Let " + extensionLabel(extension) + " " + action + "?",
        detail: info.replace(/[\x00-\x1f\u007f\u202a-\u202e\u2066-\u2069]/g, " ") + "\n\nExtension ID " + extension.id,
        buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
      }) || !hasPermission(extension, "downloads")) throw new Error("Download action denied.");
    };
    if (method === "showDefaultFolder") {
      const directory = actions.directory();
      await authorize("show the downloads folder", directory);
      if (!fs.statSync(directory).isDirectory()) throw new Error("Downloads folder unavailable.");
      const error = await shell.openPath(directory);
      if (error) throw new Error("Could not open the downloads folder.");
      return;
    }
    if (method === "search" || method === "erase") {
      if (details.urlRegex !== undefined || details.filenameRegex !== undefined || details.finalUrlRegex !== undefined) {
        throw new Error("Regular expression download searches are unavailable.");
      }
      const results = [...this.history.values()].reverse().filter(item => searchable(item, details));
      const limit = typeof details.limit === "number" && details.limit >= 0 ? details.limit || results.length : 1000;
      if (Array.isArray(details.orderBy) && details.orderBy[0] === "startTime") results.reverse();
      const selected = results.slice(0, limit);
      if (method === "search") return selected.map(entry => ({ ...entry }));
      if (Object.keys(details).some(key => !["id", "url", "finalUrl", "filename", "state", "paused", "exists", "mime", "error",
          "totalBytes", "startedAfter", "startedBefore", "endedAfter", "endedBefore", "totalBytesGreater", "totalBytesLess",
          "query", "limit"].includes(key))) throw new Error("Unsupported download filter.");
      const matches = selected.filter(item => this.browserIds.has(item.id) && !this.live.has(item.id));
      const erased: number[] = [];
      if (!matches.length) return erased;
      await authorize("remove " + matches.length + " entries from download history", "The files will stay on disk.");
      for (const match of matches) {
        const id = this.browserIds.get(match.id);
        if (id && (await this.downloads?.command({ type: "remove", id }))?.ok) erased.push(match.id);
      }
      return erased;
    }
    const entry = typeof value === "number" && this.history.get(value);
    if (!entry) throw new Error("Unknown download.");
    if (method === "getFileIcon" || method === "show" || method === "open") {
      const id = this.browserIds.get(entry.id);
      if (!id || !entry.exists || !path.isAbsolute(entry.filename)) throw new Error("Downloaded file unavailable.");
      if (method === "getFileIcon") {
        const size = options?.size ?? 32;
        if (size !== 16 && size !== 32) throw new Error("Expected a 16 or 32 pixel file icon.");
        const image = await app.getFileIcon(entry.filename, { size: size === 16 ? "small" : "normal" });
        return image.resize({ width: size, height: size }).toDataURL();
      }
      // Never pass an extension-supplied path to the OS or start a helper
      // program. Open only PDFs in Breadboard's existing document viewer.
      if (method === "open" && (!hasPermission(extension, "downloads.open") || !/\.pdf$/i.test(entry.filename))) {
        throw new Error("Opening a PDF requires downloads.open permission.");
      }
      await authorize(method === "open" ? "open this PDF in Breadboard" : "show this download in its folder", path.basename(entry.filename));
      if (this.browserIds.get(entry.id) !== id || (method === "open" && !hasPermission(extension, "downloads.open"))) {
        throw new Error("Download action no longer available.");
      }
      const result = await this.downloads?.command({ type: method, id }, actions.openPdf);
      if (!result?.ok) throw new Error(result?.error ?? "Download unavailable.");
      return;
    }
    const item = this.live.get(entry.id);
    if (!item) throw new Error("Download is no longer active.");
    if (method === "pause") return item.pause();
    if (method === "resume") return item.resume();
    if (method === "cancel") return item.cancel();
    throw new Error("Unknown download operation.");
  }
}
