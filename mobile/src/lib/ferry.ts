import type { Client } from "./client";
import type { FerryFile, FerryReceipt, FerryStatus } from "../types";

export type Transfer = { id: string; file: FerryFile; sent: number;
  state: "ready" | "queued" | "sending" | "failed"; error?: string };
type View = { files: Transfer[]; delivered: FerryReceipt[] };
// The queue belongs to the paired device. Opening another screen keeps a
// transfer alive. Signing out releases picker copies and cancels any work.
export class FerryQueue {
  private view: View = { files: [], delivered: [] };
  private listeners = new Set<() => void>();
  private client: Pick<Client, "ferry" | "cancelFerry">;
  private current?: { id: string; controller: AbortController };
  private running = false;
  private disposed = false;
  private chunkSize = 1024 * 1024;

  constructor(client: Pick<Client, "ferry" | "cancelFerry">) { this.client = client; }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.view;
  private publish() {
    this.view = { ...this.view, files: [...this.view.files] };
    this.listeners.forEach(cb => cb());
  }
  private release(file: FerryFile) {
    try { file.release(); } catch { /* The system may have cleared its cache. */ }
  }
  add(files: FerryFile[], status: FerryStatus, uuid: () => string) {
    if (this.disposed || !files.length) { files.forEach(f => this.release(f)); return; }
    if (files.length + this.view.files.length > 32 || files.some(f =>
      !Number.isSafeInteger(f.size) || f.size < 0 || f.size > status.maxSize)) {
      files.forEach(f => this.release(f));
      throw new Error("Choose up to 32 files, each no larger than 2 GB.");
    }
    if (!Number.isSafeInteger(status.chunkSize) || status.chunkSize < 1 || status.chunkSize > 1024 * 1024)
      throw new Error("Update Breadboard on your computer.");
    this.chunkSize = status.chunkSize;
    for (const file of files) this.view.files.push({ file, id: uuid(), sent: 0, state: "ready" });
    this.publish();
  }
  private remove(item: Transfer, receipt?: FerryReceipt) {
    if (!this.view.files.includes(item)) return;
    this.view.files = this.view.files.filter(entry => entry !== item);
    if (receipt) this.view.delivered = [receipt, ...this.view.delivered].slice(0, 20);
    this.release(item.file);
    this.publish();
  }
  cancel(item: Transfer) {
    if (this.current?.id === item.id) this.current.controller.abort();
    if (item.state !== "ready") {
      void this.client.cancelFerry(item.id).then(result => {
        if (!this.disposed && result.receipt) {
          this.view.delivered = [result.receipt, ...this.view.delivered].slice(0, 20);
          this.publish();
        }
      }).catch(() => { /* Incomplete parts expire automatically. */ });
    }
    this.remove(item);
  }
  async send(only?: Transfer) {
    for (const item of this.view.files) {
      if ((only ? item === only : item.state === "ready") && item.state !== "sending") {
        item.state = "queued";
        item.error = undefined;
      }
    }
    this.publish();
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      while (!this.disposed) {
        const item = this.view.files.find(f => f.state === "queued");
        if (!item) return;
        const controller = new AbortController();
        const { signal } = controller;
        this.current = { id: item.id, controller };
        const { file, id } = item;
        item.state = "sending";
        this.publish();
        try {
          // The first part is also a resume check. A lost acknowledgement
          // returns the saved offset or the original final receipt.
          let offset = 0;
          for (;;) {
            const length = Math.min(this.chunkSize, file.size - offset);
            const data = await file.read(offset, length);
            if (signal.aborted) break;
            if (data.byteLength !== length) throw new Error("This file changed. Select it again.");
            let attempt = 0;
            for (;;) {
              try {
                const reply = await this.client.ferry(id, file.name, file.size, offset, data, signal);
                if (signal.aborted) break;
                if (reply.receipt && reply.receipt.id === id && reply.receipt.size === file.size) {
                  this.remove(item, reply.receipt);
                  break;
                }
                if (!Number.isSafeInteger(reply.offset) || reply.offset <= offset || reply.offset >= file.size)
                  throw new Error("Check the Ferry inbox before retrying.");
                offset = item.sent = reply.offset;
                this.publish();
                break;
              } catch (error) {
                if (signal.aborted || (error as {status?:number}).status !== 0 || attempt++ >= 2) throw error;
                await new Promise(resolve => setTimeout(resolve, attempt * 1000));
                if (signal.aborted) break;
              }
            }
            if (signal.aborted || !this.view.files.includes(item)) break;
          }
        } catch (error) {
          if (!signal.aborted && !this.disposed) {
            item.state = "failed";
            item.error = error instanceof Error ? error.message : "Couldn’t send this file.";
            this.publish();
          }
        } finally { this.current = undefined; }
      }
    } finally { this.running = false; }
  }
  close() {
    this.disposed = true;
    this.current?.controller.abort();
    for (const item of this.view.files) this.release(item.file);
    this.view = { files: [], delivered: [] };
    this.listeners.clear();
  }
}
