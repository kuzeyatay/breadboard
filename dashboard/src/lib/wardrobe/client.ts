// Typed access to the Wardrobe app's own `/api/import/*` endpoints.
//
// Everything here is the clone's protocol, not Breadboard's — the shapes are
// what `scripts/import-job-api.mjs` returns, and the only job of this module is
// to stop the run manager from spelling any of it out twice. Nothing is
// validated beyond what the caller has to branch on, because the server on the
// other end is the one Breadboard just started.

import { readRuntimeResponseBytes, readRuntimeResponseJson, RuntimeResponseFormatError } from "../runtime-response-json.ts";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_JOB_BYTES = 8 * 1024 * 1024;
const MAX_ASSET_BYTES = 40 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;

export type StageName = "crop" | "garment" | "modeled";

export type StageStatus =
  | "pending"
  | "queued"
  | "processing"
  | "review"
  | "approved"
  | "rejected"
  | "failed";

export interface JobStage {
  status: StageStatus;
  decision: "approved" | "rejected" | null;
  attempts: number;
  assetUrl: string | null;
  failedAssetUrl: string | null;
  error: string | null;
  prompt: string | null;
  updatedAt: string | null;
}

export interface JobMetadata {
  name: string;
  part: string;
  color: string;
  secondaryColor: string | null;
  tags: string[];
}

export interface ImportJob {
  id: string;
  status: "active" | "complete";
  metadata: JobMetadata;
  stages: Record<StageName, JobStage>;
  createdAt: string;
  updatedAt: string;
  originalAssetUrl?: string;
}

export interface LibraryItem {
  id: string;
  name: string;
  part: string;
  color: string;
  secondaryColor: string | null;
  tags: string[];
  image: string;
  thumbnail: string;
  modeledImage: string | null;
  importJobId: string;
}

export interface WardrobeConfig {
  ready: boolean;
  hasApiKey: boolean;
  hasModelReference: boolean;
  modelReference: string;
}

export class WardrobeApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "WardrobeApiError";
    this.status = status;
  }
}

async function errorDetail(response: Response): Promise<string | null> {
  try {
    const parsed = await readRuntimeResponseJson(response, MAX_ERROR_BYTES, "Wardrobe") as { error?: unknown };
    return typeof parsed?.error === "string" ? parsed.error : null;
  } catch {
    // The HTTP status still identifies a failed or incomplete error reply.
    return null;
  }
}

async function replyBytes(response: Response, maximumBytes: number): Promise<Uint8Array> {
  try {
    return await readRuntimeResponseBytes(response, maximumBytes, "Wardrobe");
  } catch (error) {
    if (error instanceof RuntimeResponseFormatError) throw new WardrobeApiError(502, error.message);
    throw error;
  }
}

async function call<T>(
  baseUrl: string,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(init.signal?.reason);
  init.signal?.addEventListener("abort", abort, { once: true });
  if (init.signal?.aborted) abort();
  const timer = setTimeout(
    () => controller.abort(new WardrobeApiError(504, "The Wardrobe request timed out.")),
    init.timeoutMs ?? REQUEST_TIMEOUT_MS,
  );
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      headers: init.body
        ? { "content-type": "application/json", ...init.headers }
        : init.headers,
    });
    if (!response.ok) {
      const message = (await errorDetail(response)) ?? `Wardrobe request failed (${response.status})`;
      throw new WardrobeApiError(response.status, message);
    }
    const bytes = await replyBytes(response, MAX_JOB_BYTES);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return (text ? JSON.parse(text) : null) as T;
    } catch {
      throw new WardrobeApiError(502, "Wardrobe returned invalid JSON.");
    }
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", abort);
  }
}

export function config(baseUrl: string, signal?: AbortSignal): Promise<WardrobeConfig> {
  return call<WardrobeConfig>(baseUrl, "/api/import/config", {
    timeoutMs: 5_000,
    signal,
  });
}

/**
 * Hand one photo to the detector. The response is one job per garment found —
 * zero is a normal answer, not an error, for a photo with no clothes in it.
 *
 * Detection is a vision call, so it is given a much longer window than the
 * bookkeeping endpoints.
 */
export function createJobs(
  baseUrl: string,
  imageDataUrl: string,
  signal?: AbortSignal,
): Promise<{ jobs: ImportJob[]; noClothingDetected: boolean }> {
  return call(baseUrl, "/api/import/jobs", {
    method: "POST",
    body: JSON.stringify({ imageDataUrl }),
    timeoutMs: 180_000,
    signal,
  });
}

