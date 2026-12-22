if (typeof window !== "undefined") {
  throw new Error("Runtime V2 ingestion compatibility is server-only.");
}

import { emptyIngestTokenUsage, type IngestTokenUsage } from "@/lib/ingest-token-usage";
import { POLL_INTERVAL_MS, waitForQueueCheck } from "@/lib/runtime-v2/ingest-queue";
import { committedFailedIngestionResult, listIngestRecoveries } from "@/lib/runtime-v2/ingest-recovery-store";
import {
  RuntimeJobControlError,
  inspectRuntimeJob,
  readRuntimeJobOutput,
  replayRuntimeJobEvents,
  type RuntimeJobAuthority,
  type RuntimeJobEventRecord,
  type RuntimeJobSnapshot,
  type RuntimePublicStage,
  type RuntimeResourceExhaustionEvidence,
} from "@/lib/supervisor-control";

const SSE_KEEPALIVE_INTERVAL_MS = 15_000;
const MAX_CHECKPOINT_STEP_BYTES = 4 * 1024;
const MAX_RESULT_STRING_BYTES = 64 * 1024;
const MAX_RESULT_TOPICS = 10_000;
const SANITIZED_RUNTIME_FAILURE_MESSAGE = "Runtime job execution failed.";
const PUBLIC_INGEST_VISION_WARNING =
  "Vision processing was incomplete for this document.";
const PUBLIC_INGEST_DOCUMENT_WARNING =
  "Some document content or page previews could not be processed.";
const PUBLIC_INGEST_ARCHIVE_WARNING =
  "Some files in the ZIP were skipped or only partly read. Check the source note for details.";
const PUBLIC_INGEST_ARCHIVE_FAILURE =
  "Garden could not read this ZIP. Try a valid ZIP containing readable PDFs, slides or text files. For scans, turn on OCR and upload again.";
// Nothing produces this any more: an upload that asked for a map and did not
// get one now fails instead of saving a source with a stand-in summary. It
// stays accepted so a job submitted before that change, and finishing after
// it, still parses rather than failing an otherwise-good upload.
const PUBLIC_INGEST_MAP_WARNING =
  "Map generation failed, so the source was saved without extracted lesson topics. You can retry with Learn after upload.";
// Mirrors the worker's fixed wording for a quota/credit refusal. Any other
// failure text is rejected below, so the sanitized boundary stays closed.
const PUBLIC_INGEST_MODEL_QUOTA_FAILURE =
  "The selected model and its fallbacks were rate-limited or out of credits, so the document could not be processed. Add provider credits or wait for the usage limit to reset, or choose another model, then retry the upload.";
const PUBLIC_INGEST_CONCEPT_EXTRACTION_FAILURE =
  "The document was read, but building its summary and concepts failed, so nothing was added to the garden. Resume the upload to try again.";
const PUBLIC_INGEST_FAILURE_MESSAGES = new Set([
  SANITIZED_RUNTIME_FAILURE_MESSAGE,
  PUBLIC_INGEST_ARCHIVE_FAILURE,
  PUBLIC_INGEST_MODEL_QUOTA_FAILURE,
  PUBLIC_INGEST_CONCEPT_EXTRACTION_FAILURE,
]);
const PUBLIC_MODEL_ID_FRAGMENT = "[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}";
const PUBLIC_INGEST_MODEL_QUOTA_FAILURE_PATTERN = new RegExp(
  `^Model ${PUBLIC_MODEL_ID_FRAGMENT} and its fallbacks were rate-limited or out of credits, so the document could not be processed\\. Add provider credits or wait for the usage limit to reset, or choose another model, then retry the upload\\.$`,
  "u",
);
const PUBLIC_INGEST_CONCEPT_EXTRACTION_FAILURE_PATTERN = new RegExp(
  `^The document was read, but model ${PUBLIC_MODEL_ID_FRAGMENT} failed while building its summary and concepts, so nothing was added to the garden\\. Resume the upload to try again\\.$`,
  "u",
);

