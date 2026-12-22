import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { DownloadItem, Session } from "electron";
import type { BrowserDownload, BrowserDownloadCommand, BrowserDownloadsSnapshot, BrowserDownloadsView } from "../shared/ipc-contract";
import { atomicWriteFile } from "./runtime-config";
import { isBrowserPdfHandoff } from "./browser-web-pdf";

export const BROWSER_DOWNLOADS_FILE = "browser-downloads.json";

interface FileActions {
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

function isDownload(value: unknown): value is BrowserDownload {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === "string" && item.id.length > 0 && item.id.length <= 100 &&
    typeof item.filename === "string" && typeof item.url === "string" &&
    typeof item.savePath === "string" && (!item.savePath || path.isAbsolute(item.savePath)) &&
    typeof item.active === "boolean" &&
    (item.isPdf === undefined || typeof item.isPdf === "boolean") &&
    (item.error === undefined || (typeof item.error === "string" && item.error.length <= 2_048)) &&
    (item.autoOpen === undefined || typeof item.autoOpen === "boolean") &&
    (item.progress === undefined || (typeof item.progress === "object" && item.progress !== null &&
      Number.isSafeInteger((item.progress as { completed: number }).completed) &&
      Number.isSafeInteger((item.progress as { total: number }).total) &&
      (item.progress as { completed: number }).completed >= 0 &&
      (item.progress as { total: number }).total >= (item.progress as { completed: number }).completed)) &&
    ["progressing", "completed", "cancelled", "interrupted"].includes(String(item.state)) &&
    [item.startedAt, item.receivedBytes, item.totalBytes].every(value =>
      typeof value === "number" && Number.isFinite(value) && value >= 0);
}

/** One durable download collection for the built-in browser's Chromium profile. */
export class BrowserDownloads {
  private items: BrowserDownload[] = [];
  private readonly arrivals = new WeakMap<BrowserDownload, number>();
  private sequence = 0;
  private readonly live = new Map<string, DownloadItem>();
  private readonly removalListeners = new Set<(ids: ReadonlySet<string>) => void>();
  private readonly nativeCancels = new Map<string, () => void>();
  private readonly sessions = new Set<Session>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writable = true;
  private error: string | null = null;
  private quitting = false;