export function getJob(
  baseUrl: string,
  jobId: string,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<ImportJob> {
  return call<ImportJob>(baseUrl, `/api/import/jobs/${jobId}`, { signal, timeoutMs });
}

export function deleteJob(
  baseUrl: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<unknown> {
  return call(baseUrl, `/api/import/jobs/${jobId}`, {
    method: "DELETE",
    signal,
  });
}

/**
 * Approve or reject a stage. Approving `crop` starts the cutout; approving
 * `garment` files the piece in the library and starts the modeled photo;
 * approving `modeled` attaches that photo and closes the job.
 */
export function decideStage(
  baseUrl: string,
  jobId: string,
  stage: StageName,
  decision: "approve" | "reject",
  signal?: AbortSignal,
): Promise<ImportJob> {
  return call<ImportJob>(
    baseUrl,
    `/api/import/jobs/${jobId}/stages/${stage}/${decision}`,
    {
      method: "POST",
      timeoutMs: 60_000,
      signal,
    },
  );
}

/**
 * Queue a fresh attempt at a stage, optionally under extra direction. This is
 * also how direction reaches a *first* attempt: the clone only takes a prompt
 * here, and queueing the cutout this way means the run pays for one generation
 * rather than a default one it would then have to replace.
 */
export function regenerateStage(
  baseUrl: string,
  jobId: string,
  stage: Exclude<StageName, "crop">,
  prompt: string,
  signal?: AbortSignal,
): Promise<ImportJob> {
  return call<ImportJob>(
    baseUrl,
    `/api/import/jobs/${jobId}/stages/${stage}/regenerate`,
    {
      method: "POST",
      body: JSON.stringify({ prompt: prompt.slice(0, 1_200) }),
      signal,
    },
  );
}

export function library(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<LibraryItem[]> {
  return call<LibraryItem[]>(baseUrl, "/api/import/wardrobe", { signal });
}

/** Read one of the clone's own images back, for saving as an artifact. */
export async function fetchAsset(
  baseUrl: string,
  assetPath: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(`${baseUrl}${assetPath}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new WardrobeApiError(
        response.status,
        `Could not read ${assetPath}.`,
      );
    }
    const bytes = await replyBytes(response, MAX_ASSET_BYTES);
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

const SETTLED: StageStatus[] = ["review", "approved", "rejected", "failed"];

function waitForPoll(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new DOMException("The wardrobe import was stopped.", "AbortError"),
    );
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, milliseconds);
    function finish() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(
        new DOMException("The wardrobe import was stopped.", "AbortError"),
      );
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Wait for a stage to stop moving.
 *
 * The clone's generation is fire-and-forget — the POST that starts it returns
 * immediately and the outcome only shows up in the job record — so polling is
 * the protocol rather than a workaround. Returns the job as soon as the stage
 * reaches a state a decision can be made about, and throws on the deadline so a
 * provider that never answers ends the item instead of the run.
 */
export async function waitForStage(input: {
  baseUrl: string;
  jobId: string;
  stage: StageName;
  timeoutMs: number;
  pollMs?: number;
  aborted: () => boolean;
  signal?: AbortSignal;
  onProgress?: (job: ImportJob) => void;
}): Promise<ImportJob> {
  const deadline = performance.now() + input.timeoutMs;
  let lastStatus: StageStatus | null = null;
  let name = "";
  function timeoutError() {
    return new WardrobeApiError(504, `The ${input.stage} stage did not finish in time${name ? ` for “${name}”` : ""}.`);
  }
  for (;;) {
    if (input.aborted())
      throw new WardrobeApiError(499, "The import was stopped.");
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw timeoutError();
    const job = await getJob(input.baseUrl, input.jobId, input.signal, Math.min(REQUEST_TIMEOUT_MS, remaining));
    name = job?.metadata?.name ?? "";
    if (performance.now() >= deadline) throw timeoutError();
    const status = job?.stages?.[input.stage]?.status;
    if (!status) throw new WardrobeApiError(502, `Wardrobe returned no status for the ${input.stage} stage.`);
    if (status !== lastStatus) {
      lastStatus = status;
      input.onProgress?.(job);
    }
    if (SETTLED.includes(status)) return job;
    await waitForPoll(Math.min(input.pollMs ?? 1_500, Math.ceil(deadline - performance.now())), input.signal);
  }
}
