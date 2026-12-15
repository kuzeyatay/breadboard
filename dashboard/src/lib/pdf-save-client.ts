import { gardenBusyRetryDelay } from "./pdf-save-retry.ts";

// Blob snapshots the exact range of a fixed, unshared view.
export function pdfBodyView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const { buffer, byteOffset, byteLength } = bytes;
  return buffer instanceof ArrayBuffer && !buffer.resizable
    ? new Uint8Array(buffer, byteOffset, byteLength)
    : new Uint8Array(bytes);
}

export function pdfBlob(bytes: Uint8Array): Blob {
  return new Blob([pdfBodyView(bytes)], { type: "application/pdf" });
}

export type PdfSaveSnapshot = {
  state: "saved" | "saving" | "error";
  error: string;
  savedAt: string;
};

type SaveJob = {
  capture: (() => Promise<Uint8Array>) | null;
  bytes: Promise<Uint8Array> | null;
};
const queues = new Map<string, PdfSaveQueue>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

export function subscribePdfSaves(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function pendingPdfSaves() {
  return [...queues.values()].filter(queue => queue.snapshot.state !== "saved");
}

export function pdfSaveQueue(url: string, title = "PDF", revision?: number) {
  let queue = queues.get(url);
  if (!queue) {
    queue = new PdfSaveQueue(url, title);
    queues.set(url, queue);
  }
  if (revision !== undefined) queue.seedRevision(revision);
  return queue;
}

/** Owns uploads and retries for the lifetime of the app, independent of routes. */
export class PdfSaveQueue {
  private revision: number | undefined;
  seedRevision(revision: number) {
    if (!this.jobs.length && !this.running) this.revision = revision;
  }
  snapshot: PdfSaveSnapshot = { state: "saved", error: "", savedAt: "" };
  private jobs: SaveJob[] = [];
  private failedCaptures = new Set<SaveJob>();
  private running: Promise<boolean> | null = null;
  private listeners = new Set<(snapshot: PdfSaveSnapshot) => void>();
  private idleListeners = new Set<() => void>();
  readonly url: string;
  readonly title: string;
  private request: typeof fetch;

  constructor(url: string, title: string, request: typeof fetch = (...args) => fetch(...args)) {
    this.url = url;
    this.title = title;
    this.request = request;
  }

  subscribe(listener: (snapshot: PdfSaveSnapshot) => void) {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => { this.listeners.delete(listener); };
  }

  private update(snapshot: PdfSaveSnapshot) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener(snapshot);
    notify();
  }

  private capture(job: SaveJob) {
    if (job.bytes && !this.failedCaptures.has(job)) return job.bytes;
    if (!job.capture) throw new Error("Missing PDF capture for an unsaved edit.");
    this.failedCaptures.delete(job);
    // PDF.js snapshots annotation storage synchronously here, before teardown.
    try { job.bytes = job.capture(); }
    catch (error) { job.bytes = Promise.reject(error); }
    // Upload retries need only the bytes. Keep the document closure for a
    // serialization retry only if PDF.js failed to produce those bytes.
    void job.bytes.then(() => { job.capture = null; }, () => { this.failedCaptures.add(job); });
    return job.bytes;
  }

  enqueue(capture: () => Promise<Uint8Array>) {
    const job: SaveJob = { capture, bytes: null };
    this.capture(job);
    this.jobs.push(job);
    return this.flush();
  }

  /** Reopening a PDF uses its latest queued bytes, even while the server is busy. */
  pendingBytes(): Promise<Uint8Array> | null {
    const job = this.jobs.at(-1);
    if (!job) return null;
    // PDF.js transfers the input buffer to its worker; keep our upload intact.
    return this.capture(job).then(bytes => bytes.slice());
  }

  whenIdle(): Promise<void> {
    if (!this.jobs.length) return Promise.resolve();
    return new Promise(resolve => { this.idleListeners.add(resolve); });
  }

  flush(): Promise<boolean> {
    if (this.running) return this.running;
    if (!this.jobs.length) return Promise.resolve(true);
    // An earlier offline upload must not prevent a later document from
    // finishing its snapshot. The writes themselves still run in order.
    for (const job of this.failedCaptures) this.capture(job);
    this.running = this.upload().finally(() => { this.running = null; });
    return this.running;
  }

  private async upload(): Promise<boolean> {
    this.update({ ...this.snapshot, state: "saving", error: "" });
    while (this.jobs.length) {
      const job = this.jobs[0];
      try {
        const bytes = await (job.bytes ?? this.capture(job));
        const response = await this.request(this.url, {
          method: "PUT",
          headers: { "Content-Type": "application/pdf", ...(this.revision === undefined ? {} : { "x-file-revision": String(this.revision) }) },
          body: pdfBlob(bytes),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          const retryAfterMs = gardenBusyRetryDelay(body, response.status);
          if (retryAfterMs !== null) {
            await new Promise(resolve => setTimeout(resolve, retryAfterMs));
            continue;
          }
          throw new Error(typeof body.error === "string" ? body.error : "Could not save the edited PDF.");
        }
        if (this.revision !== undefined) {
          const body = await response.json().catch(() => ({}));
          if (Number.isSafeInteger(body.file?.revision)) this.revision = body.file.revision;
          if (body.file && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("sb:garden-file-updated", { detail: body.file }));
        }
        this.jobs.shift();
      } catch (error) {
        // Retain the bytes and their place in the write order for an explicit retry.
        this.update({ ...this.snapshot, state: "error", error: error instanceof Error ? error.message : "Could not save the edited PDF." });
        return false;
      }
    }
    this.update({ state: "saved", error: "", savedAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) });
    for (const resolve of this.idleListeners) resolve();
    this.idleListeners.clear();
    return true;
  }
}

type EditablePdf = {
  annotationStorage: { serializable: { hash: string } };
  saveDocument(): Promise<Uint8Array>;
};

/** A content hash detects edits to an existing annotation as well as new IDs. */
export class PdfSaveSession {
  private hash: string;
  private document: EditablePdf;
  private captures = 0;
  private captureListeners = new Set<() => void>();
  readonly queue: PdfSaveQueue;

  constructor(document: EditablePdf, queue: PdfSaveQueue) {
    this.document = document;
    this.queue = queue;
    this.hash = document.annotationStorage.serializable.hash;
  }

  get dirty() { return this.hash !== this.document.annotationStorage.serializable.hash; }

  /** Only this viewer's unfinished snapshots still require its PDF.js worker. */
  whenCaptured(): Promise<void> {
    if (!this.captures) return Promise.resolve();
    return new Promise(resolve => { this.captureListeners.add(resolve); });
  }

  save(): Promise<boolean> {
    if (!this.dirty) return this.queue.flush();
    this.hash = this.document.annotationStorage.serializable.hash;
    // Count each edit once. A failed capture stays outstanding until the
    // queue retries this same callback and obtains its snapshot.
    this.captures++;
    return this.queue.enqueue(async () => {
      const bytes = await this.document.saveDocument();
      if (--this.captures === 0) {
        for (const resolve of this.captureListeners) resolve();
        this.captureListeners.clear();
      }
      return bytes;
    });
  }
}
