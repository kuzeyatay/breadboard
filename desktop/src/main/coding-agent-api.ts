import { randomBytes, randomUUID } from "node:crypto";
import { access, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const PREFIX = "/v1/coding-agent";
const GRANT_MS = 3 * 60 * 60_000;
const MAX_GRANTS = 12;

export interface CodingAgentScope {
  label: string;
  app: boolean;
  origins: string[];
  downloadDirectory?: string;
  garden?: string;
}

export interface CodingAgentGrant extends CodingAgentScope {
  id: string;
  expiresAt: number;
  signal: AbortSignal;
  downloads: Set<string>;
}

interface Authorization {
  grant: CodingAgentGrant;
  account: string;
  onExpire: ReturnType<typeof setTimeout>;
  controller: AbortController;
}

type DesktopAccount = {
  id: string;
  gardenFiles: (slug: string, request: RequestInit & { duplex?: "half" }) => Promise<Response>;
  gardenVideos: (slug: string, request: RequestInit) => Promise<Response>;
};

export class AgentApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function reply(res: ServerResponse, status: number, data: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new AgentApiError(415, "Send application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => req.destroy(), 15_000);
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.from(chunk);
      if ((size += bytes.length) > 32_768) {
        req.resume();
        throw new AgentApiError(413, "Request too large.");
      }
      chunks.push(bytes);
    }
  } finally { clearTimeout(timer); }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString()) as unknown;
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch { /* Report a bounded, parser-independent error. */ }
  throw new AgentApiError(400, "Send a JSON object.");
}

function parseScope(data: Record<string, unknown>): CodingAgentScope {
  if (typeof data.label !== "string" || !data.label.trim() || data.label.length > 80 || /[\p{Cc}\p{Cf}]/u.test(data.label)) {
    throw new AgentApiError(400, "Provide a display name up to 80 characters.");
  }
  if (data.app !== undefined && typeof data.app !== "boolean") throw new AgentApiError(400, "App access must be true or false.");
  const app = data.app === true;
  const rawOrigins = data.origins ?? [];
  if (!Array.isArray(rawOrigins) || rawOrigins.length > 8) throw new AgentApiError(400, "Provide up to eight website origins.");
  const origins = new Set<string>();
  for (const raw of rawOrigins) {
    if (typeof raw !== "string" || raw.length > 300) throw new AgentApiError(400, "Invalid website origin.");
    let url: URL;
    try { url = new URL(raw); }
    catch { throw new AgentApiError(400, "Invalid website origin."); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new AgentApiError(400, "Use exact HTTP or HTTPS origins, without paths or credentials.");
    }
    origins.add(url.origin);
  }
  const garden = data.garden;
  if (garden !== undefined && (typeof garden !== "string" || !/^[a-z0-9][a-z0-9-]{0,119}$/.test(garden))) {
    throw new AgentApiError(400, "Provide the garden slug.");
  }
  let downloadDirectory: string | undefined;
  const directory = data.downloadDirectory;
  if (directory !== undefined) {
    if (!origins.size || typeof directory !== "string" || !path.isAbsolute(directory) || /[\p{Cc}\p{Cf}]/u.test(directory)) {
      throw new AgentApiError(400, "Downloads require a website origin and an absolute folder.");
    }
    downloadDirectory = path.resolve(directory);
  }
  if (!app && !origins.size && !garden) throw new AgentApiError(400, "Request a website, Breadboard app access, or a garden.");
  return { label: data.label.trim(), app, origins: [...origins], downloadDirectory, garden };
}

/** Separate, user-approved grants for local coding agents. The internal
 * Hermes bridge credential and the desktop's cookies never leave main. */
export class CodingAgentApi {
  private readonly grants = new Map<string, Authorization>();
  private pairing = false;
  private nextPairAt = 0;
  private lifecycle = new AbortController();

  constructor(private readonly desktop: {
    account: () => Promise<DesktopAccount | undefined>;
    approve: (scope: CodingAgentScope, signal: AbortSignal) => Promise<boolean>;
    action: (args: Record<string, unknown>, grant: CodingAgentGrant, signal: AbortSignal) => Promise<unknown>;
    release: (id: string) => Promise<void>;
  }) {}

