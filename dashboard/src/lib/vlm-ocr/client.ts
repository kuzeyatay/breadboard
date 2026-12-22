// OpenAI-compatible client for the local HunyuanOCR llama-server.
//
// Written against `fetch` rather than the OpenAI SDK for two reasons: the
// sampling knobs the model needs (`top_k`, `repeat_penalty`) are not part of
// the OpenAI schema, and the streaming loop has to be able to stop generation
// early when the model falls into the repetition degeneration that greedy
// decoding on long pages is prone to.

import type { VlmOcrConfig } from "./config.ts";
import { VlmOcrRequestError } from "./errors.ts";
import { hasTailRepetition } from "./repetition.ts";

export interface VlmOcrPageResult {
  text: string;
  /** True when the model hit its token limit or its output began repeating. */
  earlyStopped: boolean;
  tokenLimitReached?: boolean;
}

const REPETITION_FIRST_CHECK_CHARS = 4_000;
const REPETITION_CHECK_STEP_CHARS = 1_000;
const REPETITION_WINDOW_CHARS = 8_000;
const MAX_MODEL_LIST_BYTES = 1024 * 1024;
const MAX_PAGE_STREAM_BYTES = 64 * 1024 * 1024;
const MAX_EVENT_CHARS = 1024 * 1024;

let cachedModelId: { baseUrl: string; id: string } | null = null;

/**
 * Undici normally rejects a response-body read when its fetch signal aborts,
 * but a server that leaves an SSE connection half-open can strand the reader
 * after the response headers have arrived. Race the read against the signal
 * ourselves so the page deadline remains authoritative in that state too.
 */
function readWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function readOcrText(response: Response, signal: AbortSignal, maxBytes: number, prefixOnly = false): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let remaining = maxBytes;
  try {
    while (true) {
      const { done, value } = await readWithAbort(reader.read(), signal);
      if (done) break;
      if (value.byteLength > remaining && !prefixOnly) {
        throw new VlmOcrRequestError("The OCR model listing is too large.");
      }
      const chunk = value.subarray(0, remaining);
      chunks.push(decoder.decode(chunk, { stream: true }));
      remaining -= chunk.byteLength;
      if (prefixOnly && remaining === 0) break;
    }
    return chunks.join("") + decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function listVlmOcrModels(
  config: VlmOcrConfig,
  signal: AbortSignal,
): Promise<string[]> {
  const response = await fetch(`${config.baseUrl}/models`, {
    method: "GET",
    headers: { Authorization: `Bearer ${config.apiKey}` },
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new VlmOcrRequestError(
      `The OCR model server rejected the model listing (HTTP ${response.status}).`,
      response.status,
    );
  }
  const payload = JSON.parse(await readOcrText(response, signal, MAX_MODEL_LIST_BYTES));
  const models: string[] = [];
  if (Array.isArray(payload?.data)) {
    for (const entry of payload.data) {
      if (typeof entry?.id === "string" && entry.id.trim()) models.push(entry.id);
    }
  }
  if (!models.length) {
    throw new VlmOcrRequestError("The OCR model server reported no models.");
  }
  return models;
}

/** Resolve the model id to send, falling back to whatever the server serves. */
export async function resolveVlmOcrModelId(
  config: VlmOcrConfig,
  signal: AbortSignal = AbortSignal.timeout(config.requestTimeoutMs),
): Promise<string> {
  signal.throwIfAborted();
  if (config.model) return config.model;
  if (cachedModelId?.baseUrl === config.baseUrl) return cachedModelId.id;
  const [id] = await listVlmOcrModels(config, signal);
  cachedModelId = { baseUrl: config.baseUrl, id };
  return id;
}

export function resetVlmOcrModelCache(): void {
  cachedModelId = null;
}

function decodePageEvent(payload: string) {
  let event: {
    error?: unknown;
    choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }>;
  };
  try {
    event = JSON.parse(payload);
  } catch {
    throw new VlmOcrRequestError("The OCR server sent an incomplete page event.");
  }
  if (!event || event.error || !Array.isArray(event.choices)) {
    throw new VlmOcrRequestError("The OCR server did not return a valid page event.");
  }
  // Empty choices can accompany usage statistics.
  const choice = event.choices[0];
  const reason = choice?.finish_reason;
  if (reason != null && reason !== "stop" && reason !== "length") {
    throw new VlmOcrRequestError("The model stopped before it could finish the OCR page.", 422);
  }
  const content = choice?.delta?.content;
  return { text: typeof content === "string" ? content : "", reason, hasChoice: !!choice };
}

/** Extract the text delta from one `data:` payload of an SSE stream. */
export function streamDeltaText(payload: string): string {
  if (!payload || payload === "[DONE]") return "";
  try { return decodePageEvent(payload).text; }
  catch { return ""; }
}

/**
 * Run one image through the model. `dataUrl` is a `data:image/...;base64,...`
 * URL; `prompt` must be one of the official task prompts.
 */
export async function runVlmOcrPage({
  config,
  dataUrl,
  prompt,
  signal,
}: {
  config: VlmOcrConfig;
  dataUrl: string;
  prompt: string;
  signal?: AbortSignal;
}): Promise<VlmOcrPageResult> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abortOuter = () => controller.abort();
  signal?.addEventListener("abort", abortOuter, { once: true });
  const timer = setTimeout(() => controller.abort(), config.requestTimeoutMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const model = await resolveVlmOcrModelId(config, controller.signal);
    controller.signal.throwIfAborted();
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        stream: true,
        max_tokens: config.maxTokens,
        temperature: config.temperature,
        top_p: config.topP,
        // llama-server reads `top_k`/`repeat_penalty`; the upstream HunyuanOCR
        // client sends `repetition_penalty`. Send both spellings and let the
        // server ignore the one it does not know.
        top_k: config.topK,
        repeat_penalty: config.repeatPenalty,
        repetition_penalty: config.repeatPenalty,
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: dataUrl } },
              { type: "text", text: prompt },
            ],
          },
        ],
      }),
    });

    if (!response.ok || !response.body) {
      let detail = "";
      try {
        detail = (await readOcrText(response, controller.signal, 1_600, true)).slice(0, 400);
      } catch {
        controller.signal.throwIfAborted();
      }
      throw new VlmOcrRequestError(
        `The OCR model server returned HTTP ${response.status}${detail ? `: ${detail}` : ""}.`,
        response.status,
      );
    }

    reader = response.body.getReader();
    const streamed = /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "");
    const decoder = new TextDecoder();
    const parts: string[] = [];
    let buffer = "";
    let receivedBytes = 0;
    let repetitionTail = "";
    let accumulated = 0;
    let nextCheckAt = REPETITION_FIRST_CHECK_CHARS;
    let earlyStopped = false;
    let tokenLimitReached = false;
    let receivedChoice = false;

    while (true) {
      const { done, value } = await readWithAbort(reader.read(), controller.signal);
      receivedBytes += value?.byteLength ?? 0;
      if (receivedBytes > MAX_PAGE_STREAM_BYTES) {
        throw new VlmOcrRequestError("The OCR response is too large for one page.");
      }
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop() ?? "";
      let completed = false;
      for (const line of lines) {
        if (line.length > MAX_EVENT_CHARS) throw new VlmOcrRequestError("The OCR response contains an oversized event.");
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") {
          completed = true;
          break;
        }
        if (!payload) continue;
        const event = decodePageEvent(payload);
        receivedChoice ||= event.hasChoice;
        if (event.text) {
          parts.push(event.text);
          repetitionTail += event.text;
          accumulated += event.text.length;
        }
        if (event.reason) {
          tokenLimitReached = event.reason === "length";
          completed = true;
          break;
        }
      }
      if (!completed && buffer.length > MAX_EVENT_CHARS) {
        throw new VlmOcrRequestError("The OCR response contains an oversized event.");
      }

      if (accumulated >= nextCheckAt) {
        nextCheckAt = accumulated + REPETITION_CHECK_STEP_CHARS;
        repetitionTail = repetitionTail.slice(-REPETITION_WINDOW_CHARS);
        if (hasTailRepetition(repetitionTail)) {
          earlyStopped = true;
          break;
        }
      }
      if (completed || done) {
        // A recycled llama-server can drop the stream between two valid
        // deltas. Only unframed, single-response adapters may end at EOF.
        if (!receivedChoice || (streamed && !completed)) {
          throw new VlmOcrRequestError("The OCR stream ended before the page was complete.");
        }
        break;
      }
    }

    const text = parts.join("");
    return tokenLimitReached ? { text, earlyStopped: true, tokenLimitReached } : { text, earlyStopped };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof VlmOcrRequestError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new VlmOcrRequestError(
        `The OCR model did not answer within ${Math.round(config.requestTimeoutMs / 1000)}s.`,
      );
    }
    throw new VlmOcrRequestError(
      error instanceof Error ? error.message : "The OCR request failed.",
    );
  } finally {
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortOuter);
  }
}
