import { renderSystemPrompt } from "../system-prompts/service.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import OpenAI from "openai";
import type { EasyInputMessage } from "openai/resources/responses/responses";
import { DEFAULT_MODEL } from "../ai-models.ts";
import {
  createImportedArtifact,
  type ArtifactRow,
} from "./artifact-store.ts";
import type { ArtifactContext } from "../socials-manager/artifacts.ts";
import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { dashboardDataDir } from "../runtime-paths.ts";

const MAX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024;
// One base64 image plus its event envelope, prompt and provider metadata.
const MAX_IMAGE_EVENT_BYTES = 4 * Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) + 1024 * 1024;
const IMAGE_GENERATION_TIMEOUT_MS = 6 * 60_000;

export class ArtifactImageServiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ArtifactImageServiceError";
    this.status = status;
    this.code = code;
  }
}

/** How long a quota has left, in words, when the provider says so. */
function describeReset(resetsInSeconds: unknown): string {
  if (typeof resetsInSeconds !== "number" || !Number.isFinite(resetsInSeconds)) return "";
  if (resetsInSeconds <= 0) return "";
  const hours = Math.round(resetsInSeconds / 3_600);
  if (hours < 1) return " It resets within the hour.";
  if (hours < 48) return ` It resets in about ${hours} hour${hours === 1 ? "" : "s"}.`;
  return ` It resets in about ${Math.round(hours / 24)} days.`;
}

/**
 * Turn whatever the SDK threw into an error a person can act on. A rate limit
 * is called a rate limit and keeps its reset time; anything else keeps the
 * upstream message rather than being flattened into "unavailable".
 */
function imageProviderError(error: unknown): ArtifactImageServiceError {
  if (error instanceof ArtifactImageServiceError) return error;
  const record = (error ?? {}) as {
    status?: unknown;
    message?: unknown;
    error?: { message?: unknown; type?: unknown; resets_in_seconds?: unknown };
  };
  const status = typeof record.status === "number" && Number.isInteger(record.status) &&
    record.status >= 400 && record.status <= 599 ? record.status : 502;
  const upstream =
    typeof record.error?.message === "string" && record.error.message.trim()
      ? record.error.message.trim()
      : typeof record.message === "string" && record.message.trim()
        ? record.message.trim()
        : "";

  if (status === 429) {
    return new ArtifactImageServiceError(
      429,
      "image_generation_rate_limited",
      `${upstream || "The image provider's usage limit has been reached."}${describeReset(
        record.error?.resets_in_seconds,
      )}`,
    );
  }
  if (error instanceof OpenAI.APIError && /maximum call stack size exceeded/i.test(upstream)) {
    return new ArtifactImageServiceError(502, "image_generation_upstream_internal_error", upstream);
  }
  return new ArtifactImageServiceError(
    status,
    "image_generation_unavailable",
    upstream
      ? `Image generation is unavailable from the configured AI provider: ${upstream}`
      : "Image generation is unavailable from the configured AI provider.",
  );
}

/** The output sizes the Responses image tool accepts. */
export const GENERATED_IMAGE_SIZES = [
  "auto",
  "1024x1024",
  "1024x1536",
  "1536x1024",
] as const;
export type GeneratedImageSize = (typeof GENERATED_IMAGE_SIZES)[number];

export function isGeneratedImageSize(value: unknown): value is GeneratedImageSize {
  return typeof value === "string" && (GENERATED_IMAGE_SIZES as readonly string[]).includes(value);
}

export interface ImageGenerationResult {
  buffer: Buffer;
  providerItemId: string | null;
  /** Raw `usage` from the completed response, when the provider reported any. */
  usage?: unknown;
}

function imageResultFromItem(item: unknown): {
  result: string;
  id: string | null;
} | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  if (
    record.type !== "image_generation_call" ||
    typeof record.result !== "string" ||
    !record.result.trim()
  ) {
    return null;
  }
  return {
    result: record.result.trim(),
    id: typeof record.id === "string" ? record.id : null,
  };
}