function isPublicIngestFailureMessage(value: string): boolean {
  return (
    PUBLIC_INGEST_FAILURE_MESSAGES.has(value) ||
    PUBLIC_INGEST_MODEL_QUOTA_FAILURE_PATTERN.test(value) ||
    PUBLIC_INGEST_CONCEPT_EXTRACTION_FAILURE_PATTERN.test(value)
  );
}
// A retained-upload id the worker attaches to a failure (see
// `retainIngestRecovery`); it is an opaque handle for the garden's recovery
// routes, never a path.
const INGEST_RECOVERY_ID = /^rec_[0-9a-f]{32}$/u;
const RESULT_SAFETY_VERDICTS = new Set(["suspicious", "review", "notes", "clean"]);
const RESULT_SAFETY_SEVERITIES = new Set(["critical", "warning", "info"]);
const TERMINAL_JOB_STATES = new Set([
  "cancelled",
  "succeeded",
  "failed",
  "resource_exhausted",
  "interrupted",
  "uncertain",
]);
const CHECKPOINT_STAGES = new Set<RuntimePublicStage>([
  "preparing",
  "working",
  "generating",
  "waiting-external",
  "processing",
  "persisting",
  "finalizing",
  "cancelling",
]);

type WorkerFence = {
  readonly jobId: string;
  readonly attempt: number;
  readonly workerInstanceId: string;
};

type ParsedCheckpoint = {
  readonly revision: number;
  readonly updatedAt: number;
  readonly step: string;
  readonly tokenUsage: IngestTokenUsage | null;
  readonly failure: {
    readonly error: string;
    readonly visionError: string | null;
    readonly recoveryId: string | null;
  } | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function boundedText(value: unknown, maximumBytes: number): value is string {
  return (
    typeof value === "string" &&
    new TextEncoder().encode(value).byteLength <= maximumBytes
  );
}

function safeNonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function safePositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function sameIdentity(value: unknown, fence: WorkerFence): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["jobId", "attempt", "workerInstanceId"]) &&
    value.jobId === fence.jobId &&
    value.attempt === fence.attempt &&
    value.workerInstanceId === fence.workerInstanceId
  );
}

const TOKEN_USAGE_NUMBERS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "reasoningTokens",
  "startedCalls",
  "completedCalls",
  "reportedCalls",
  "unreportedCalls",
  "inFlightCalls",
] as const;

function parseTokenUsage(value: unknown, model: string | null): IngestTokenUsage {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [...TOKEN_USAGE_NUMBERS, "estimated", "model"]) ||
    !boundedText(value.model, 256) ||
    (model !== null && value.model !== model) ||
    typeof value.estimated !== "boolean" ||
    TOKEN_USAGE_NUMBERS.some((field) => !safeNonnegativeInteger(value[field]))
  ) {
    throw new Error("Runtime returned an invalid ingestion token-usage checkpoint.");
  }
  return value as unknown as IngestTokenUsage;
}

function parseCheckpoint(
  content: unknown,
  fence: WorkerFence,
  model: string | null,
): ParsedCheckpoint {
  if (
    !isRecord(content) ||
    !hasExactKeys(content, [
      "protocolVersion",
      "identity",
      "stage",
      "step",
      "tokenUsage",
      "failure",
      "revision",
      "updatedAt",
    ]) ||
    content.protocolVersion !== 1 ||
    !sameIdentity(content.identity, fence) ||
    !CHECKPOINT_STAGES.has(content.stage as RuntimePublicStage) ||
    !boundedText(content.step, MAX_CHECKPOINT_STEP_BYTES) ||
    content.step.length === 0 ||
    !safePositiveInteger(content.revision) ||
    !safePositiveInteger(content.updatedAt)
  ) {
    throw new Error("Runtime returned an invalid ingestion checkpoint envelope.");
  }
  let failure: ParsedCheckpoint["failure"] = null;
  if (content.failure !== null) {
    if (
      !isRecord(content.failure) ||
      // Workers before recovery retention wrote two keys; both shapes are live
      // while a job started under the older worker finishes.
      !(hasExactKeys(content.failure, ["error", "visionError"]) ||
        hasExactKeys(content.failure, ["error", "visionError", "recoveryId"])) ||
      typeof content.failure.error !== "string" ||
      !isPublicIngestFailureMessage(content.failure.error) ||
      (content.failure.visionError !== null &&
        content.failure.visionError !== PUBLIC_INGEST_VISION_WARNING) ||
      !(content.failure.recoveryId === undefined ||
        content.failure.recoveryId === null ||
        (typeof content.failure.recoveryId === "string" &&
          INGEST_RECOVERY_ID.test(content.failure.recoveryId)))
    ) {
      throw new Error("Runtime returned an invalid ingestion failure checkpoint.");
    }
    failure = {
      error: content.failure.error,
      visionError: content.failure.visionError,
      recoveryId:
        typeof content.failure.recoveryId === "string"
          ? content.failure.recoveryId
          : null,
    };
  }
  return {
    revision: content.revision,
    updatedAt: content.updatedAt,
    step: content.step,
    tokenUsage: content.tokenUsage === null
      ? null
      : parseTokenUsage(content.tokenUsage, model),
    failure,
  };
}