  reconnect(): void { this.lifecycle = new AbortController(); }

  disconnect(): void {
    this.lifecycle.abort();
    for (const token of this.grants.keys()) this.revoke(token);
  }

  private revoke(token: string): void {
    const entry = this.grants.get(token);
    if (!entry) return;
    this.grants.delete(token);
    clearTimeout(entry.onExpire);
    entry.controller.abort();
    void this.desktop.release(entry.grant.id).catch(() => undefined);
  }

  async handle(req: IncomingMessage, res: ServerResponse, port: number): Promise<boolean> {
    if (req.url !== PREFIX && !req.url?.startsWith(PREFIX + "/")) return false;
    // A localhost web page or rebinding domain must not be able to open the
    // pairing dialog. No CORS, cookies, browser fetches or arbitrary Host.
    if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      reply(res, 403, { error: "Use a local HTTP client." });
      return true;
    }
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const signal = AbortSignal.any([abort.signal, this.lifecycle.signal]);
    try {
      signal.throwIfAborted();
      const { method, url } = req;
      if (url === PREFIX + "/pair" && method === "POST") {
        await this.pair(req, res, signal);
        return true;
      }
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? "";
      const entry = this.grants.get(token);
      if (!entry || entry.grant.expiresAt <= Date.now()) {
        this.revoke(token);
        throw new AgentApiError(401, "Pair with Breadboard first.");
      }
      if (url === PREFIX + "/session" && method === "DELETE") {
        this.revoke(token);
        reply(res, 200, { released: true });
        return true;
      }
      const account = await this.desktop.account();
      if (!account || account.id !== entry.account) {
        this.revoke(token);
        throw new AgentApiError(401, "The Breadboard account changed. Pair again.");
      }
      const active = AbortSignal.any([signal, entry.grant.signal]);
      active.throwIfAborted();
      if (url === PREFIX + "/actions" && method === "POST") {
        const args = await json(req);
        active.throwIfAborted();
        reply(res, 200, { data: await this.desktop.action(args, entry.grant, active) });
      } else if (url === PREFIX + "/garden/files" && (method === "GET" || method === "POST")) {
        await this.gardenFiles(req, res, account, entry.grant, active);
      } else if (url === PREFIX + "/garden/videos" && (method === "GET" || method === "POST")) {
        await this.gardenVideos(req, res, account, entry.grant, active);
      } else {
        throw new AgentApiError(404, "Unknown coding agent endpoint.");
      }
    } catch (error) {
      if (res.headersSent) res.destroy();
      else if (error instanceof AgentApiError) reply(res, error.status, { error: error.message });
      else reply(res, 503, { error: "Breadboard could not complete the request. Check the app and inspect state before retrying." });
    }
    return true;
  }

  private async pair(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<void> {
    if (this.pairing || this.grants.size >= MAX_GRANTS || this.nextPairAt > Date.now()) {
      throw new AgentApiError(429, "Another pairing is pending or too many sessions are connected.");
    }
    this.pairing = true;
    try {
      const scope = parseScope(await json(req));
      const account = await this.desktop.account();
      if (!account) throw new AgentApiError(401, "Sign in to Breadboard Desktop first.");
      const approval = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      approval.throwIfAborted();
      if (!await this.desktop.approve(scope, approval)) throw new AgentApiError(403, "Pairing was declined or expired.");
      approval.throwIfAborted();
      if ((await this.desktop.account())?.id !== account.id) throw new AgentApiError(401, "The Breadboard account changed. Pair again.");
      approval.throwIfAborted();
      if (scope.downloadDirectory) {
        try {
          const resolved = await realpath(scope.downloadDirectory);
          if (path.relative(resolved, scope.downloadDirectory) || !(await stat(resolved)).isDirectory()) throw new Error();
          await access(resolved);
          scope.downloadDirectory = resolved;
        } catch { throw new AgentApiError(400, "Choose an existing download folder without symlinks."); }
      }
      if (scope.garden) {
        const response = await account.gardenFiles(scope.garden, { method: "GET", signal: approval });
        const data = response.ok ? await response.json() as { canEdit?: boolean } : null;
        if (!response.ok) await response.body?.cancel();
        if (data?.canEdit !== true) throw new AgentApiError(404, "Choose a garden owned by the signed-in account.");
      }
      approval.throwIfAborted();
      const token = randomBytes(32).toString("hex");
      const controller = new AbortController();
      const expiresAt = Date.now() + GRANT_MS;
      const grant: CodingAgentGrant = { ...scope, id: randomUUID(), expiresAt, signal: controller.signal, downloads: new Set() };
      const onExpire = setTimeout(() => this.revoke(token), GRANT_MS);
      onExpire.unref();
      this.grants.set(token, { account: account.id, grant, controller, onExpire });
      reply(res, 201, { token, expiresAt, scope });
    } finally {
      this.nextPairAt = Date.now() + 2_000;
      this.pairing = false;
    }
  }

  private async gardenVideos(req: IncomingMessage, res: ServerResponse, account: DesktopAccount, grant: CodingAgentGrant, signal: AbortSignal): Promise<void> {
    if (!grant.garden) throw new AgentApiError(403, "This session has no Garden access.");
    let request: RequestInit = { method: "GET", signal };
    if (req.method === "POST") {
      const root = grant.downloadDirectory;
      if (!root) throw new AgentApiError(403, "Approve the video folder before linking local files.");
      const { filename, analysis } = await json(req);
      if (analysis !== undefined && analysis !== "transcript" && analysis !== "watch") {
        throw new AgentApiError(400, "Choose transcript or watch for video analysis.");
      }
      if (typeof filename !== "string" || filename.length > 1024 || path.isAbsolute(filename) ||
          filename.split(/[\\/]/).some(part => !part || part === "." || part === ".." ||
            /[<>:"|?*\p{Cc}\p{Cf}]|[. ]$/u.test(part))) {
        throw new AgentApiError(400, "Provide a filename inside the approved folder.");
      }
      const originPath = await realpath(path.join(root, filename)).catch(() => undefined);
      if (!originPath || path.relative(root, await realpath(root)).length) {
        throw new AgentApiError(404, "The file or approved folder is unavailable.");
      }
      const relative = path.relative(root, originPath);
      if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep) ||
          path.relative(originPath, path.join(root, filename)) || !(await stat(originPath)).isFile()) {
        throw new AgentApiError(403, "Choose a regular file inside the approved folder.");
      }
      request = { method: "POST", signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({ originPath, retainMedia: false, analysis }) };
    }
    const result = await account.gardenVideos(grant.garden, request);
    reply(res, result.status, await result.json());
  }

  private async gardenFiles(req: IncomingMessage, res: ServerResponse, account: DesktopAccount, grant: CodingAgentGrant, signal: AbortSignal): Promise<void> {
    if (!grant.garden) throw new AgentApiError(403, "This session has no Garden access.");
    const upload = req.method === "POST";
    const headers: Record<string, string> = {};
    if (upload) {
      const filePath = req.headers["x-file-path"];
      const length = req.headers["content-length"];
      const key = req.headers["x-file-import-key"];
      if (typeof filePath !== "string" || !filePath || filePath.length > 2048 || typeof length !== "string" ||
          !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || (key !== undefined && typeof key !== "string")) {
        throw new AgentApiError(400, "Supply X-File-Path and Content-Length for a file upload.");
      }
      headers["content-type"] = "application/octet-stream";
      headers["content-length"] = length;
      headers["x-file-size"] = length;
      headers["x-file-path"] = filePath;
      if (key) headers["x-file-import-key"] = key;
    }
    const response = await account.gardenFiles(grant.garden, {
      method: upload ? "POST" : "GET", headers, signal,
      ...(upload && req.headers["content-length"] !== "0" ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: "half" as const } : {}),
    });
    if (!upload) {
      const data = response.ok ? await response.json() as { canEdit?: boolean } : null;
      if (!response.ok) await response.body?.cancel();
      if (data?.canEdit !== true) throw new AgentApiError(404, "The approved garden is unavailable to this account.");
      reply(res, 200, data);
      return;
    }
    res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
    if (response.body) await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res, { signal });
    else res.end();
  }
}