function imageResultFromOutput(output: unknown): {
  result: string;
  id: string | null;
} | null {
  if (!Array.isArray(output)) return null;
  for (const item of output) {
    const found = imageResultFromItem(item);
    if (found) return found;
  }
  return null;
}

function invalidImageSize() {
  return new ArtifactImageServiceError(
    502,
    "image_generation_invalid_size",
    "The image provider returned an image with an unsupported size.",
  );
}

// The SDK concatenates and rescans the entire incomplete event on each
// network read. Hand it a whole event at a time, retaining the original bytes
// (including UTF-8 split across reads). The SDK still parses the SSE and JSON.
function imageEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const reader = body.getReader();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener("abort", stop);
    void reader.cancel().catch(() => undefined);
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  let chunk: Uint8Array = new Uint8Array(0);
  let start = 0;
  let pending = new Uint8Array(0);
  let used = 0;
  let tail = 0;
  function append(part: Uint8Array) {
    const needed = used + part.length;
    if (needed > MAX_IMAGE_EVENT_BYTES) throw invalidImageSize();
    if (needed > pending.length) {
      const grown = new Uint8Array(Math.min(MAX_IMAGE_EVENT_BYTES, Math.max(needed, 4096, pending.length * 2)));
      grown.set(pending.subarray(0, used));
      pending = grown;
    }
    pending.set(part, used);
    used = needed;
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!stopped) {
          if (start === chunk.length) {
            const read = await reader.read();
            if (read.done) break;
            chunk = read.value;
            start = 0;
          }
          for (let i = start; i < chunk.length; i++) {
            tail = (tail << 8) | chunk[i]!;
            // Match the SDK's LF LF, CR CR and CRLF CRLF event delimiters.
            if ((tail & 0xffff) !== 0x0a0a && (tail & 0xffff) !== 0x0d0d && tail !== 0x0d0a0d0a) continue;
            let event = chunk.subarray(start, i + 1);
            start = i + 1;
            tail = 0;
            if (used) {
              append(event);
              event = pending.subarray(0, used);
              pending = new Uint8Array(0);
              used = 0;
            }
            if (event.length > MAX_IMAGE_EVENT_BYTES) throw invalidImageSize();
            // The final tool item can be followed by only this sentinel.
            // Close even if the provider leaves the socket open.
            if (event.length <= 64 && /^data:\s*\[DONE\]\s*$/.test(new TextDecoder().decode(event))) {
              stop();
              controller.close();
            } else controller.enqueue(event);
            return;
          }
          append(chunk.subarray(start));
          start = chunk.length;
        }
        if (!stopped && used) controller.enqueue(pending.subarray(0, used));
        stop();
        controller.close();
      } catch (error) {
        stop();
        throw error;
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 });
}

function decodeGeneratedImage(value: string): Buffer {
  const encoded = value.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
  // A whole-string quantified match can exhaust V8's regexp stack on the
  // multi-megabyte strings returned by the image tool. Search for an invalid
  // character instead; neither this scan nor the bounded padding match needs
  // a backtracking stack proportional to the image size.
  const payload = encoded.replace(/={1,2}$/, "");
  if (!payload || payload.length % 4 === 1 ||
      (payload.length !== encoded.length && encoded.length % 4 !== 0) || /[^a-z0-9+/]/i.test(payload)) {
    throw new ArtifactImageServiceError(
      502,
      "image_generation_invalid_result",
      "The image provider returned an invalid image.",
    );
  }
  if (Math.floor(payload.length * 3 / 4) > MAX_GENERATED_IMAGE_BYTES) throw invalidImageSize();
  return Buffer.from(encoded, "base64");
}

/**
 * Invoke the same Responses image tool used by Garden chat, but return a
 * server-side buffer so the result can cross the artifact import boundary.
 *
 * The call streams for a reason that is not about latency: the upstream emits
 * the rendered image on `response.output_item.done` and then completes with an
 * empty `output` array, so a non-streaming read of the final response object
 * sees a successful turn carrying no image at all. Garden chat already consumes
 * the item events; this does the same rather than trusting the aggregate.
 */
