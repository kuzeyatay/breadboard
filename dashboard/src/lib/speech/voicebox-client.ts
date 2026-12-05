import "server-only";

import { RouteError } from "@/lib/server-auth";
import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import {
  acquireServiceLease,
  releaseSupervisorLease,
  SupervisorResourceExhaustedError,
  type SupervisorLease,
} from "@/lib/supervisor-control";
import { parseStartupStatus, type VoiceboxStartupStatus } from "./startup-status";
import { readVoiceboxBody } from "./voicebox-response.ts";

const DEFAULT_VOICEBOX_URL = "http://127.0.0.1:17493";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type { VoiceboxStartupStatus };

export function voiceboxStartupStatus(): VoiceboxStartupStatus | null {
  const statusPath =
    process.env.VOICEBOX_STATUS_PATH?.trim() ||
    path.resolve(process.cwd(), "..", ".runtime", "voicebox", "startup-status.json");
  try {
    return parseStartupStatus(fs.readFileSync(statusPath, "utf8"));
  } catch {
    return null;
  }
}

export function voiceboxBaseUrl(): string {
  const raw = process.env.VOICEBOX_BASE_URL?.trim() || DEFAULT_VOICEBOX_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RouteError(503, "Voicebox is misconfigured: VOICEBOX_BASE_URL is not a valid URL.");
  }
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new RouteError(503, "Voicebox must use a private loopback HTTP address.");
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/+$/, "");
}

function detailMessage(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
  return detailMessage(record.detail) || detailMessage(record.error);
}

function startupFailureMessage(): string | null {
  const startup = voiceboxStartupStatus();
  if (startup?.phase !== "error") return null;
  return startup.message.trim() || null;
}

function acquireVoiceboxLease(signal: AbortSignal): Promise<SupervisorLease | null> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void acquireServiceLease("voicebox", "speech-operation").then(lease => {
      // Runtime can finish a cold start after the HTTP caller has gone away.
      if (signal.aborted) return releaseSupervisorLease(lease);
      resolve(lease);
    }, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function fetchVoicebox(
  pathname: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
  observational = false,
): Promise<Response> {
  if (!pathname.startsWith("/")) throw new RouteError(500, "Invalid Voicebox request path.");
  const controller = new AbortController();
  const callerSignal = init.signal;
  const abortFromCaller = () => controller.abort(new RouteError(499, "The speech request was cancelled."));
  if (callerSignal?.aborted) abortFromCaller();
  else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lease: SupervisorLease | null = null;
  let abortBody: (() => void) | undefined;
  let releasing: Promise<void> | undefined;
  const release = () => {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", abortFromCaller);
    if (abortBody) controller.signal.removeEventListener("abort", abortBody);
    return releasing ??= releaseSupervisorLease(lease);
  };
  try {
    controller.signal.throwIfAborted();
    if (!observational && pathname !== "/health") {
      lease = await acquireVoiceboxLease(controller.signal);
    }
    controller.signal.throwIfAborted();
    timer = setTimeout(() => controller.abort(new RouteError(
      503, "Voicebox took too long to respond. It may still be loading a speech model.",
    )), timeoutMs);
    const response = await fetch(`${voiceboxBaseUrl()}${pathname}`, {
      ...init,
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.body) {
      await release();
      return response;
    }
    const reader = response.body.getReader();
    let abandoned = false;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        const fail = (reason: unknown) => {
          abandoned = true;
          stream.error(reason);
          void release();
        };
        abortBody = () => {
          fail(controller.signal.reason);
          void reader.cancel(controller.signal.reason).catch(() => {});
        };
        // A peer can disconnect while backpressure prevents another pull.
        void reader.closed.catch(fail);
        controller.signal.addEventListener("abort", abortBody, { once: true });
        if (controller.signal.aborted) abortBody();
      },
      async pull(stream) {
        try {
          const next = await reader.read();
          if (abandoned) return;
          if (next.done) {
            await release();
            if (!abandoned) stream.close();
          } else {
            stream.enqueue(next.value);
          }
        } catch (error) {
          await release();
          stream.error(error);
        }
      },
      async cancel(reason) {
        abandoned = true;
        await Promise.all([reader.cancel(reason), release()]);
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    await release();
    if (error instanceof SupervisorResourceExhaustedError) throw error;
    controller.signal.throwIfAborted();
    if (error instanceof RouteError) throw error;
    throw new RouteError(
      503,
      startupFailureMessage() ||
        "Voicebox could not be started automatically. Try again, or open Voice settings for its startup status.",
    );
  }
}

export function voiceboxFetch(
  pathname: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<Response> {
  return fetchVoicebox(pathname, init, timeoutMs, false);
}

/** Read-only status projection: never acquires a lease or starts Voicebox. */
export function voiceboxObservationFetch(
  pathname: string,
  init: RequestInit = {},
  timeoutMs = 5_000,
): Promise<Response> {
  return fetchVoicebox(pathname, init, timeoutMs, true);
}

async function readVoiceboxJson<T>(response: Response): Promise<T> {
  const body = await readVoiceboxBody(response);
  if (!response.ok) {
    throw new RouteError(
      response.status >= 400 && response.status < 500 ? response.status : 502,
      detailMessage(body) || `Voicebox returned ${response.status}.`,
    );
  }
  return body as T;
}

export async function voiceboxJson<T>(
  pathname: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<T> {
  return readVoiceboxJson<T>(await voiceboxFetch(pathname, init, timeoutMs));
}

export async function voiceboxObservationJson<T>(
  pathname: string,
  init: RequestInit = {},
  timeoutMs = 5_000,
): Promise<T> {
  return readVoiceboxJson<T>(await voiceboxObservationFetch(pathname, init, timeoutMs));
}

export function voiceboxResponseError(body: unknown, fallback: string): string {
  return detailMessage(body) || fallback;
}