const RESULT_KEYS = new Set([
  "success",
  "duplicate",
  "filename",
  "slug",
  "sourceRelPath",
  "wordCount",
  "topicCount",
  "imageCount",
  "figureCount",
  "visualDescriptions",
  "visionError",
  "screenshotWarning",
  "mapGenerationWarning",
  "hiddenContentWarning",
  "hiddenContentVerdict",
  "hiddenContentFindings",
  "mapGenerated",
  "topics",
  "durationMs",
  "tokenUsage",
]);

function optionalBoundedText(value: unknown): boolean {
  return value === undefined || boundedText(value, MAX_RESULT_STRING_BYTES);
}

function optionalExactText(value: unknown, expected: string): boolean {
  return value === undefined || value === expected;
}

function validResultTopic(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["slug", "title", "locations", "action"]) &&
    boundedText(value.slug, 512) &&
    value.slug.length > 0 &&
    boundedText(value.title, MAX_RESULT_STRING_BYTES) &&
    value.title.length > 0 &&
    Array.isArray(value.locations) &&
    value.locations.length <= MAX_RESULT_TOPICS &&
    value.locations.every((location) => boundedText(location, MAX_RESULT_STRING_BYTES)) &&
    (value.action === "created" || value.action === "merged")
  );
}

function validSafetyFinding(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["severity", "type", "where", "detail"]) &&
    RESULT_SAFETY_SEVERITIES.has(value.severity as string) &&
    boundedText(value.type, MAX_RESULT_STRING_BYTES) &&
    boundedText(value.where, MAX_RESULT_STRING_BYTES) &&
    boundedText(value.detail, MAX_RESULT_STRING_BYTES)
  );
}

function validVisualDescriptionCoverage(value: unknown): boolean {
  if (!isRecord(value) || !hasExactKeys(value, ["total", "described", "existing", "unavailable", "pending", "serviceUnavailable", "warnings"])) return false;
  const counts = [value.described, value.existing, value.unavailable, value.pending];
  return safeNonnegativeInteger(value.total) && counts.every(safeNonnegativeInteger) &&
    (counts as number[]).reduce((sum, count) => sum + count, 0) === value.total &&
    typeof value.serviceUnavailable === "boolean" && Array.isArray(value.warnings) &&
    value.warnings.length <= 4 && value.warnings.every(warning => boundedText(warning, MAX_RESULT_STRING_BYTES));
}