interface GenerateArtifactImageInput {
  userId?: number | null;
  baseURL: string;
  prompt: string;
  sourceImage?: { dataUrl: string } | null;
  /**
   * References when one is not enough. The Wardrobe agent's modeled shot needs
   * two — the person and the garment — and an outfit needs one per piece, so the
   * single-reference field is the common case rather than the only one. When
   * both are given the list wins; order is preserved, because a prompt that says
   * "the person in Image 1 wearing Image 2" is reading positions.
   */
  sourceImages?: ReadonlyArray<{ dataUrl: string }>;
  /** Requested output size. Defaults to letting the model pick. */
  size?: GeneratedImageSize;
  signal?: AbortSignal;
}

export async function generateArtifactImage(input: GenerateArtifactImageInput): Promise<ImageGenerationResult> {
  const deadline = AbortSignal.timeout(IMAGE_GENERATION_TIMEOUT_MS);
  const signal = AbortSignal.any([
    deadline,
    ...(input.signal ? [input.signal] : []),
  ]);
  // The image tool can fail inside an otherwise successful Responses stream.
  // The SDK cannot retry that event. Retry this transient upstream failure once
  // before the caller switches providers; never retry decoding or persistence.
  for (let attempt = 0; ; attempt++) {
    try {
      signal.throwIfAborted();
      return await generateArtifactImageAttempt({ ...input, signal });
    } catch (error) {
      input.signal?.throwIfAborted();
      if (deadline.aborted) {
        throw new ArtifactImageServiceError(504, "image_generation_timeout",
          "The image provider didn’t finish within six minutes. Try generating the image again.");
      }
      if (attempt === 0 && error instanceof ArtifactImageServiceError &&
          error.code === "image_generation_upstream_internal_error") continue;
      throw error;
    }
  }
}

async function generateArtifactImageAttempt(input: GenerateArtifactImageInput): Promise<ImageGenerationResult> {
  const content: Array<
    | { type: "input_text"; text: string }
    | { type: "input_image"; image_url: string; detail: "auto" }
  > = [{ type: "input_text", text: input.prompt }];
  const references =
    input.sourceImages && input.sourceImages.length
      ? input.sourceImages
      : input.sourceImage
        ? [input.sourceImage]
        : [];
  for (const reference of references) {
    content.push({ type: "input_image", image_url: reference.dataUrl, detail: "auto" });
  }
  const messages: EasyInputMessage[] = [
    {
      type: "message",
      role: "user",
      content,
    },
  ];
  const client = new OpenAI({
    baseURL: input.baseURL,
    apiKey: process.env.OPENAI_API_KEY || "local",
    logLevel: "off",
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (!response.ok || !response.body) return response;
      return new Response(imageEvents(response.body, input.signal), response);
    },
  });

  let stream;
  try {
    stream = await client.responses.create({
      model: DEFAULT_MODEL,
      instructions:
        renderSystemPrompt("image-generation-instructions", input.userId, {  }),
      input: messages,
      stream: true,
      store: false,
      tools: [
        {
          type: "image_generation",
          action: references.length ? "edit" : "generate",
          background: "auto",
          output_format: "png",
          quality: "auto",
          size: input.size ?? "auto",
        },
      ],
      tool_choice: { type: "image_generation" },
    }, { signal: input.signal, timeout: IMAGE_GENERATION_TIMEOUT_MS });
  } catch (error) {
    // The provider's own reason is the only thing that tells a person what to
    // do next — a quota that resets on Thursday needs a different response than
    // a model that cannot draw at all. Collapsing every failure into one
    // sentence hid exactly that, so the upstream status and message are kept.
    throw imageProviderError(error);
  }

  let generated: { result: string; id: string | null } | null = null;
  // A preview can precede a refusal. Only a final tool result is an image
  // that Spaces or a chat artifact can publish.
  let refusal: string | null = null;
  let usage: unknown;
  try {
    for await (const event of stream) {
      if (event.type === "response.completed") {
        usage = event.response.usage;
        generated ??= imageResultFromOutput(event.response.output);
        break;
      }
      if (event.type === "response.output_item.done" && !generated) {
        generated = imageResultFromItem(event.item);
      } else if (event.type === "response.incomplete") {
        refusal = "Image generation stopped before the image was complete. Try generating it again.";
        break;
      } else if (event.type === "response.failed" || event.type === "error") {
        const record = event as unknown as Record<string, unknown>;
        const response = record.response as { error?: { message?: unknown } } | undefined;
        const message = response?.error?.message ?? record.message;
        if (typeof message === "string" && message.trim()) refusal = message.trim();
        break;
      }
    }
  } catch (error) {
    input.signal?.throwIfAborted();
    if (!generated) throw imageProviderError(error);
  }

  input.signal?.throwIfAborted();
  if (!generated && refusal && /maximum call stack size exceeded/i.test(refusal)) {
    throw new ArtifactImageServiceError(502, "image_generation_upstream_internal_error", refusal);
  }
  if (!generated) {
    throw new ArtifactImageServiceError(
      502,
      "image_generation_empty",
      refusal ?? "The image provider did not return an image.",
    );
  }
  return {
    buffer: decodeGeneratedImage(generated.result),
    providerItemId: generated.id,
    ...(usage ? { usage } : {}),
  };
}

