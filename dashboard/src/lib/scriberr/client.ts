// Typed, server-only HTTP client for the local Scriberr service.
//
// Endpoints used (Scriberr API v1, verified against the local checkout):
//   GET  /health                                  — no-auth liveness probe
//   POST /api/v1/auth/login                       — JWT login (optional auth mode)
//   POST /api/v1/transcription/upload             — multipart audio upload
//   POST /api/v1/transcription/upload-video       — multipart video upload
//   POST /api/v1/transcription/youtube            — server-side yt-dlp ingestion
//   POST /api/v1/transcription/:id/start          — start transcription (params)
//   GET  /api/v1/transcription/:id/status         — poll job status
//   GET  /api/v1/transcription/:id/transcript     — fetch structured transcript
//   POST /api/v1/transcription/:id/kill           — cancel a running job
//   DELETE /api/v1/transcription/:id              — delete job + media (cleanup)
//
// Authentication: X-API-Key header when SCRIBERR_API_TOKEN is set, otherwise a
// JWT obtained via /auth/login using SCRIBERR_USERNAME/SCRIBERR_PASSWORD.
// Credentials never leave the server.

import fs from "fs";
import { openAsBlob } from "fs";
import path from "path";

import { VideoTranscriptionError } from "./errors.ts";
import { getVideoTranscriptionConfig } from "./config.ts";
import type {
  ScriberrJobSnapshot,
  ScriberrJobStatus,
  ScriberrTranscript,
  ScriberrTranscriptSegment,
  ScriberrTranscriptWord,
} from "./types.ts";

type FetchLike = typeof fetch;
type ScriberrResponse = Pick<Response, "status" | "ok"> & { data: unknown };

export interface ScriberrClientOptions {
  baseUrl: string;
  apiToken?: string | null;
  username?: string | null;
  password?: string | null;
  requestTimeoutMs?: number;
  fetchImpl?: FetchLike;
}

const SCRIBERR_STATUSES: ReadonlySet<string> = new Set([
  "uploaded",
  "pending",
  "processing",
  "completed",
  "failed",
]);
const MAX_SCRIBERR_JSON_BYTES = 16 * 1024 * 1024;

/** Pure normalizer for Scriberr's TranscriptionJob JSON (unit-tested). */
export function normalizeScriberrJob(raw: unknown): ScriberrJobSnapshot {
  if (!raw || typeof raw !== "object") {
    throw new VideoTranscriptionError("scriberr_rejected", {
      detail: "Scriberr returned a non-object job payload",
    });
  }
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  const status = typeof record.status === "string" ? record.status : "";
  if (!id || !SCRIBERR_STATUSES.has(status)) {
    throw new VideoTranscriptionError("scriberr_rejected", {
      detail: `Scriberr job payload missing id/status (status=${status})`,
    });
  }
  const parameters =
    record.parameters && typeof record.parameters === "object"
      ? (record.parameters as Record<string, unknown>)
      : {};
  return {
    id,
    status: status as ScriberrJobStatus,
    title: typeof record.title === "string" ? record.title : null,
    errorMessage:
      typeof record.error_message === "string" && record.error_message.trim()
        ? record.error_message
        : null,
    diarization: record.diarization === true,
    model: typeof parameters.model === "string" ? parameters.model : null,
    modelFamily:
      typeof parameters.model_family === "string" ? parameters.model_family : null,
  };
}

/** Pure normalizer for the transcript endpoint payload (unit-tested). */
export function normalizeScriberrTranscriptPayload(raw: unknown): {
  available: boolean;
  transcript: ScriberrTranscript | null;
} {
  if (!raw || typeof raw !== "object") {
    throw new VideoTranscriptionError("transcript_malformed", {
      detail: "transcript payload was not an object",
    });
  }
  const record = raw as Record<string, unknown>;
  if (record.available !== true || record.transcript == null) {
    return { available: false, transcript: null };
  }
  const body = record.transcript;
  if (typeof body !== "object") {
    throw new VideoTranscriptionError("transcript_malformed", {
      detail: "transcript body was not an object",
    });
  }
  const data = body as Record<string, unknown>;
  const rawSegments = Array.isArray(data.segments) ? data.segments : [];
  const segments: ScriberrTranscriptSegment[] = [];
  for (const entry of rawSegments) {
    if (!entry || typeof entry !== "object") continue;
    const seg = entry as Record<string, unknown>;
    segments.push({
      start: Number(seg.start),
      end: Number(seg.end),
      text: typeof seg.text === "string" ? seg.text : "",
      speaker:
        typeof seg.speaker === "string" && seg.speaker.trim()
          ? seg.speaker.trim()
          : null,
    });
  }
  // `word_segments` is WhisperX's aligned word list, passed through by Scriberr
  // untouched. A backend without word timings simply omits it, so an absent or
  // malformed list is an empty one rather than an error.
  const rawWords = Array.isArray(data.word_segments) ? data.word_segments : [];
  const words: ScriberrTranscriptWord[] = [];
  for (const entry of rawWords) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const text = typeof raw.word === "string" ? raw.word.trim() : "";
    const start = Number(raw.start);
    const end = Number(raw.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    words.push({
      start,
      end,
      word: text,
      speaker:
        typeof raw.speaker === "string" && raw.speaker.trim()
          ? raw.speaker.trim()
          : null,
    });
  }
  return {
    available: true,
    transcript: {
      segments,
      words,
      text: typeof data.text === "string" ? data.text : null,
      language:
        typeof data.language === "string" && data.language.trim()
          ? data.language.trim()
          : null,
      modelUsed:
        typeof data.model_used === "string" && data.model_used.trim()
          ? data.model_used.trim()
          : null,
    },
  };
}

