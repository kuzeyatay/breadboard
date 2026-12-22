// Typed client for the screenpipe engine's loopback HTTP API.
//
// Only the read endpoints Recall actually exposes are modelled here, plus the
// two audio-capture controls. Everything that can act on the computer — UI
// element automation, pipe execution, the enterprise gateway — is deliberately
// absent: a capability Breadboard does not call is a capability that cannot
// leak through a prompt.

import { setTimeout as delay } from "node:timers/promises";
import { resolveRecallApiKey } from "./api-key.ts";
import { getRecallConfig, type RecallConfig } from "./config.ts";
import { RecallError } from "./errors.ts";
import { invalidateRecorderProbes, statusHealth } from "./health-probes.ts";

export interface RecallHealth {
  status: string;
  statusCode?: number;
  message?: string;
  frameStatus?: string;
  audioStatus?: string;
  lastFrameTimestamp?: string | null;
  lastAudioTimestamp?: string | null;
  monitors?: string[];
}

export interface RecallSearchHit {
  type: string;
  timestamp: string | null;
  appName: string | null;
  windowName: string | null;
  text: string;
  frameId: number | null;
  speaker: string | null;
  /** "a11y" when the text came from the accessibility tree, "ocr" otherwise. */
  textSource: string | null;
}

export interface RecallSearchPage {
  hits: RecallSearchHit[];
  total: number | null;
  /** True when the engine reported more rows past this page. */
  hasMore: boolean;
}

export interface RecallSearchQuery {
  query?: string;
  contentType?: "all" | "ocr" | "audio";
  limit?: number;
  offset?: number;
  startTime?: string;
  endTime?: string;
  appName?: string;
  windowName?: string;
}

export interface RecallMeeting {
  id: number;
  title: string | null;
  app: string | null;
  attendees: string[];
  startedAt: string | null;
  endedAt: string | null;
  note: string | null;
}

export interface RecallTranscriptSegment {
  speaker: string | null;
  text: string;
  timestamp: string | null;
}

export interface RecallDevice {
  name: string;
  isDefault: boolean;
}

/**
 * Time expressions the engine understands, plus the everyday words a model
 * reaches for that it does not. Normalizing here keeps a natural phrasing from
 * turning into a 400 the model then "explains" as an empty history.
 */
export function normalizeTimeExpression(input: string | undefined | null): string | undefined {
  if (input === undefined || input === null) return undefined;
  const value = String(input).trim();
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if (lower === "yesterday") return "1d ago";
  if (lower === "today") return "0d ago";
  if (lower === "now") return "now";
  // Bare calendar date → start of that day, UTC, which is what the engine's
  // flexible datetime parser accepts.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00Z`;
  return value;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new RecallError("engine_rejected", { detail: "Expected a JSON object from the engine." });
  }
  return value;
}

function readRows(value: unknown, legacyKey?: string): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  const record = readRecord(value);
  const rows = Array.isArray(record.data) ? record.data : legacyKey && record[legacyKey];
  return Array.isArray(rows) ? rows.filter(isRecord) : [];
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => asString(item)).filter((item): item is string => item !== null);
  }
  const single = asString(value);
  if (!single) return [];
  return single
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

// Health contains device and status metadata. History can include up to 100
// over-fetched OCR results, meeting transcripts, or a full activity summary.
const MAX_HEALTH_BYTES = 1024 * 1024;
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;

// Screenpipe admits as few as one uncached search. A recommendation alone
// can ask for recent history and two topics concurrently. Serialize just
// /search per recorder, without sharing any response or credential.
const searchQueues = new Map<string, Set<() => void>>();
const MAX_WAITING_SEARCHES = 12;

