// The OpenAI-shaped endpoint the Wardrobe clone talks to.
//
// The clone makes exactly two kinds of model call, both against
// `OPENAI_API_BASE_URL`: `POST /responses` to detect the garments in a photo,
// and `POST /images/edits` to draw the cutout and the modeled shot. ChatMock
// serves the first natively and does not implement the second at all — image
// generation there is the Responses `image_generation` tool, not the Images API.
//
// So Breadboard stands up a loopback server that speaks the Images API,
// translates an edit into that tool call, and forwards everything else to
// ChatMock untouched. The clone then runs completely unmodified, which is the
// point: its chroma-key removal, spill verification, trimming and atomic library
// write are the parts worth keeping, and none of them are model calls.
//
// It listens on 127.0.0.1 with an ephemeral port and a per-process bearer token,
// and the token is the value handed to the clone as its `OPENAI_API_KEY`. So the
// clone's own "is a key configured?" check passes with a credential that is
// worthless anywhere else, and nothing on the machine can reach the bridge by
// guessing the port.

import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface ImagesBridge {
  /** What the clone is handed as `OPENAI_API_BASE_URL`, ending in `/v1`. */
  baseUrl: string;
  /** What the clone is handed as `OPENAI_API_KEY`. */
  apiKey: string;
  /** Where forwarded requests go, i.e. ChatMock's own `/v1`. */
  upstreamUrl: string;
  close(): void;
}

interface BridgeState extends ImagesBridge {
  userId?: number | null;
  server: http.Server;
}

const bridgeGlobal = globalThis as typeof globalThis & {
  __breadboardWardrobeBridge?: BridgeState | null;
};

/** Bodies carry a full-resolution photo in each direction. */
const MAX_BODY_BYTES = 40 * 1024 * 1024;

async function readBody(request: http.IncomingMessage): Promise<Buffer> {
  const tooLarge = () => Object.assign(new Error("The request body was too large."), { status: 413 });
  const declared = request.headers["content-length"];
  if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) throw tooLarge();

  let bytes = Buffer.alloc(0);
  let size = 0;
  // Do not retain a separate allocation per fragment. Leave the socket open
  // on early return so the caller can still receive a useful 413.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const needed = size + chunk.byteLength;
    if (needed > MAX_BODY_BYTES) throw tooLarge();
    if (needed > bytes.length) {
      const capacity = Math.min(MAX_BODY_BYTES, Math.max(4_096, bytes.length * 2, needed));
      const next = Buffer.alloc(capacity);
      bytes.copy(next, 0, 0, size);
      bytes = next;
    }
    bytes.set(chunk, size);
    size = needed;
  }
  return bytes.subarray(0, size);
}

function sendJson(response: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
}

function sendError(response: http.ServerResponse, status: number, message: string): void {
  sendJson(response, status, { error: { message, type: "wardrobe_bridge_error" } });
}

function bearer(request: http.IncomingMessage): string {
  const header = request.headers.authorization ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

async function referencesFromForm(
  form: FormData,
): Promise<Array<{ dataUrl: string }>> {
  // `image[]` is what the clone sends; `image` is what the Images API documents
  // for a single file, and accepting both means the bridge is not tied to one
  // caller's spelling.
  const entries = [...form.getAll("image[]"), ...form.getAll("image")];
  const references: Array<{ dataUrl: string }> = [];
  for (const entry of entries) {
    if (typeof entry === "string" || !entry) continue;
    const bytes = Buffer.from(await entry.arrayBuffer());
    if (!bytes.byteLength) continue;
    const mime = entry.type && entry.type.startsWith("image/") ? entry.type : "image/png";
    references.push({ dataUrl: `data:${mime};base64,${bytes.toString("base64")}` });
  }
  return references;
}

async function handleImageEdit(
  raw: Buffer,
  contentType: string,
  upstreamUrl: string,
  signal: AbortSignal,
  userId?: number | null,
): Promise<{ status: number; body: unknown }> {
  // Node's own multipart parser, reached through the Web body mixin. Writing a
  // boundary splitter by hand here would be a second implementation of something
  // the runtime already ships and gets right for filenames and encodings.
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(raw), {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    return {
      status: 400,
      body: { error: { message: "The image request was not valid multipart form data." } },
    };
  }

  const prompt = form.get("prompt");
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { status: 400, body: { error: { message: "An image edit needs a prompt." } } };
  }
  const references = await referencesFromForm(form);
  if (!references.length) {
    return { status: 400, body: { error: { message: "An image edit needs at least one image." } } };
  }

  // Keep the gallery, setup and ordinary forwarding independent of the
  // image provider and its database until a valid edit actually needs them.
  signal.throwIfAborted();
  const { generateArtifactImage, isGeneratedImageSize } = await import("../hermes/artifact-image-service.ts");
  signal.throwIfAborted();
  const size = form.get("size");
  const generated = await generateArtifactImage({
    userId,
    signal,
    baseURL: upstreamUrl,
    prompt: prompt.trim(),
    sourceImages: references,
    size: isGeneratedImageSize(size) ? size : "auto",
  });
  return {
    status: 200,
    body: {
      created: Math.floor(Date.now() / 1_000),
      data: [{ b64_json: generated.buffer.toString("base64") }],
      ...(generated.usage ? { usage: generated.usage } : {}),
    },
  };
}