function parseIngestionResult(value: unknown, model: string | null): Record<string, unknown> {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !RESULT_KEYS.has(key)) ||
    value.success !== true ||
    !boundedText(value.filename, 512) ||
    !boundedText(value.slug, 512) ||
    !boundedText(value.sourceRelPath, 4 * 1024) ||
    !safeNonnegativeInteger(value.wordCount) ||
    !safeNonnegativeInteger(value.topicCount) ||
    !safeNonnegativeInteger(value.imageCount) ||
    typeof value.mapGenerated !== "boolean" ||
    !safeNonnegativeInteger(value.durationMs) ||
    (value.duplicate !== undefined && typeof value.duplicate !== "boolean") ||
    (value.figureCount !== undefined && !safeNonnegativeInteger(value.figureCount)) ||
    (value.visualDescriptions !== undefined && !validVisualDescriptionCoverage(value.visualDescriptions)) ||
    !optionalExactText(value.visionError, PUBLIC_INGEST_VISION_WARNING) ||
    (!optionalExactText(value.screenshotWarning, PUBLIC_INGEST_DOCUMENT_WARNING) &&
      !(/\.zip$/iu.test(value.filename) && value.screenshotWarning === PUBLIC_INGEST_ARCHIVE_WARNING)) ||
    !optionalExactText(value.mapGenerationWarning, PUBLIC_INGEST_MAP_WARNING) ||
    !optionalBoundedText(value.hiddenContentWarning) ||
    (value.hiddenContentVerdict !== undefined &&
      !RESULT_SAFETY_VERDICTS.has(value.hiddenContentVerdict as string)) ||
    (value.topics !== undefined &&
      (!Array.isArray(value.topics) ||
        value.topics.length > MAX_RESULT_TOPICS ||
        value.topics.length !== value.topicCount ||
        !value.topics.every(validResultTopic))) ||
    (value.hiddenContentFindings !== undefined &&
      (!Array.isArray(value.hiddenContentFindings) ||
        value.hiddenContentFindings.length > MAX_RESULT_TOPICS ||
        !value.hiddenContentFindings.every(validSafetyFinding)))
  ) {
    throw new Error("Runtime returned an invalid ingestion result payload.");
  }
  parseTokenUsage(value.tokenUsage, model);
  return value;
}

function parseResultEnvelope(
  content: unknown,
  fence: WorkerFence,
  completionSequence: number,
  model: string | null,
): Record<string, unknown> {
  if (
    !isRecord(content) ||
    !hasExactKeys(content, [
      "protocolVersion",
      "identity",
      "completionSequence",
      "result",
    ]) ||
    content.protocolVersion !== 1 ||
    !sameIdentity(content.identity, fence) ||
    content.completionSequence !== completionSequence
  ) {
    throw new Error("Runtime returned an invalid ingestion result envelope.");
  }
  return parseIngestionResult(content.result, model);
}

function checkpointFence(event: RuntimeJobEventRecord): WorkerFence | null {
  if (
    event.eventType !== "worker-checkpoint" ||
    event.attempt < 1 ||
    !event.workerInstanceId ||
    event.workerSequence === null
  ) {
    return null;
  }
  return {
    jobId: event.jobId,
    attempt: event.attempt,
    workerInstanceId: event.workerInstanceId,
  };
}

function isCurrentFence(fence: WorkerFence, job: RuntimeJobSnapshot): boolean {
  return (
    fence.jobId === job.jobId &&
    fence.attempt === job.attempt &&
    fence.workerInstanceId === job.workerInstanceId
  );
}

function completionFence(event: RuntimeJobEventRecord): {
  fence: WorkerFence;
  sequence: number;
} | null {
  if (
    event.eventType !== "worker-complete" ||
    event.attempt < 1 ||
    !event.workerInstanceId ||
    event.workerSequence === null
  ) {
    return null;
  }
  return {
    fence: {
      jobId: event.jobId,
      attempt: event.attempt,
      workerInstanceId: event.workerInstanceId,
    },
    sequence: event.workerSequence,
  };
}

function eventResourceExhaustion(
  event: RuntimeJobEventRecord,
): RuntimeResourceExhaustionEvidence | null {
  return event.eventType === "job-resource-exhausted" &&
    "resourceExhaustion" in event.payload
    ? event.payload.resourceExhaustion
    : null;
}

function formatHeadroom(megabytes: number): string {
  const gigabytes = megabytes / 1024;
  return `${gigabytes.toFixed(gigabytes >= 10 ? 0 : 1)} GB`;
}

/**
 * Runtime deliberately sanitizes its terminal message, and a memory denial
 * (the job itself, or the local VLM OCR service it leases) would otherwise
 * reach the upload dialog as "Runtime job execution failed." — nothing a person
 * can act on. The headroom evidence is closed runtime output, so it is safe to
 * show, and "Parse with VLM" is the one upload option that leases a multi-GB
 * local model, so it is named when it was on.
 */