export interface ScriberrStartParams {
  modelFamily?: string;
  model?: string;
  device?: "cpu" | "cuda";
  computeType?: "default" | "float16" | "float32" | "int8";
  batchSize?: number;
  language?: string | null;
  diarize?: boolean;
}

export class ScriberrClient {
  private baseUrl: string;
  private apiToken: string | null;
  private username: string | null;
  private password: string | null;
  private requestTimeoutMs: number;
  private fetchImpl: FetchLike;
  private jwtToken: string | null = null;

  constructor(options: ScriberrClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiToken = options.apiToken ?? null;
    this.username = options.username ?? null;
    this.password = options.password ?? null;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private url(pathname: string): string {
    return `${this.baseUrl}${pathname}`;
  }

  private async login(signal: AbortSignal): Promise<string> {
    if (!this.username || !this.password) {
      throw new VideoTranscriptionError("scriberr_auth_failed", {
        detail: "no API token and no username/password configured",
      });
    }
    let response = await this.rawRequest("POST", "/api/v1/auth/login", {
      json: { username: this.username, password: this.password },
      auth: false,
      signal,
    });
    if (!response.ok) {
      // Breadboard owns a private Scriberr database. On its very first launch
      // there is no account yet, so register the per-install credentials
      // automatically instead of sending the user through Scriberr's UI.
      const statusResponse = await this.rawRequest(
        "GET",
        "/api/v1/auth/registration-status",
        { auth: false, signal },
      );
      const status = statusResponse.data as { registration_enabled?: unknown } | null;
      if (status?.registration_enabled === true) {
        response = await this.rawRequest("POST", "/api/v1/auth/register", {
          json: {
            username: this.username,
            password: this.password,
            confirmPassword: this.password,
          },
          auth: false,
          signal,
        });
      }
      // A concurrent request may have completed registration first. Retry the
      // normal login exactly once in that race.
      if (!response.ok && response.status === 409) {
        response = await this.rawRequest("POST", "/api/v1/auth/login", {
          json: { username: this.username, password: this.password },
          auth: false,
          signal,
        });
      }
      if (!response.ok) {
        throw new VideoTranscriptionError("scriberr_auth_failed", {
          detail: `login/registration returned HTTP ${response.status}`,
        });
      }
    }
    const data = response.data as { token?: unknown } | null;
    if (!data || typeof data.token !== "string" || !data.token) {
      throw new VideoTranscriptionError("scriberr_auth_failed", {
        detail: "login response did not include a token",
      });
    }
    this.jwtToken = data.token;
    return this.jwtToken;
  }

  private async authHeaders(signal: AbortSignal): Promise<Record<string, string>> {
    if (this.apiToken) return { "X-API-Key": this.apiToken };
    const token = this.jwtToken ?? (await this.login(signal));
    return { Authorization: `Bearer ${token}` };
  }

  private async rawRequest(
    method: string,
    pathname: string,
    {
      json,
      body,
      timeoutMs,
      auth = true,
      signal,
      skipBody,
    }: {
      json?: unknown;
      body?: BodyInit;
      timeoutMs?: number;
      auth?: boolean;
      signal?: AbortSignal;
      skipBody?: (response: Response) => boolean;
    } = {},
  ): Promise<ScriberrResponse> {
    const headers: Record<string, string> = {};
    let requestBody: BodyInit | undefined = body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      requestBody = JSON.stringify(json);
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      timeoutMs ?? this.requestTimeoutMs,
    );
    const abortFromCaller = () => controller.abort(signal?.reason);
    if (signal?.aborted) abortFromCaller();
    else signal?.addEventListener("abort", abortFromCaller, { once: true });
    try {
      controller.signal.throwIfAborted();
      if (auth) Object.assign(headers, await this.authHeaders(controller.signal));
      let response = await this.fetchImpl(this.url(pathname), {
        method,
        headers,
        body: requestBody,
        signal: controller.signal,
      });
      // A JWT can expire mid-job; retry exactly once with a fresh login.
      if (auth && response.status === 401 && !this.apiToken && this.jwtToken) {
        await response.body?.cancel().catch(() => undefined);
        if (headers.Authorization === `Bearer ${this.jwtToken}`) this.jwtToken = null;
        const retryHeaders = { ...headers, ...(await this.authHeaders(controller.signal)) };
        response = await this.fetchImpl(this.url(pathname), {
          method,
          headers: retryHeaders,
          body: requestBody,
          signal: controller.signal,
        });
      }
      let data: unknown = null;
      if ((!auth && !response.ok) || response.status === 401 || response.status === 403 || skipBody?.(response)) {
        await response.body?.cancel().catch(() => undefined);
      } else {
        data = await this.readJsonBounded(response, pathname);
      }
      return { status: response.status, ok: response.ok, data };
    } catch (error) {
      if (signal?.aborted) throw new VideoTranscriptionError("cancelled", { cause: error });
      if (controller.signal.aborted) {
        throw new VideoTranscriptionError("scriberr_unavailable", {
          detail: `request to Scriberr timed out (${pathname})`,
          cause: error,
        });
      }
      if (error instanceof VideoTranscriptionError) throw error;
      throw new VideoTranscriptionError("scriberr_unavailable", {
        detail: `request to Scriberr failed (${pathname})`,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  private async readJsonBounded(response: Response, context: string): Promise<unknown> {
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_SCRIBERR_JSON_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new VideoTranscriptionError("scriberr_rejected", {
            detail: `${context}: response exceeded the bounded JSON limit`,
          });
        }
        chunks.push(value);
      }
    }
    const text = Buffer.concat(chunks, total).toString("utf8");
    return text ? (() => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return null;
      }
    })() : null;
  }

  private expectJson(response: ScriberrResponse, context: string): unknown {
    if (response.status === 401 || response.status === 403) {
      throw new VideoTranscriptionError("scriberr_auth_failed", {
        detail: `${context}: HTTP ${response.status}`,
      });
    }
    const data = response.data;
    if (!response.ok) {
      const message =
        data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
          ? ((data as { error: string }).error)
          : `HTTP ${response.status}`;
      throw new VideoTranscriptionError("scriberr_rejected", {
        detail: `${context}: ${message.slice(0, 300)}`,
      });
    }
    return data;
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const response = await this.rawRequest("GET", "/health", {
        auth: false,
        skipBody: () => true,
        timeoutMs: Math.min(this.requestTimeoutMs, 10_000),
      });
      if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
      return { ok: true };
    } catch {
      return { ok: false, detail: "unreachable" };
    }
  }

  async uploadVideo({
    filePath,
    filename,
    title,
    timeoutMs,
  }: {
    filePath: string;
    /** Display filename (sanitized) sent to Scriberr; not a disk path. */
    filename: string;
    title?: string | null;
    timeoutMs?: number;
  }): Promise<ScriberrJobSnapshot> {
    if (!fs.existsSync(filePath)) {
      throw new VideoTranscriptionError("media_missing");
    }
    // Stream-backed Blob so large uploads are not buffered in memory.
    const blob = await openAsBlob(filePath);
    const form = new FormData();
    const safeName = filename || `video${path.extname(filePath)}`;
    form.append("video", blob, safeName);
    if (title) form.append("title", title);

    const response = await this.rawRequest("POST", "/api/v1/transcription/upload-video", {
      body: form,
      timeoutMs: timeoutMs ?? Math.max(this.requestTimeoutMs, 600_000),
    });
    return normalizeScriberrJob(this.expectJson(response, "upload-video"));
  }

  /**
   * Upload an audio file. The video editor uses this instead of `uploadVideo`:
   * it has already extracted 16kHz mono from the source for its own silence
   * analysis, and posting that is a tenth of the bytes of the video with none
   * of the decoding repeated on Scriberr's side.
   */
  async uploadAudio({
    filePath,
    filename,
    title,
    timeoutMs,
    signal,
  }: {
    filePath: string;
    /** Display filename (sanitized) sent to Scriberr; not a disk path. */
    filename: string;
    title?: string | null;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<ScriberrJobSnapshot> {
    if (!fs.existsSync(filePath)) {
      throw new VideoTranscriptionError("media_missing");
    }
    const blob = await openAsBlob(filePath);
    const form = new FormData();
    form.append("audio", blob, filename || `audio${path.extname(filePath)}`);
    if (title) form.append("title", title);

    const response = await this.rawRequest("POST", "/api/v1/transcription/upload", {
      body: form,
      timeoutMs: timeoutMs ?? Math.max(this.requestTimeoutMs, 600_000),
      signal,
    });
    return normalizeScriberrJob(this.expectJson(response, "upload"));
  }

  async downloadYouTube({
    url,
    title,
    timeoutMs,
  }: {
    url: string;
    title?: string | null;
    timeoutMs: number;
  }): Promise<ScriberrJobSnapshot> {
    const response = await this.rawRequest("POST", "/api/v1/transcription/youtube", {
      json: title ? { url, title } : { url },
      timeoutMs,
    });
    if (!response.ok && response.status >= 500) {
      // Scriberr wraps yt-dlp failures in a 500 with an error + stderr details.
      const data = response.data as { error?: unknown } | null;
      const message =
        data && typeof data.error === "string" ? data.error : `HTTP ${response.status}`;
      throw new VideoTranscriptionError("youtube_download_failed", {
        detail: `scriberr youtube: ${message.slice(0, 300)}`,
      });
    }
    return normalizeScriberrJob(this.expectJson(response, "youtube"));
  }

  async startTranscription(
    scriberrJobId: string,
    params: ScriberrStartParams,
  ): Promise<ScriberrJobSnapshot> {
    const body: Record<string, unknown> = {
      model_family: params.modelFamily ?? "whisper",
      model: params.model ?? "small",
      batch_size: params.batchSize ?? 4,
      diarize: params.diarize ?? false,
    };
    if ((params.modelFamily ?? "whisper") === "whisper") {
      const device = params.device ?? "cpu";
      // Scriberr defaults to CPU even when CUDA is available. Keep CPU as the
      // portable default, but allow an attested local GPU configuration to
      // select CUDA and its efficient float16 path.
      body.device = device;
      body.compute_type =
        params.computeType ?? (device === "cuda" ? "float16" : "int8");
      body.vad_method = "silero";
    }
    if (params.language) body.language = params.language;
    const response = await this.rawRequest(
      "POST",
      `/api/v1/transcription/${encodeURIComponent(scriberrJobId)}/start`,
      { json: body },
    );
    return normalizeScriberrJob(this.expectJson(response, "start"));
  }

  async getJobStatus(scriberrJobId: string): Promise<ScriberrJobSnapshot> {
    const response = await this.rawRequest(
      "GET",
      `/api/v1/transcription/${encodeURIComponent(scriberrJobId)}/status`,
    );
    return normalizeScriberrJob(this.expectJson(response, "status"));
  }

  async getTranscript(scriberrJobId: string): Promise<{
    available: boolean;
    transcript: ScriberrTranscript | null;
  }> {
    const response = await this.rawRequest(
      "GET",
      `/api/v1/transcription/${encodeURIComponent(scriberrJobId)}/transcript`,
    );
    return normalizeScriberrTranscriptPayload(
      this.expectJson(response, "transcript"),
    );
  }

  /** Cancel a running Scriberr job. 400 "not running" is treated as success. */
  async killJob(scriberrJobId: string): Promise<void> {
    const response = await this.rawRequest(
      "POST",
      `/api/v1/transcription/${encodeURIComponent(scriberrJobId)}/kill`,
      { skipBody: response => response.ok || response.status === 400 || response.status === 404 },
    );
    if (response.ok || response.status === 400 || response.status === 404) return;
    this.expectJson(response, "kill");
  }

  /** Delete the Scriberr job and its media (supported cleanup endpoint). */
  async deleteJob(scriberrJobId: string): Promise<void> {
    const response = await this.rawRequest(
      "DELETE",
      `/api/v1/transcription/${encodeURIComponent(scriberrJobId)}`,
      { skipBody: response => response.ok || response.status === 404 },
    );
    if (response.ok || response.status === 404) return;
    this.expectJson(response, "delete");
  }
}

/**
 * A client built from the validated environment config.
 *
 * It lives here rather than in `instance.ts` so that callers who only need to
 * talk to Scriberr — the video editor, for one — do not drag the job store and
 * the app database in with it.
 */
export function scriberrClientFromConfig(): ScriberrClient {
  const config = getVideoTranscriptionConfig();
  return new ScriberrClient({
    baseUrl: config.scriberrBaseUrl,
    apiToken: config.scriberrApiToken,
    username: config.scriberrUsername,
    password: config.scriberrPassword,
    requestTimeoutMs: config.requestTimeoutMs,
  });
}
