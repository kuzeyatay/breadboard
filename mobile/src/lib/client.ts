import type { Connection, Device, FerryReceipt, Upload } from "../types";
import { parsePairingUrl, permittedHost, permittedMailbox } from "../features/connection/pairing";
import { browserOrigin, identity, uuid, transport, moveConnection } from "./platform";
import { bridgeRequest, BridgeError } from "./bridge";
import { linkCrypto } from "./linkCrypto";
import { FerryQueue } from "./ferry";
import type { PlaybackSource } from "../components/MediaProps";
import type { StreamInfo } from "./streaming";

export class ClientError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}
export const problem = (error: unknown) => error instanceof Error ? error.message : "Could not complete the request.";
export const itemQuery = (garden: string, id: string) => "?garden=" + encodeURIComponent(garden) + "&id=" + encodeURIComponent(id);

type Snapshot = { path: string; data: unknown; tag: string };
async function request<T>(host: string, path: string, init: RequestInit, opts: {
  key?: string; notify?: (status: number) => void; timeout?: number; bytes?: boolean; signal?: AbortSignal;
  previous?: Snapshot; remember?: (view: Snapshot) => void;
} = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout ?? 25_000);
  const abort = () => controller.abort();
  opts.signal?.addEventListener("abort", abort);
  if (opts.signal?.aborted) abort();
  try {
    const headers = new Headers(init.headers);
    const encrypted = opts.key?.startsWith("qr:");
    if (opts.key && !encrypted) headers.set("Authorization", "Bearer " + opts.key);
    if (opts.previous) headers.set("If-None-Match", opts.previous.tag);
    const res = encrypted ? await bridgeRequest(host, path, opts.key!, { ...init, headers,
      signal: controller.signal }, transport, linkCrypto) : await transport(host + "/v1/" + path, {
      ...init, headers, credentials: "same-origin", signal: controller.signal, redirect: "error",
    });
    if (res.status === 304 && opts.previous) {
      opts.notify?.(200);
      return opts.previous.data as T;
    }
    if (!res.ok) {
      opts.notify?.(res.status);
      const data = await res.json().catch(() => ({})) as { error?: string };
      throw new ClientError(data.error || "The computer could not complete that request.", res.status);
    }
    const result = opts.bytes ? new Uint8Array(await res.arrayBuffer()) : await res.json();
    const tag = res.headers.get("etag");
    if (tag && !controller.signal.aborted) opts.remember?.({ path, data: result, tag });
    opts.notify?.(200);
    return result as T;
  } catch (error) {
    if (error instanceof ClientError || opts.signal?.aborted) throw error;
    opts.notify?.(0);
    if (error instanceof BridgeError) throw new ClientError(error.message);
    throw new ClientError(controller.signal.aborted ? "The computer took too long to reply. Check before resending." :
      "Can’t reach your computer. Check your connection and keep Breadboard open.");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", abort);
  }
}

function post(data: object): RequestInit {
  return { method: "POST", body: JSON.stringify(data), headers: { "Content-Type": "application/json" } };
}

export async function pair(raw: string) {
  const { host, code, encrypted } = parsePairingUrl(raw, browserOrigin);
  const result = await request<{ key?: string; device: Device; mailbox?: string }>(host, "pair",
    post({ ...(encrypted ? {} : { token: code }), name: identity, client: browserOrigin ? "web" : "native" }),
    encrypted ? { key: "qr:join:" + code, timeout: 45_000 } : {});
  if (encrypted && !result.key?.startsWith("qr:" + result.device?.id + ":")) throw new ClientError("Invalid pairing reply.");
  if (!result.device?.id || (!result.key && !browserOrigin)) throw new ClientError("Not a Breadboard pairing code.");
  const { mailbox, ...link } = result;
  return { ...link, host, ...(encrypted && !browserOrigin && permittedMailbox(mailbox) && { mailbox }) };
}