function resourceExhaustedUploadMessage(
  evidence: RuntimeResourceExhaustionEvidence | null,
  parseWithVlm: boolean,
): string {
  const headroom = evidence
    ? `Windows could not reserve enough memory to process this upload ` +
      `(${formatHeadroom(evidence.requiredHeadroomMb)} required, ` +
      `${formatHeadroom(evidence.availableHeadroomMb)} available).`
    : "The Runtime could not reserve enough memory to process this upload.";
  const remedy = parseWithVlm
    ? " The local VLM OCR model needs several GB of free memory on top of the " +
      "Runtime's reserve — close memory-heavy apps or increase the Windows " +
      "paging file and retry, or upload again with \"Parse with VLM\" off."
    : " Close memory-heavy apps or increase the Windows paging file, then retry.";
  return headroom + remedy;
}

function terminalErrorEvent(
  job: RuntimeJobSnapshot,
  tokenUsage: IngestTokenUsage,
  elapsedMs: number,
  failure: ParsedCheckpoint["failure"],
  replayResourceExhaustion: RuntimeResourceExhaustionEvidence | null,
  parseWithVlm: boolean,
): Record<string, unknown> {
  if (job.state === "cancelled") {
    return {
      type: "error",
      error: "Upload canceled",
      canceled: true,
      tokenUsage,
    };
  }
  const resourceExhaustion =
    job.resourceExhaustion ?? replayResourceExhaustion;
  const error =
    job.state === "resource_exhausted"
      ? resourceExhaustedUploadMessage(resourceExhaustion, parseWithVlm)
      : job.failureCode === "SERVICE_DEPENDENCY_UNAVAILABLE"
        ? "The document reader could not start. Check the local VLM OCR installation, then retry the upload."
        : failure?.error || job.failureMessage || "Upload failed";
  return {
    type: "error",
    error,
    ...(job.state === "resource_exhausted"
      ? {
          code: "BREADBOARD_RESOURCE_EXHAUSTED",
          ...(resourceExhaustion ?? { retryable: false }),
        }
      : {}),
    durationMs: elapsedMs,
    tokenUsage,
    ...(failure?.visionError ? { visionError: failure.visionError } : {}),
    ...(job.state === "failed" && failure?.recoveryId
      ? { recoveryId: failure.recoveryId }
      : {}),
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function runtimeControlErrorEvent(
  error: unknown,
  model: string,
  elapsedMs: number,
): Record<string, unknown> {
  const tokenUsage = { ...emptyIngestTokenUsage(), model };
  if (error instanceof RuntimeJobControlError) {
    return {
      type: "error",
      error: error.message,
      ...(error.code === "BREADBOARD_RESOURCE_EXHAUSTED"
        ? {
            code: error.code,
            resource: error.resource,
            requiredHeadroomMb: error.requiredHeadroomMb,
            availableHeadroomMb: error.availableHeadroomMb,
            retryable: false,
          }
        : {}),
      durationMs: elapsedMs,
      tokenUsage,
    };
  }
  return {
    type: "error",
    error: "Upload failed",
    durationMs: elapsedMs,
    tokenUsage,
  };
}

export function createIngestErrorSseResponse(event: Record<string, unknown>): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: ingestSseHeaders() },
  );
}

function ingestSseHeaders(
  jobId?: string,
  metadata?: {
    readonly model: string | null;
    readonly startedAt: number;
    readonly state: RuntimeJobSnapshot["state"];
  },
): HeadersInit {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...(jobId ? { "X-Breadboard-Runtime-Job-Id": jobId } : {}),
    ...(metadata?.model === null || metadata?.model === undefined
      ? {}
      : { "X-Breadboard-Ingest-Model": encodeURIComponent(metadata.model) }),
    ...(metadata
      ? {
          "X-Breadboard-Ingest-Started-At": String(metadata.startedAt),
          "X-Breadboard-Runtime-Job-State": metadata.state,
        }
      : {}),
  };
}