async function takeSearchTurn(baseUrl: string, signal: AbortSignal): Promise<() => void> {
  const queue = searchQueues.get(baseUrl) ?? new Set<() => void>();
  const release = () => {
    const next = queue.values().next().value;
    if (next) {
      queue.delete(next);
      next();
    } else searchQueues.delete(baseUrl);
  };
  if (!searchQueues.has(baseUrl)) {
    searchQueues.set(baseUrl, queue);
    return release;
  }
  if (signal.aborted || queue.size >= MAX_WAITING_SEARCHES) throw new RecallError("engine_busy");
  return new Promise((resolve, reject) => {
    const cancel = () => {
      queue.delete(grant);
      reject(new RecallError("engine_busy"));
    };
    const grant = () => {
      signal.removeEventListener("abort", cancel);
      resolve(release);
    };
    queue.add(grant);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function readRecorderText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    // Fetch decompresses the stream. Only an unencoded Content-Length can
    // rule out the reply before reading its decoded bytes.
    const declared = response.headers.get("content-encoding") ? 0 : Number(response.headers.get("content-length")) || 0;
    if (declared <= maxBytes) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        bytes += value.byteLength;
        if (bytes > maxBytes) break;
        text += decoder.decode(value, { stream: true });
      }
    }
    void reader.cancel().catch(() => undefined);
    throw new RecallError("engine_rejected", { detail: "Recorder JSON exceeded the response size limit." });
  } finally {
    reader.releaseLock();
  }
}

export class RecallClient {
  private readonly config: RecallConfig;
  /** Resolved lazily and remembered: the key outlives any one request. */
  private apiKey: string | null | undefined;

  constructor(config: RecallConfig = getRecallConfig()) {
    this.config = config;
  }

  /**
   * Every endpoint but /health needs this. A client built before the engine
   * was ever started has no key to find, so it is resolved per instance rather
   * than at construction — by the time a read happens, the launcher has
   * written one.
   */
  private authorization(): Record<string, string> {
    // A status probe may precede the first start that creates the key.
    if (!this.apiKey) this.apiKey = resolveRecallApiKey(this.config);
    return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
  }