// A linked computer leaves its current address in a mailbox that only this
// phone can name. The note is sealed with the link's own key, so the mailbox
// service cannot read it and nobody else can write one the phone accepts.
async function currentHost(connection: Connection, signal?: AbortSignal) {
  const parts = /^qr:([a-f0-9-]{36}):([0-9a-f]{64})$/.exec(connection.key ?? "");
  if (!parts || !permittedMailbox(connection.mailbox)) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort);
  try {
    const reply = await transport(connection.mailbox + "/json?poll=1&since=all",
      { method: "GET", credentials: "omit", redirect: "error", cache: "no-store", signal: controller.signal });
    if (!reply.ok) return undefined;
    const info = new TextEncoder().encode("breadboard-v1:where:" + parts[1]);
    let best: { origin: string; time: number } | undefined;
    for (const line of (await reply.text()).split("\n").slice(-40)) {
      try {
        const note = JSON.parse(line) as { event?: string; message?: string };
        if (note.event !== "message" || typeof note.message !== "string" || !/^[\w-]{40,600}$/.test(note.message)) continue;
        const packet = Uint8Array.from(atob(note.message.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
        const found = JSON.parse(new TextDecoder().decode(await linkCrypto.decrypt(parts[2], packet, info))) as { origin?: unknown; time?: unknown };
        if (typeof found.origin === "string" && typeof found.time === "number" && permittedHost(found.origin) &&
            (!best || found.time > best.time)) best = { origin: found.origin, time: found.time };
      } catch { /* Not a note for this phone. */ }
    }
    return best?.origin;
  } catch { return undefined; }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

export class Client {
  readonly queue = new FerryQueue(this);
  // One paired session, three polled views and the last open Garden.
  private views = new Map<string, Snapshot>();
  private recentGarden?: { path: string; data: unknown; until: number };
  libraryRevision = 0;
  private changedFiles() {
    this.libraryRevision++;
    this.recentGarden = undefined;
  }
  connection: Connection;
  notify: (status: number) => void;
  constructor(connection: Connection, notify: (status: number) => void) {
    this.connection = connection;
    this.notify = notify;
  }
  get writable() { return this.connection.device.scope === "control"; }
  get encrypted() { return !!this.connection.key?.startsWith("qr:"); }
  private looking?: Promise<boolean>;
  private looked = 0;
  /** True when the computer has moved and this phone now knows where to. */
  private relocate(signal?: AbortSignal) {
    if (!this.connection.mailbox || Date.now() - this.looked < 15_000) return this.looking ?? Promise.resolve(false);
    this.looked = Date.now();
    return this.looking = currentHost(this.connection, signal).then(async host => {
      if (!host || host === this.connection.host) return false;
      this.connection = { ...this.connection, host };
      this.views.clear();
      await moveConnection(this.connection).catch(() => {});
      return true;
    });
  }
  private async fetch<T>(path: string, init: RequestInit, opts: Parameters<typeof request>[3] = {}) {
    const go = (quiet: boolean) => request<T>(this.connection.host, path, init,
      { ...opts, key: this.connection.key, notify: quiet ? code => { if (code) this.notify(code); } : this.notify });
    if (!this.connection.mailbox) return go(false);
    const host = this.connection.host;
    try { return await go(true); }
    catch (error) {
      // Status 0 means nothing trustworthy answered at the saved address.
      if (!(error instanceof ClientError) || error.status !== 0 || opts.signal?.aborted) throw error;
      // A streamed body can be sent only once.
      const replayable = !init.body || typeof init.body === "string" || init.body instanceof Uint8Array;
      if (replayable && (this.connection.host !== host || await this.relocate(opts.signal))) return go(false);
      this.notify(0);
      throw error;
    }
  }
  get<T>(path: string, signal?: AbortSignal, reuseGarden?: boolean) {
    const view = path.split("?")[0];
    if (view === "search") return this.fetch<T>(path, {}, { signal, timeout: 70_000 });
    if (view === "garden" && reuseGarden !== undefined) {
      const last = this.recentGarden;
      if (reuseGarden && last?.path === path && Date.now() < last.until) return Promise.resolve(last.data as T);
      const version = this.libraryRevision;
      return this.fetch<T>(path, {}, { signal }).then(data => {
        if (!signal?.aborted && version === this.libraryRevision) {
          this.recentGarden = { path, data, until: Date.now() + 45_000 };
        }
        return data;
      });
    }
    if (view !== "thread" && path !== "bots" && path !== "home" && path !== "tasks" && path !== "home?history=1") {
      return this.fetch<T>(path, {}, { signal });
    }
    const key = path === "home?history=1" ? "history" : view;
    const previous = this.views.get(key);
    return this.fetch<T>(path, {}, {
      signal, previous: previous?.path === path ? previous : undefined,
      remember: value => { this.views.set(key, value); },
    });
  }
  async send<T>(path: string, input: object) {
    const data = await this.fetch<T>(path, post(input), { timeout: 90_000 });
    if (path === "new-garden" || /^(?:note|edit)\?/.test(path)) this.changedFiles();
    return data;
  }
  bytes(query: string, signal?: AbortSignal) {
    return this.fetch<Uint8Array>("content" + query, {}, { bytes: true, signal, timeout: 180_000 });
  }
  mediaInfo(query:string,signal:AbortSignal) {
    return this.fetch<StreamInfo>("media"+query+"&part=info",{}, {signal,timeout:45_000});
  }
  mediaPart(query:string,index:number,signal:AbortSignal) {
    return this.fetch<Uint8Array>("media"+query+"&part="+index,{}, {signal,bytes:true,timeout:90_000});
  }
  async range(query: string, begin: number, end: number, signal: AbortSignal) {
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end <= begin || end - begin > 2 * 1024 * 1024) {
      throw new ClientError("Invalid document range.");
    }
    const bytes = await this.fetch<Uint8Array>("content" + query,
      { headers: { Range: "bytes=" + begin + "-" + (end - 1) } }, { bytes: true, signal, timeout: 90_000 });
    if (bytes.length !== end - begin) throw new ClientError("The file changed. Reopen it.");
    return bytes;
  }
  async reader(query: string, page: number) {
    const { ticket } = await this.send<{ ticket: string }>("ticket" + query, {});
    return this.connection.host + "/reader.html#ticket=" + encodeURIComponent(ticket) + "&page=" + page;
  }
  async original(query: string): Promise<PlaybackSource | undefined> {
    if (this.encrypted) return undefined;
    if (browserOrigin) return this.connection.key ? undefined :
      { uri: this.connection.host + "/v1/content" + query + "&download=1" };
    return this.fileTicket(query);
  }
  private async fileTicket(query: string) {
    const { ticket } = await this.send<{ ticket: string }>("ticket" + query, {});
    return { uri: this.connection.host + "/v1/resource", headers: { Authorization: "Ticket " + ticket } };
  }
  async playback(query: string, size: number, signal?: AbortSignal): Promise<{ source?: PlaybackSource; bytes?: Uint8Array }> {
    if (browserOrigin || this.encrypted) {
      if (!this.connection.key) return { source: { uri: this.connection.host + "/v1/content" + query } };
      // The loopback-only preview doesn't create a cookie on the host computer.
      if (size > 128 * 1024 * 1024) throw new ClientError("Restart mobile sharing on the computer to stream this recording.");
      return { bytes: await this.bytes(query, signal) };
    }
    return { source: await this.fileTicket(query) };
  }
  async upload<T>(slug: string, folder: string, file: Upload, id = uuid()) {
    if (file.size > 128 * 1024 * 1024 || file.size <= 0) throw new Error("Choose a nonempty file under 128 MB.");
    const result = await this.fetch<T>("upload?garden=" + encodeURIComponent(slug), {
      method: "POST", body: file.bytes as BodyInit, headers: {
        "Content-Type": "application/octet-stream", "X-Import-Id": id,
        "X-File-Name": encodeURIComponent(folder ? folder + "/" + file.name : file.name),
      },
    }, { timeout: 180_000 });
    this.changedFiles();
    return result;
  }
  ferry(id: string, name: string, size: number, offset: number, bytes: Uint8Array, signal: AbortSignal) {
    return this.fetch<{ offset: number; receipt?: FerryReceipt }>("ferry?id=" + id + "&size=" + size + "&offset=" + offset,
      { method: "POST", headers: { "X-File-Name": encodeURIComponent(name), "Content-Type": "application/octet-stream" },
        body: bytes as BodyInit }, { signal, timeout: 90_000 });
  }
  ferryPart(id:string,begin:number,end:number,signal:AbortSignal) {
    return this.fetch<Uint8Array>("ferry?incoming="+encodeURIComponent(id)+"&start="+begin+"&end="+end,
      {},{bytes:true,signal,timeout:90000});
  }
  cancelFerry(id: string) {
    return this.fetch<{ cancelled?: boolean; receipt?: FerryReceipt }>("ferry?id=" + id + "&cancel=1", { method: "POST" });
  }
  disconnect() { return this.fetch("device", { method: "DELETE" }, { timeout: 4000 }); }
}