// Different Terminal and Garden views can follow the same upload. Only share
// concurrent controller reads and the next wake-up. Cursors, responses, model
// metadata, keepalives and disconnects belong to each viewer.
type PendingReads = Map<string, Promise<unknown>>;
const polling = globalThis as typeof globalThis & { __breadboardIngestReads?: WeakMap<object, PendingReads> };

function ingestReads(authority: RuntimeJobAuthority, jobId: string, control: object = inspectRuntimeJob) {
  // Separate client modules can have different RuntimeJobControlError classes.
  const clients = polling.__breadboardIngestReads ??= new WeakMap<object, PendingReads>();
  const pending: PendingReads = clients.get(control) ?? new Map();
  clients.set(control, pending);
  const scope = JSON.stringify([authority.userId, authority.gardenId, authority.conversationId, jobId]);
  return function shared<T>(operation: string, read: () => Promise<T>): Promise<T> {
    const key = scope + operation;
    const existing = pending.get(key);
    if (existing) return existing as Promise<T>;
    const request = read().finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}

// A first assignment has no worker events yet. Keep inspecting the current
// state at the regular cadence. On assignment or termination replay the
// complete history immediately, including any events committed in between.
function awaitingFirstWorker(job: RuntimeJobSnapshot): boolean {
  return (job.state === "queued" || job.state === "admitted")
    && job.attempt === 0 && job.lastWorkerSequence === 0;
}

export function createRuntimeIngestSseResponse(input: {
  readonly authority: RuntimeJobAuthority;
  readonly job: RuntimeJobSnapshot;
  readonly signal?: AbortSignal;
  readonly model: string | null;
  readonly startedAt: number;
  /** Whether the upload asked for the local VLM OCR service; names it on a memory denial. */
  readonly parseWithVlm?: boolean;
  readonly control?: {
    readonly replay: typeof replayRuntimeJobEvents;
    readonly inspect: typeof inspectRuntimeJob;
    readonly readOutput: typeof readRuntimeJobOutput;
    readonly wait?: (milliseconds: number) => Promise<void>;
    readonly now?: () => number;
    readonly keepAliveIntervalMs?: number;
  };
}): Response {
  const encoder = new TextEncoder();
  let disconnected = false;
  const runtimeControl = input.control ?? {
    replay: replayRuntimeJobEvents,
    inspect: inspectRuntimeJob,
    readOutput: readRuntimeJobOutput,
  };
  const wait = input.control?.wait ?? delay;
  const shared = ingestReads(input.authority, input.job.jobId, input.control);
  const nextPoll = () => shared("wait", () => wait(POLL_INTERVAL_MS));
  const now = input.control?.now ?? Date.now;
  const keepAliveIntervalMs =
    input.control?.keepAliveIntervalMs ?? SSE_KEEPALIVE_INTERVAL_MS;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const disconnect = () => {
        disconnected = true;
        try { controller.close(); } catch { /* The reader already cancelled. */ }
      };
      if (input.signal?.aborted) return disconnect();
      input.signal?.addEventListener("abort", disconnect, { once: true });
      let closed = false;
      let lastFrameAt = now();
      let cursor = 0;
      let initialRead = true;
      let job = input.job;
      let latestCheckpointRevision = 0;
      let latestStep = "";
      let latestUsageJson = "";
      let resolvedModel = input.model;
      let tokenUsage: IngestTokenUsage = {
        ...emptyIngestTokenUsage(),
        model: input.model ?? "",
      };
      let failure: ParsedCheckpoint["failure"] = null;
      let replayResourceExhaustion: RuntimeResourceExhaustionEvidence | null = null;
      let checkpointed: WorkerFence | null = null;
      let completed: ReturnType<typeof completionFence> = null;
      const enqueue = (frame: string) => {
        if (closed || disconnected) return;
        try {
          controller.enqueue(encoder.encode(frame));
          lastFrameAt = now();
        } catch {
          disconnected = true;
        }
      };
      const send = (event: Record<string, unknown>) => {
        enqueue(`data: ${JSON.stringify(event)}\n\n`);
      };
      const sendKeepAliveIfIdle = () => {
        if (now() - lastFrameAt >= keepAliveIntervalMs) {
          enqueue(": keep-alive\n\n");
        }
      };
      const waitAfterRead = async () => {
        if (!input.control && awaitingFirstWorker(job) && !job.cancellationRequested) {
          const key = "queue:" + JSON.stringify([job.state, job.stage, job.createdAt, job.updatedAt]);
          // Keep the 200 ms progress cadence even if another viewer leaves.
          // Revalidate through the controller at least once every five ticks.
          const deadline = now() + 1_000;
          for (let tick = 1; tick < 5; tick++) {
            const unchanged = await shared(key, () => waitForQueueCheck(input.authority, job));
            if (!unchanged || disconnected || now() >= deadline) return;
            sendKeepAliveIfIdle();
          }
        }
        await nextPoll();
      };
      const drainReplay = async (): Promise<boolean> => {
        let terminal = false;
        let replay;
        do {
          const key = JSON.stringify([cursor, job.attempt, job.workerInstanceId, job.lastWorkerSequence, job.state]);
          replay = await shared("events:" + key, () =>
            runtimeControl.replay(input.authority, input.job.jobId, cursor, 100));
          cursor = replay.nextAfter;
          terminal = replay.terminal;
          for (const event of replay.events) {
            checkpointed = checkpointFence(event) ?? checkpointed;
            completed = completionFence(event) ?? completed;
            replayResourceExhaustion =
              eventResourceExhaustion(event) ?? replayResourceExhaustion;
          }
        } while (replay.hasMore && !disconnected);
        return terminal;
      };
      try {
        while (!disconnected) {
          sendKeepAliveIfIdle();
          const previous = job;
          if (initialRead && !awaitingFirstWorker(previous)) await drainReplay();
          initialRead = false;
          if (disconnected) return;
          job = await shared("inspect", () => runtimeControl.inspect(input.authority, input.job.jobId));
          if (disconnected) return;
          if (job.attempt !== previous.attempt) {
            latestCheckpointRevision = 0;
            failure = null;
          }
          if (job.state === "queued" || job.state === "admitted") {
            const step = job.stage === "waiting-memory"
              ? "Waiting for memory. Processing will continue automatically when enough is available."
              : job.state === "queued" ? "Queued for document processing" : "Starting the document reader.";
            if (step !== latestStep) {
              latestStep = step;
              send({ type: "progress", step, elapsedMs: Date.now() - input.startedAt });
            }
          }
          if (TERMINAL_JOB_STATES.has(job.state)) {
            // Inspect and replay are separate authenticated reads. Drain once
            // more after the terminal snapshot so an event committed between
            // the first replay and inspect cannot be skipped.
            let replayTerminal = false;
            while (!replayTerminal && !disconnected) {
              replayTerminal = await drainReplay();
              if (!replayTerminal && !disconnected) {
                await nextPoll();
                sendKeepAliveIfIdle();
              }
            }
          } else if (!awaitingFirstWorker(job) && (
            awaitingFirstWorker(previous) || previous.attempt !== job.attempt ||
            previous.workerInstanceId !== job.workerInstanceId || previous.lastWorkerSequence !== job.lastWorkerSequence
          )) {
            // Rust stores the event and advances the worker sequence in one
            // transaction. The checkpoint file itself can still change below.
            await drainReplay();
          }
          if (disconnected) return;
          // The worker atomically installs the first checkpoint before it
          // publishes worker-checkpoint. Reading from assignment alone races
          // that install on Windows and can turn a transient sharing conflict
          // into a false terminal upload failure.
          const fence = checkpointed && isCurrentFence(checkpointed, job)
            ? checkpointed
            : null;
          if (fence) {
            try {
              // The worker announces the file once, then replaces it in place.
              // Re-read each tick even if no new progress event was published.
              // A read begun before the terminal status could still return
              // the previous revision, including stale final usage.
              const phase = TERMINAL_JOB_STATES.has(job.state) ? "final" : "live";
              const output = await shared(`checkpoint:${phase}:${job.attempt}:${job.workerInstanceId}`, () =>
                runtimeControl.readOutput(input.authority, input.job.jobId, "checkpoint"));
              if (disconnected) return;
              const checkpoint = parseCheckpoint(
                output.content,
                fence,
                resolvedModel,
              );
              if (checkpoint.revision > latestCheckpointRevision) {
                latestCheckpointRevision = checkpoint.revision;
                if (checkpoint.step !== latestStep) {
                  latestStep = checkpoint.step;
                  send({
                    type: "progress",
                    step: checkpoint.step,
                    elapsedMs: Date.now() - input.startedAt,
                  });
                }
                if (checkpoint.tokenUsage) {
                  resolvedModel ??= checkpoint.tokenUsage.model ?? null;
                  tokenUsage = checkpoint.tokenUsage;
                }
                if (checkpoint.tokenUsage && checkpoint.tokenUsage.startedCalls > 0) {
                  const usageJson = JSON.stringify(checkpoint.tokenUsage);
                  if (usageJson !== latestUsageJson) {
                    latestUsageJson = usageJson;
                    send({ type: "usage", tokenUsage });
                  }
                }
                failure = checkpoint.failure ?? failure;
              }
            } catch (error) {
              if (!(error instanceof RuntimeJobControlError) ||
                  error.code !== "JOB_OUTPUT_NOT_READY") {
                throw error;
              }
            }
          }

          if (TERMINAL_JOB_STATES.has(job.state)) break;
          await waitAfterRead();
        }

        if (disconnected) return;
        if (job.state === "succeeded") {
          const finalCompletion = completed as {
            fence: WorkerFence;
            sequence: number;
          } | null;
          if (!finalCompletion) {
            throw new Error("Runtime completed ingestion without a fenced completion event.");
          }
          const output = await shared("result", () =>
            runtimeControl.readOutput(input.authority, input.job.jobId, "result"));
          const result = parseResultEnvelope(
            output.content,
            finalCompletion.fence,
            finalCompletion.sequence,
            resolvedModel,
          );
          send({ type: "result", ...result });
        } else {
          const committed = job.state === "cancelled"
            ? null
            : committedFailedIngestionResult(input.job.jobId);
          let committedResult: Record<string, unknown> | null = null;
          if (committed !== null) {
            try {
              committedResult = parseIngestionResult(committed, resolvedModel);
            } catch {
              committedResult = null;
            }
          }
          if (committedResult) {
            send({ type: "result", ...committedResult });
          } else if (job.state === "interrupted" || job.state === "uncertain") {
            const gardenId = input.authority.gardenId;
            const saved = gardenId && listIngestRecoveries({ gardenId }).find(record =>
              record.failedJobId === job.jobId && record.userId === input.authority.userId);
            send({
              type: "error", interrupted: true, retryable: false, tokenUsage,
              error: "Document processing was interrupted.",
              ...(saved ? { recoveryId: saved.recoveryId } : {}),
            });
          } else {
            send(terminalErrorEvent(job, tokenUsage, Date.now() - input.startedAt,
              failure, replayResourceExhaustion, input.parseWithVlm === true));
          }
        }
      } catch (error) {
        if (!disconnected) {
          const event = runtimeControlErrorEvent(error, resolvedModel ?? "", Date.now() - input.startedAt);
          // This stream already has a durable job. Losing the runtime during
          // shutdown ends the connection without deciding the upload's outcome.
          if (error instanceof RuntimeJobControlError &&
              (error.code === "RUNTIME_UNAVAILABLE" || error.code === "RUNTIME_INTERNAL_ERROR")) {
            event.reconnect = true;
          }
          send(event);
        }
      } finally {
        input.signal?.removeEventListener("abort", disconnect);
        if (!disconnected) {
          try {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } catch {
            // The durable job continues after its viewer disconnects.
          }
        }
        closed = true;
      }
    },
    cancel() {
      disconnected = true;
    },
  });
  return new Response(stream, {
    headers: ingestSseHeaders(input.job.jobId, {
      model: input.model,
      startedAt: input.startedAt,
      state: input.job.state,
    }),
  });
}