/** Import an in-memory raster as a normal, verified, durable image artifact. */
export async function importArtifactImage(input: {
  context: ArtifactContext;
  buffer: Buffer;
  title: string;
  filename?: string;
  parentArtifactId?: string | null;
  assistantMessageId?: number | null;
  toolCallId?: string | null;
  metadata?: Record<string, unknown>;
  sourceTool: "artifact_image_generate" | "artifact_image_edit" | "artifact_image_upload" | "breadboard_use" | "browser_terminal";
  beforePublish?: () => void;
  scrubProvenance?: boolean;
}): Promise<ArtifactRow> {
  // Keep generated bytes inside Breadboard-owned mutable storage. Windows temp
  // roots can be junctioned, scanned, or cleaned between the write and the
  // verified import boundary, which previously surfaced as a false 404.
  const stagingParent = path.join(dashboardDataDir(), "artifact-image-staging");
  fs.mkdirSync(stagingParent, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(stagingParent, "import-"));
  const stagedName = (input.filename ?? "image.png")
    .replace(/[^a-z0-9._-]+/gi, "-")
    .replace(/^\.+/, "")
    .slice(0, 120) || "image.png";
  const stagedFile = path.join(stagingRoot, stagedName);
  try {
    fs.writeFileSync(stagedFile, input.buffer, { flag: "wx" });
    return await createImportedArtifact({
      userId: input.context.userId,
      runtimeSessionId: input.context.runtimeSessionId,
      hermesSessionId: input.context.hermesSessionId,
      conversationId: input.context.conversationId,
      clusterId: input.context.clusterId,
      runId: input.context.runId,
      assistantMessageId: input.assistantMessageId ?? null,
      toolCallId: input.toolCallId ?? null,
      surface: input.context.surface,
      kind: "image",
      title: input.title,
      filename: input.filename ?? "image.png",
      authorizedRoot: stagingRoot,
      filePath: stagedName,
      parentArtifactId: input.parentArtifactId ?? null,
      metadata: input.metadata,
      sourceHermesTool: input.sourceTool,
      scrubProvenance: input.scrubProvenance,
      beforePublish: input.beforePublish,
    });
  } finally {
    // A scanner can briefly retain a handle after the durable copy completes.
    // Cleanup is expendable and must not turn a verified artifact into a failed
    // tool call, so give Windows its bounded retry window and then leave the
    // unique staging directory for later housekeeping if it is still locked.
    try {
      fs.rmSync(stagingRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {
      // Best-effort cleanup only; the durable artifact is already independent.
    }
  }
}
