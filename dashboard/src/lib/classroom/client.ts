// Typed access to the OpenMAIC server this integration stands on.
//
// Three routes, all read from the clone's `app/api/`:
//   POST /api/generate-classroom          → 202 { jobId, pollUrl, pollIntervalMs }
//   GET  /api/generate-classroom/[jobId]  → the job's step, progress, and result
//   GET  /api/classroom?id=               → the persisted classroom (stage + scenes)
// plus GET /api/health, which is what "ready" means for the service.
//
// Every response is unwrapped from OpenMAIC's `{ success, data }` envelope here,
// so the run manager reads plain objects and the envelope is one fact in one
// place. `tests/classroom-agent.test.mjs` reads the clone and asserts these
// routes and fields still exist.

import { readRuntimeResponseJson, RuntimeResponseFormatError } from "../runtime-response-json.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_JOB_BYTES = 8 * 1024 * 1024;
const MAX_CLASSROOM_BYTES = 64 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;

export interface ClassroomJobRequest {
  requirement: string;
  pdfContent?: { text: string; images: string[] };
  enableWebSearch?: boolean;
  enableImageGeneration?: boolean;
  enableTTS?: boolean;
  agentMode?: "default" | "generate";
}

export interface ClassroomJobStart {
  jobId: string;
  pollIntervalMs: number;
}

export interface ClassroomJobSnapshot {
  jobId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  step: string;
  progress: number;
  message: string;
  scenesGenerated: number;
  totalScenes: number | null;
  result: { classroomId: string; url: string; scenesCount: number } | null;
  error: string | null;
  done: boolean;
}

export interface ClassroomDocument {
  id: string;
  stage: Record<string, unknown>;
  scenes: unknown[];
  createdAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function envelope(response: Response, maximumBytes = MAX_JOB_BYTES): Promise<Record<string, unknown>> {
  let body: Record<string, unknown>;
  try {
    body = record(await readRuntimeResponseJson(response, response.ok ? maximumBytes : MAX_ERROR_BYTES, "OpenMAIC"));
  } catch (error) {
    if (response.ok || !(error instanceof RuntimeResponseFormatError)) throw error;
    body = {};
  }
  if (!response.ok || body.success === false) {
    const message =
      text(body.error) ||
      text(record(body.error).message) ||
      `OpenMAIC answered ${response.status}.`;
    throw new Error(message);
  }
  // Successful answers are { success: true, ...fields } — the fields sit
  // beside the flag, not under a `data` key.
  return body;
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

export async function health(baseUrl: string, signal?: AbortSignal): Promise<{ version: string }> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await request(`${baseUrl}/api/health`, {
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = await envelope(response);
  if (data.success !== true || data.status !== "ok" || !text(data.version)) {
    throw new Error("OpenMAIC returned an invalid health response.");
  }
  return { version: text(data.version) };
}

export async function startClassroomJob(
  baseUrl: string,
  body: ClassroomJobRequest,
): Promise<ClassroomJobStart> {
  const data = await envelope(
    await request(`${baseUrl}/api/generate-classroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const jobId = text(data.jobId);
  if (!jobId) throw new Error("OpenMAIC did not return a generation job id.");
  const pollIntervalMs = count(data.pollIntervalMs);
  return { jobId, pollIntervalMs: pollIntervalMs > 0 ? pollIntervalMs : 5_000 };
}

export async function readClassroomJob(
  baseUrl: string,
  jobId: string,
): Promise<ClassroomJobSnapshot> {
  const data = await envelope(
    await request(`${baseUrl}/api/generate-classroom/${encodeURIComponent(jobId)}`, {
      cache: "no-store",
    }),
  );
  const status = text(data.status);
  if ((data.jobId !== undefined && data.jobId !== jobId) ||
      (status !== "queued" && status !== "running" && status !== "succeeded" && status !== "failed")) {
    throw new Error("OpenMAIC returned an invalid classroom job status.");
  }
  const done = status === "succeeded" || status === "failed";
  if (data.done !== undefined && data.done !== done) {
    throw new Error("OpenMAIC returned inconsistent classroom completion information.");
  }
  const result = record(data.result);
  return {
    jobId,
    status,
    step: text(data.step),
    progress: count(data.progress),
    message: text(data.message),
    scenesGenerated: count(data.scenesGenerated),
    totalScenes: typeof data.totalScenes === "number" ? data.totalScenes : null,
    result: text(result.classroomId)
      ? {
          classroomId: text(result.classroomId),
          url: text(result.url),
          scenesCount: count(result.scenesCount),
        }
      : null,
    error: text(data.error) || null,
    done,
  };
}

export async function readClassroom(
  baseUrl: string,
  classroomId: string,
): Promise<ClassroomDocument> {
  // This one route wraps its answer once more: { success, classroom: {...} }.
  const data = record(
    (
      await envelope(
        await request(`${baseUrl}/api/classroom?id=${encodeURIComponent(classroomId)}`, {
          cache: "no-store",
        }),
        MAX_CLASSROOM_BYTES,
      )
    ).classroom,
  );
  if (!isRecord(data.stage) || !Array.isArray(data.scenes) ||
      (data.id !== undefined && data.id !== classroomId)) {
    throw new Error("OpenMAIC returned an incomplete or mismatched classroom document.");
  }
  return {
    id: classroomId,
    stage: data.stage,
    scenes: data.scenes,
    createdAt: text(data.createdAt),
  };
}
