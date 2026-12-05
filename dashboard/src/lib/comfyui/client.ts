// A small client for ComfyUI's HTTP API.
//
// Only the four things a picture needs: what the server can do, submit a graph,
// wait for it to finish, fetch the bytes. Everything is plain `fetch` against
// the routes in `comfyui/server.py`, so an install the user runs themselves is
// as usable as the vendored one.
//
// Deliberately not the websocket: progress is nice, but a socket that has to be
// held open across a Next route handler for the length of a render is a second
// failure mode for no extra capability. Polling `/history/{id}` is what the
// server itself treats as the durable record of a finished job.

import { setTimeout as wait } from "node:timers/promises";

export class ComfyUiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ComfyUiError";
    this.status = status;
    this.code = code;
  }
}

/** One image ComfyUI saved, addressed the way `/view` wants it. */
export interface ComfyUiImageRef {
  filename: string;
  subfolder: string;
  type: string;
}

/** A node graph in ComfyUI's "API format": node id → class and inputs. */
export type ComfyUiPrompt = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;

export interface ComfyUiCapabilities {
  checkpoints: string[];
  samplers: string[];
  schedulers: string[];
  /** e.g. "cuda" / "cpu" / "mps", straight from `/system_stats`. */
  device: string | null;
  version: string | null;
}

const REQUEST_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 1_500;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
// Breadboard requests one PNG of at most 2048 × 2048 pixels per render.
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

function renderCancelled(): ComfyUiError {
  return new ComfyUiError(499, "comfyui_generation_cancelled", "The render was cancelled.");
}

async function request<T>(
  baseUrl: string,
  path: string,
  consume: (response: Response) => T | Promise<T>,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, signal, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let response: Response | undefined;
  try {
    response = await fetch(`${baseUrl}${path}`, { ...rest, signal: requestSignal });
    const result = await consume(response);
    requestSignal.throwIfAborted();
    return result;
  } catch (cause) {
    if (signal?.aborted) throw renderCancelled();
    if (cause instanceof ComfyUiError && !controller.signal.aborted) throw cause;
    throw new ComfyUiError(
      503,
      "comfyui_unreachable",
      controller.signal.aborted
        ? `ComfyUI did not answer ${path} in time.`
        : `ComfyUI is not reachable at ${baseUrl}.`,
    );
  } finally {
    clearTimeout(timer);
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => undefined);
  }
}

async function responseBytes(response: Response, maxBytes: number, truncate = false): Promise<Buffer> {
  const tooLarge = () => new ComfyUiError(502, "comfyui_response_too_large", "ComfyUI returned more data than Breadboard can read.");
  if (!truncate && Number(response.headers.get("content-length")) > maxBytes) throw tooLarge();
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = maxBytes - length;
      if (value.byteLength > remaining || (truncate && value.byteLength === remaining)) {
        await reader.cancel().catch(() => undefined);
        if (!truncate) throw tooLarge();
        chunks.push(value.subarray(0, remaining));
        length = maxBytes;
        break;
      }
      chunks.push(value);
      length += value.byteLength;
    }
    return Buffer.concat(chunks, length);
  } finally {
    reader.releaseLock();
  }
}

async function json<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) {
    const text = (await responseBytes(response, 1600, true)).toString("utf8");
    throw new ComfyUiError(
      response.status,
      "comfyui_request_failed",
      text.slice(0, 400) || `ComfyUI returned ${response.status} for ${what}.`,
    );
  }
  try {
    return JSON.parse(new TextDecoder().decode(await responseBytes(response, MAX_JSON_BYTES))) as T;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ComfyUiError(502, "comfyui_invalid_response", `ComfyUI returned invalid JSON for ${what}.`);
  }
}

function requestJson<T>(baseUrl: string, path: string, what: string, signal?: AbortSignal): Promise<T> {
  return request(baseUrl, path, response => json<T>(response, what), { signal });
}

/** True when something is answering at `baseUrl`. */
export async function comfyUiReachable(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
  try {
    return await request(baseUrl, "/system_stats", response => response.ok, { timeoutMs: 4_000, signal });
  } catch {
    if (signal?.aborted) throw renderCancelled();
    return false;
  }
}