  private async request(
    endpoint: string,
    {
      method = "GET",
      body,
      timeoutMs,
    }: { method?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<unknown> {
    const url = `${this.config.baseUrl}${endpoint}`;
    const route = endpoint.split("?", 1)[0];
    const search = method === "GET" && route === "/search";
    const budget = timeoutMs ?? this.config.requestTimeoutMs;
    const deadline = performance.now() + budget;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    let release: (() => void) | undefined;
    try {
      if (search) {
        release = await takeSearchTurn(this.config.baseUrl, controller.signal);
        if (controller.signal.aborted || performance.now() >= deadline) throw new RecallError("engine_busy");
      }
      const send = () => fetch(url, {
        method,
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          ...this.authorization(),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      let response = await send();
      // Only the route's overload reply advertises a delay. A 503 from the
      // privacy filter is a rejection and must never trigger a history fallback.
      if (search && response.status === 503 && response.headers.has("retry-after")) {
        void response.body?.cancel().catch(() => undefined);
        const seconds = response.headers.get("retry-after")!.trim();
        const wait = /^\d+$/.test(seconds) ? Number(seconds) * 1000 : Infinity;
        if (wait >= deadline - performance.now()) throw new RecallError("engine_busy");
        try { await delay(wait, undefined, { signal: controller.signal }); }
        catch { throw new RecallError("engine_busy"); }
        if (performance.now() >= deadline) throw new RecallError("engine_busy");
        response = await send();
      }
      if (!response.ok) {
        // An error body may contain screen text or may never finish streaming.
        // The status alone determines the public error.
        void response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) {
          throw new RecallError("engine_auth_failed", { detail: `${method} ${route}` });
        }
        if (search && response.status === 503 && response.headers.has("retry-after")) {
          throw new RecallError("engine_busy");
        }
        throw new RecallError("engine_rejected", {
          detail: `${method} ${route} → HTTP ${response.status}`,
        });
      }

      const text = await readRecorderText(response, endpoint === "/health" ? MAX_HEALTH_BYTES : MAX_HISTORY_BYTES);
      if (!text.trim()) return {};
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new RecallError("engine_rejected", {
          detail: `${method} ${route} → non-JSON body`,
        });
      }
    } catch (error) {
      if (error instanceof RecallError) throw error;
      throw new RecallError("engine_unavailable", {
        detail: `${method} ${route}`,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      release?.();
    }

  }

  /** Pass an owner only for observational status polls. Startup always probes directly. */
  health(owner?: number): Promise<RecallHealth> {
    if (owner === undefined || (this.apiKey && this.apiKey !== this.config.apiKey)) return this.readHealth();
    return statusHealth(owner, this.config, () => this.readHealth());
  }

  private async readHealth(): Promise<RecallHealth> {
    const raw = readRecord(await this.request("/health", {
      timeoutMs: this.config.healthTimeoutMs,
    }));
    return {
      status: asString(raw.status) ?? "unknown",
      statusCode: asNumber(raw.status_code) ?? undefined,
      message: asString(raw.message) ?? undefined,
      frameStatus: asString(raw.frame_status) ?? undefined,
      audioStatus: asString(raw.audio_status) ?? undefined,
      lastFrameTimestamp: asString(raw.last_frame_timestamp),
      lastAudioTimestamp: asString(raw.last_audio_timestamp),
      monitors: asStringList(raw.monitors),
    };
  }

  async search(query: RecallSearchQuery): Promise<RecallSearchPage> {
    const params = new URLSearchParams();
    if (query.query) params.set("q", query.query);
    params.set("content_type", query.contentType ?? "all");
    params.set("limit", String(query.limit ?? 10));
    params.set("offset", String(query.offset ?? 0));
    const startTime = normalizeTimeExpression(query.startTime);
    const endTime = normalizeTimeExpression(query.endTime);
    if (startTime) params.set("start_time", startTime);
    if (endTime) params.set("end_time", endTime);
    if (query.appName) params.set("app_name", query.appName);
    if (query.windowName) params.set("window_name", query.windowName);

    const raw = readRecord(await this.request(`/search?${params.toString()}`));
    const rows = Array.isArray(raw.data) ? raw.data : [];
    const pagination = (raw.pagination ?? {}) as Record<string, unknown>;
    const total = asNumber(pagination.total);
    const limit = query.limit ?? 10;
    const offset = query.offset ?? 0;

    return {
      hits: rows.filter(isRecord).map(row => this.toHit(row)),
      total,
      hasMore: total !== null ? offset + rows.length < total : rows.length >= limit,
    };
  }

  private toHit(row: Record<string, unknown>): RecallSearchHit {
    const content = (row.content ?? {}) as Record<string, unknown>;
    return {
      type: asString(row.type) ?? "unknown",
      timestamp: asString(content.timestamp),
      appName: asString(content.app_name),
      windowName: asString(content.window_name),
      text: asString(content.text) ?? asString(content.transcription) ?? "",
      frameId: asNumber(content.frame_id),
      speaker:
        asString(content.speaker_name) ??
        asString((content.speaker as Record<string, unknown> | undefined)?.name),
      textSource: asString(content.text_source),
    };
  }

  /**
   * The engine's own summary of a period: apps, windows, time spent, key text.
   * Returned as an opaque record because its shape is the engine's to define
   * and Recall only ever hands it onward as compact text.
   */
  async activitySummary(input: {
    startTime: string;
    endTime: string;
    appName?: string;
  }): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    const startTime = normalizeTimeExpression(input.startTime);
    const endTime = normalizeTimeExpression(input.endTime);
    if (!startTime || !endTime) {
      throw new RecallError("invalid_input", { detail: "activity summary needs a time range" });
    }
    params.set("start_time", startTime);
    params.set("end_time", endTime);
    if (input.appName) params.set("app_name", input.appName);
    return readRecord(await this.request(`/activity-summary?${params.toString()}`));
  }

  async meetings(input: {
    query?: string;
    startTime?: string;
    endTime?: string;
    limit?: number;
    offset?: number;
  }): Promise<RecallMeeting[]> {
    const params = new URLSearchParams();
    if (input.query) params.set("q", input.query);
    const startTime = normalizeTimeExpression(input.startTime);
    const endTime = normalizeTimeExpression(input.endTime);
    if (startTime) params.set("start_time", startTime);
    if (endTime) params.set("end_time", endTime);
    params.set("limit", String(input.limit ?? 10));
    params.set("offset", String(input.offset ?? 0));

    const rows = readRows(await this.request(`/meetings?${params.toString()}`), "meetings");
    return rows.map(row => this.toMeeting(row));
  }

  async meeting(id: number): Promise<RecallMeeting> {
    const raw = readRecord(await this.request(`/meetings/${encodeURIComponent(String(id))}`));
    const row = readRecord(raw.data ?? raw.meeting ?? raw);
    return this.toMeeting(row);
  }

  async meetingTranscript(id: number): Promise<RecallTranscriptSegment[]> {
    const rows = readRows(await this.request(
      `/meetings/${encodeURIComponent(String(id))}/transcript`,
    ), "segments");
    return rows.map(row => ({
      speaker: asString(row.speakerName) ?? asString(row.speaker) ?? asString(row.speaker_name),
      text: asString(row.transcript) ?? asString(row.text) ?? asString(row.transcription) ?? "",
      timestamp: asString(row.capturedAt) ?? asString(row.timestamp) ?? asString(row.start_time),
    }));
  }

  private toMeeting(row: Record<string, unknown>): RecallMeeting {
    return {
      id: asNumber(row.id) ?? 0,
      title: asString(row.title),
      app: asString(row.meeting_app) ?? asString(row.app),
      attendees: asStringList(row.attendees),
      startedAt: asString(row.meeting_start) ?? asString(row.start_time),
      endedAt: asString(row.meeting_end) ?? asString(row.end_time),
      note: asString(row.note),
    };
  }

  /** Full accessibility text and URLs for one captured moment. */
  async frameContext(frameId: number): Promise<Record<string, unknown>> {
    return readRecord(await this.request(
      `/frames/${encodeURIComponent(String(frameId))}/context`,
    ));
  }

  async audioDevices(): Promise<RecallDevice[]> {
    const rows = readRows(await this.request("/audio/list"));
    return rows.map((row) => {
      return {
        name: asString(row.name) ?? asString(row.device) ?? "unknown device",
        isDefault: row.is_default === true || row.default === true,
      };
    });
  }

  async monitors(): Promise<RecallDevice[]> {
    const rows = readRows(await this.request("/vision/list"));
    return rows.map((row) => {
      return {
        name:
          asString(row.name) ??
          asString(row.id) ??
          (asNumber(row.id) !== null ? `monitor ${asNumber(row.id)}` : "unknown monitor"),
        isDefault: row.is_default === true || row.default === true,
      };
    });
  }

  /**
   * Permanently remove everything recorded between two instants, including
   * local video, audio and stills used only by that span. The recorder runs
   * this as one transaction, so callers keep each span short.
   */
  async deleteHistory(start: Date, end: Date): Promise<void> {
    await this.request("/data/delete-range", {
      method: "POST",
      body: { start: start.toISOString(), end: end.toISOString(), local_only: true },
      timeoutMs: 120_000,
    });
  }

  /** Start or stop microphone capture. Screen capture is not affected. */
  async setAudioCapture(enabled: boolean): Promise<void> {
    await this.request(enabled ? "/audio/start" : "/audio/stop", { method: "POST" })
      .finally(invalidateRecorderProbes);
  }
}

export function recallClient(config?: RecallConfig): RecallClient {
  return new RecallClient(config ?? getRecallConfig());
}