/**
 * Anything that is not an image edit is ChatMock's own protocol, so it is
 * relayed rather than interpreted. The bearer is replaced on the way out: the
 * clone holds the bridge's token, never ChatMock's.
 */
async function forward(
  request: http.IncomingMessage,
  raw: Buffer,
  upstreamUrl: string,
  path: string,
  response: http.ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}`,
  };
  const contentType = request.headers["content-type"];
  if (typeof contentType === "string") headers["content-type"] = contentType;

  const upstream = await fetch(`${upstreamUrl}${path}`, {
    method: request.method ?? "POST",
    signal,
    headers,
    body: raw.byteLength ? new Uint8Array(raw) : undefined,
  });
  response.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
  });
  if (upstream.body) {
    const stream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(stream, response, { signal });
  } else response.end();
}

function createServer(apiKey: string, upstreamUrl: string, userId?: number | null): http.Server {
  return http.createServer((request, response) => {
    void (async () => {
      const controller = new AbortController();
      const disconnected = () => controller.abort();
      response.once("close", disconnected);
      try {
        if (bearer(request) !== apiKey) {
          response.shouldKeepAlive = false;
          sendError(response, 401, "Unauthorized.");
          return;
        }
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const path = url.pathname.replace(/^\/v1(?=\/|$)/, "") || "/";
        const raw = await readBody(request);

        if (path === "/images/edits" || path === "/images/generations") {
          const contentType = request.headers["content-type"] ?? "";
          if (!contentType.includes("multipart/form-data")) {
            sendError(response, 400, "Image requests must be multipart form data.");
            return;
          }
          const result = await handleImageEdit(raw, contentType, upstreamUrl, controller.signal, userId);
          sendJson(response, result.status, result.body);
          return;
        }

        await forward(request, raw, upstreamUrl, path, response, controller.signal);
      } catch (error) {
        if (response.destroyed || controller.signal.aborted) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        // The provider's own words are what tells a person whether they hit a
        // quota or a model that cannot draw, so they are kept rather than
        // flattened — the clone puts this string straight on the failed stage.
        const message =
          error instanceof Error && error.message ? error.message : "The image request failed.";
        const status = (error as { status?: unknown })?.status;
        if (status === 413 || !request.complete) response.shouldKeepAlive = false;
        sendError(response, typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502, message);
      } finally {
        response.removeListener("close", disconnected);
      }
    })();
  });
}

/**
 * The running bridge, started if there is none and restarted when the upstream
 * it was pointed at has changed. Kept on `globalThis` so a dev-server hot reload
 * does not orphan the listener.
 */
export function ensureImagesBridge(upstreamUrl: string, userId?: number | null, signal?: AbortSignal): Promise<ImagesBridge> {
  signal?.throwIfAborted();
  const normalized = upstreamUrl.replace(/\/$/, "");
  const existing = bridgeGlobal.__breadboardWardrobeBridge;
  if (existing && existing.upstreamUrl === normalized && existing.userId === userId && existing.server.listening) {
    return Promise.resolve(existing);
  }
  if (existing) closeImagesBridge();

  const apiKey = `wbr_${randomBytes(24).toString("hex")}`;
  const server = createServer(apiKey, normalized, userId);
  server.unref();

  return new Promise<ImagesBridge>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      if (signal?.aborted) {
        server.close();
        reject(signal.reason);
        return;
      }
      const address = server.address() as AddressInfo | null;
      if (!address) {
        server.close();
        reject(new Error("The Wardrobe image bridge could not open a port."));
        return;
      }
      const state: BridgeState = {
        userId,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey,
        upstreamUrl: normalized,
        server,
        close() {
          server.close();
          server.closeAllConnections();
          if (bridgeGlobal.__breadboardWardrobeBridge === state) bridgeGlobal.__breadboardWardrobeBridge = null;
        },
      };
      bridgeGlobal.__breadboardWardrobeBridge = state;
      resolve(state);
    });
  });
}

export function closeImagesBridge(): void {
  const state = bridgeGlobal.__breadboardWardrobeBridge;
  state?.close();
}

export function currentImagesBridge(): ImagesBridge | null {
  const bridge = bridgeGlobal.__breadboardWardrobeBridge;
  return bridge?.server.listening ? bridge : null;
}