function optionList(info: unknown, node: string, field: string): string[] {
  const record = info as Record<string, unknown> | null;
  const nodeInfo = record?.[node] as Record<string, unknown> | undefined;
  const input = nodeInfo?.input as Record<string, unknown> | undefined;
  const required = input?.required as Record<string, unknown> | undefined;
  const entry = required?.[field];
  // ComfyUI describes a combo widget as `[[...options], {…}]`, so the options
  // are the first element of the first element — not the field itself.
  const options = Array.isArray(entry) ? entry[0] : null;
  if (!Array.isArray(options)) return [];
  return options.filter((option): option is string => typeof option === "string");
}

/**
 * What this ComfyUI can actually do right now.
 *
 * The lists come from `/object_info`, which reports the live contents of the
 * models directory — so an empty `checkpoints` is the honest answer "you have
 * not put a model in yet", not a failure to ask.
 */
export async function comfyUiCapabilities(baseUrl: string, signal?: AbortSignal): Promise<ComfyUiCapabilities> {
  const group = new AbortController();
  const probeSignal = signal ? AbortSignal.any([signal, group.signal]) : group.signal;
  const [checkpointInfo, samplerInfo, stats] = await Promise.all([
    requestJson<unknown>(baseUrl, "/object_info/CheckpointLoaderSimple", "the checkpoint list", probeSignal),
    requestJson<unknown>(baseUrl, "/object_info/KSampler", "the sampler list", probeSignal),
    requestJson<Record<string, unknown>>(baseUrl, "/system_stats", "system stats", probeSignal)
      .catch(() => null),
  ]).finally(() => group.abort());
  if (signal?.aborted) throw renderCancelled();

  const system = stats?.system as Record<string, unknown> | undefined;
  const devices = stats?.devices as Array<Record<string, unknown>> | undefined;
  return {
    checkpoints: optionList(checkpointInfo, "CheckpointLoaderSimple", "ckpt_name"),
    samplers: optionList(samplerInfo, "KSampler", "sampler_name"),
    schedulers: optionList(samplerInfo, "KSampler", "scheduler"),
    device: typeof devices?.[0]?.type === "string" ? (devices[0].type as string) : null,
    version: typeof system?.comfyui_version === "string" ? system.comfyui_version : null,
  };
}

/** Queue a graph. Returns the id the history is keyed by. */
export async function queueComfyUiPrompt(
  baseUrl: string,
  prompt: ComfyUiPrompt,
  clientId: string,
  signal?: AbortSignal,
): Promise<string> {
  return request(baseUrl, "/prompt", readPromptId, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, client_id: clientId }),
    signal,
  });
}

async function readPromptId(response: Response): Promise<string> {
  if (response.status === 400) {
    // A rejected graph names the node and the reason; that is far more useful
    // than "bad request", because it is usually a model that has been removed.
    const bytes = await responseBytes(response, MAX_JSON_BYTES);
    let body: {
      error?: { message?: unknown; details?: unknown };
    } | null = null;
    try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Use the status message below. */ }
    const message = [body?.error?.message, body?.error?.details]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" — ");
    throw new ComfyUiError(
      422,
      "comfyui_prompt_rejected",
      message || "ComfyUI rejected the workflow.",
    );
  }
  const body = await json<{ prompt_id?: unknown }>(response, "the queued prompt");
  if (typeof body?.prompt_id !== "string" || !body.prompt_id) {
    throw new ComfyUiError(502, "comfyui_prompt_id_missing", "ComfyUI did not return a job id.");
  }
  return body.prompt_id;
}

interface HistoryEntry {
  status?: { completed?: unknown; status_str?: unknown; messages?: unknown };
  outputs?: Record<string, { images?: Array<Partial<ComfyUiImageRef>> }>;
}

function imagesFrom(entry: HistoryEntry): ComfyUiImageRef[] {
  const found: ComfyUiImageRef[] = [];
  for (const output of Object.values(entry.outputs ?? {})) {
    if (!Array.isArray(output?.images)) continue;
    for (const image of output.images) {
      if (typeof image?.filename !== "string" || !image.filename) continue;
      found.push({
        filename: image.filename,
        subfolder: typeof image.subfolder === "string" ? image.subfolder : "",
        type: typeof image.type === "string" ? image.type : "output",
      });
    }
  }
  return found;
}