  constructor(
    private readonly configDir: string,
    private readonly files: FileActions,
    private readonly log: (message: string) => void = () => {},
  ) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(configDir, BROWSER_DOWNLOADS_FILE), "utf8"));
      if (saved?.version !== 1 || !Array.isArray(saved.items) || !saved.items.every(isDownload) ||
          new Set(saved.items.map((item: BrowserDownload) => item.id)).size !== saved.items.length) {
        throw new Error("Invalid downloads file");
      }
      this.items = saved.items.map((item: BrowserDownload) => ({
        ...item, active: false,
        state: item.active || item.state === "progressing" ? "interrupted" : item.state,
      }));
      if (saved.items.some((item: BrowserDownload) => item.active || item.state === "progressing")) this.flush();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // Keep an unreadable file intact rather than replacing the user's history.
      this.writable = false;
      this.error = "Couldn’t load saved downloads. New downloads may not be saved.";
      this.log(`Could not read browser downloads: ${String(error)}`);
    }
  }

  snapshot(view?: BrowserDownloadsView): BrowserDownloadsSnapshot {
    if (view === "toolbar") {
      let progressing = 0;
      let autoOpenSequence = 0;
      for (const item of this.items) {
        if (item.active && item.state === "progressing") progressing++;
        if (!autoOpenSequence) autoOpenSequence = this.arrivals.get(item) ?? 0;
      }
      return { items: [], error: this.error, activity: { progressing, autoOpenSequence } };
    }
    const items = view === "popover"
      ? [...this.items].sort((a, b) => Number(b.active) - Number(a.active) || b.startedAt - a.startedAt).slice(0, 5)
      : this.items;
    return { items: items.map(item => ({ ...item })), error: this.error };
  }

  private add(item: BrowserDownload): void {
    this.items.unshift(item);
    // Restored files and transfers with their own UI must never open the card.
    if (item.autoOpen !== false) this.arrivals.set(item, ++this.sequence);
  }

  /** Link a regular-session download to its durable entry without exposing
   * unrelated paths from the product's shared download list. */
  idFor(item: DownloadItem): string | undefined {
    for (const [id, current] of this.live) if (current === item) return id;
  }

  onRemoved(listener: (ids: ReadonlySet<string>) => void) {
    this.removalListeners.add(listener);
    return () => this.removalListeners.delete(listener);
  }

  recordSavedPdf(savePath: string, url: string): void {
    const size = fs.statSync(savePath).size;
    this.add({
      id: randomUUID(), filename: path.basename(savePath), url, savePath, isPdf: true,
      startedAt: Date.now(), receivedBytes: size, totalBytes: size,
      state: "completed", active: false,
    });
    this.flush();
  }

  /** Native stream downloads share the same history, cancellation and file actions. */
  startNative(filename: string, url: string, cancel: () => void): {
    id: string;
    rename: (filename: string) => void;
    progress: (bytes: number, completed: number, total: number) => void;
    finish: (state: "completed" | "cancelled" | "interrupted", savePath?: string, error?: string) => void;
  } {
    const entry: BrowserDownload = { id: randomUUID(), filename, url, savePath: "", startedAt: Date.now(),
      receivedBytes: 0, totalBytes: 0, state: "progressing", active: true, autoOpen: false };
    this.add(entry);
    this.nativeCancels.set(entry.id, cancel);
    this.flush();
    return {
      id: entry.id,
      rename: filename => { entry.filename = filename; },
      progress: (bytes, completed, total) => {
        if (this.quitting || !entry.active) return;
        entry.receivedBytes = bytes;
        entry.progress = { completed, total };
        if (!this.timer) { this.timer = setTimeout(() => this.flush(), 1_000); this.timer.unref(); }
      },
      finish: (state, savePath = "", error) => {
        this.nativeCancels.delete(entry.id);
        if (this.quitting) return;
        entry.active = false;
        entry.state = state;
        entry.savePath = savePath;
        entry.error = error;
        if (savePath) entry.filename = path.basename(savePath);
        if (state === "completed") entry.totalBytes = entry.receivedBytes;
        delete entry.progress;
        this.flush();
      },
    };
  }

  flush(): boolean {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.writable) return false;
    try {
      atomicWriteFile(path.join(this.configDir, BROWSER_DOWNLOADS_FILE), JSON.stringify({ version: 1, items: this.items }));
      this.error = null;
      return true;
    } catch (error) {
      this.error = "Couldn’t save the download list. Check available disk space.";
      this.log(`Could not save browser downloads: ${String(error)}`);
      return false;
    }
  }

  attach(browserSession: Session): void {
    if (this.sessions.has(browserSession)) return;
    this.sessions.add(browserSession);
    browserSession.on("will-download", (_event, item) => {
      if (this.quitting || isBrowserPdfHandoff(item)) return;
      try {
        this.track(item);
      } catch {
        this.log("A download closed before its metadata could be recorded.");
      }
    });
  }

  prepareForQuit(): void {
    if (this.quitting) return;
    this.quitting = true;
    for (const cancel of this.nativeCancels.values()) {
      try { cancel(); } catch { this.log("A native download could not be cancelled during shutdown."); }
    }
    this.nativeCancels.clear();
    for (const entry of this.items) {
      if (!entry.active) continue;
      entry.active = false;
      entry.state = "interrupted";
    }
    this.flush();
  }

  private track(item: DownloadItem): void {
    const id = randomUUID();
    const entry: BrowserDownload = {
      id, filename: path.basename(item.getSavePath()) || item.getFilename(), url: item.getURL(), savePath: item.getSavePath(),
      startedAt: Date.now(), receivedBytes: item.getReceivedBytes(), totalBytes: Math.max(0, item.getTotalBytes()),
      state: "progressing", active: true,
    };
    if (/^application\/(?:x-)?pdf$/i.test(item.getMimeType())) entry.isPdf = true;
    const update = (state: BrowserDownload["state"], done: boolean) => {
      // Chromium cancels downloads while the app tears down. Preserve the
      // distinction between a restart and the person's explicit Cancel action.
      if (this.quitting || !entry.active) return;
      entry.state = state;
      entry.active = !done;
      try {
        entry.savePath = item.getSavePath();
        entry.filename = path.basename(entry.savePath) || item.getFilename();
        entry.receivedBytes = item.getReceivedBytes();
        entry.totalBytes = Math.max(0, item.getTotalBytes());
      } catch { /* A disposed item can still deliver its final state. */ }
      if (done) {
        this.live.delete(id);
        this.flush();
      } else if (!this.timer) {
        // Keep progress live in memory; bound disk writes during large downloads.
        this.timer = setTimeout(() => this.flush(), 1_000);
        this.timer.unref();
      }
    };
    item.on("updated", (_event, state) => update(state, false));
    item.once("done", (_event, state) => update(state, true));
    this.live.set(id, item);
    this.add(entry);
    this.flush();
  }

  async command(command: BrowserDownloadCommand, openPdf?: (file: string) => Promise<boolean>): Promise<{ ok: boolean; error?: string }> {
    try {
      if (command.type === "clear" || command.type === "remove") {
        const previous = this.items;
        this.items = previous.filter(item => item.active || (command.type === "remove" && item.id !== command.id));
        if (!this.flush()) {
          this.items = previous;
          return { ok: false, error: this.error ?? "Couldn’t update downloads." };
        }
        const removed = new Set(previous.filter(item => !item.active && (command.type === "clear" || command.id === item.id)).map(item => item.id));
        if (removed.size) for (const listener of this.removalListeners) listener(removed);
        return { ok: true };
      }
      const entry = this.items.find(item => item.id === command.id);
      if (!entry) return { ok: false, error: "This download is no longer in the list." };
      if (command.type === "cancel") {
        const cancelNative = this.nativeCancels.get(entry.id);
        if (cancelNative) { cancelNative(); return { ok: true }; }
        const item = this.live.get(entry.id);
        if (!item) return { ok: false, error: "This download has already stopped." };
        item.cancel();
        return { ok: true };
      }
      if (command.type === "open" && entry.state !== "completed") {
        return { ok: false, error: "This download hasn’t completed." };
      }
      // Accept only IDs from the renderer; paths always come from Electron's
      // download record. Removing history never removes the downloaded file.
      if (!entry.savePath || !fs.existsSync(entry.savePath) || !fs.statSync(entry.savePath).isFile()) {
        return { ok: false, error: "This file was moved or deleted." };
      }
      if (command.type === "show") this.files.showItemInFolder(entry.savePath);
      else if (entry.isPdf || /\.pdf$/i.test(entry.savePath)) {
        try {
          if (await openPdf?.(entry.savePath)) return { ok: true };
        } catch (error) {
          this.log(`Could not open downloaded PDF: ${String(error)}`);
        }
        return { ok: false, error: "Couldn’t open this PDF in Breadboard. Try again or show it in its folder." };
      } else {
        const error = await this.files.openPath(entry.savePath);
        if (error) return { ok: false, error: "Couldn’t open this file. Try showing it in its folder." };
      }
      return { ok: true };
    } catch (error) {
      this.log(`Browser download action failed: ${String(error)}`);
      return { ok: false, error: "Couldn’t update this download. Try again." };
    }
  }
}