/** The first line of a ComfyUI execution error, which is the one worth showing. */
function failureReason(entry: HistoryEntry): string {
  const messages = Array.isArray(entry.status?.messages) ? entry.status.messages : [];
  for (const message of messages) {
    if (!Array.isArray(message) || message[0] !== "execution_error") continue;
    const detail = message[1] as Record<string, unknown> | undefined;
    const text = detail?.exception_message;
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return "ComfyUI could not finish the workflow.";
}

/**
 * Wait for a queued job and answer with the images it saved.
 *
 * A job that vanishes from both the queue and the history is treated as failed
 * rather than waited on forever: that is what a server restart mid-render looks
 * like from out here.
 */
export async function awaitComfyUiImages(
  baseUrl: string,
  promptId: string,
  options: { timeoutMs: number; signal?: AbortSignal; cancelOnAbort?: boolean },
): Promise<ComfyUiImageRef[]> {
  const timeout = new ComfyUiError(504, "comfyui_generation_timeout", "ComfyUI did not finish the image in time.");
  const deadline = new AbortController();
  if (options.timeoutMs <= 0) deadline.abort();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([deadline.signal, options.signal]) : deadline.signal;
  try {
    signal.throwIfAborted();
    return await pollImages(baseUrl, promptId, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    const failure = options.signal?.aborted ? renderCancelled() : timeout;
    if (options.cancelOnAbort) await cancelOwnedJob(baseUrl, promptId);
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}

// A caller that submitted the render can cancel its exact job after losing
// the request. Older servers support removing a queued job by id.
async function cancelOwnedJob(baseUrl: string, promptId: string): Promise<void> {
  if (!/^[\w-]{1,128}$/u.test(promptId)) return;
  const signal = AbortSignal.timeout(1500);
  try {
    const status = await request(baseUrl, `/api/jobs/${encodeURIComponent(promptId)}/cancel`, response => response.status,
      { method: "POST", redirect: "error", signal });
    if (status === 404 || status === 405) {
      await request(baseUrl, "/queue", response => response.status, {
        method: "POST", redirect: "error", signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
      });
    }
  } catch { /* The original cancellation or deadline remains authoritative if the service has stopped. */ }
}

async function pollImages(baseUrl: string, promptId: string, signal: AbortSignal): Promise<ComfyUiImageRef[]> {
  let checkedQueue = false;
  let recheckingHistory = false;
  for (;;) {
    const history = await requestJson<Record<string, HistoryEntry>>(
      baseUrl, `/history/${encodeURIComponent(promptId)}`, "the job history", signal,
    );
    if (!history || typeof history !== "object" || Array.isArray(history)) {
      throw new ComfyUiError(502, "comfyui_invalid_response", "ComfyUI returned an invalid job history.");
    }
    const entry = Object.hasOwn(history, promptId) ? history[promptId] : undefined;
    if (!entry && recheckingHistory) {
      throw new ComfyUiError(
        502, "comfyui_job_lost", "ComfyUI dropped the job before it produced an image.",
      );
    }
    recheckingHistory = false;
    if (entry) {
      const done = entry.status?.completed === true || entry.status?.status_str === "success";
      const failed = entry.status?.status_str === "error";
      if (failed) throw new ComfyUiError(502, "comfyui_execution_failed", failureReason(entry));
      if (done) {
        const images = imagesFrom(entry);
        if (!images.length) {
          throw new ComfyUiError(
            502,
            "comfyui_no_image",
            "The workflow finished without saving an image.",
          );
        }
        return images;
      }
    }

    const queue = await requestJson<{ queue_running?: unknown[]; queue_pending?: unknown[] }>(
      baseUrl, "/queue", "the queue", signal,
    ).catch(() => null);
    if (Array.isArray(queue?.queue_running) && Array.isArray(queue.queue_pending)) {
      const matches = (item: unknown) => Array.isArray(item) && item[1] === promptId;
      if (checkedQueue && !entry && !queue.queue_running.some(matches) && !queue.queue_pending.some(matches)) {
        // A render can finish between the history read and the queue read.
        // A restart can also discard it before we ever observe it in the queue.
        recheckingHistory = true;
        continue;
      }
      checkedQueue = true;
    } else checkedQueue = false;

    await wait(POLL_INTERVAL_MS, undefined, { signal });
  }
}

/** Download one saved image. */
export async function readComfyUiImage(
  baseUrl: string,
  image: ComfyUiImageRef,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<Buffer> {
  const query = new URLSearchParams({
    filename: image.filename,
    subfolder: image.subfolder,
    type: image.type,
  });
  return request(baseUrl, `/view?${query.toString()}`, async response => {
    if (!response.ok) {
      throw new ComfyUiError(
        response.status,
        "comfyui_image_unreadable",
        "ComfyUI would not return the image it just made.",
      );
    }
    return await responseBytes(response, MAX_IMAGE_BYTES);
  }, { timeoutMs, signal });
}
