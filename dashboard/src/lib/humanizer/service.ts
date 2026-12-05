// The loopback client for the Python humanizer service.
//
// Server-only. The base URL and the shared secret live in the Next.js server
// process and never reach a browser: callers receive two strings and a list of
// warning codes, never a service address, a port, a model cache path or a
// credential.
//
// Every call answers rather than throws, and every failure is one of a closed
// set of reasons. Each caller has a state for them; an unhandled
// exception would collapse them all into "something went wrong", which is the
// one thing a person deciding whether to trust a rewrite cannot act on.
//
// There is no provider fallback anywhere in this file. When the local service
// cannot answer, the answer is that it cannot answer.

import {
  humanizerBaseUrl,
  humanizerDevice,
  humanizerMode,
  humanizerModel,
  humanizerRevision,
  humanizerServiceSecret,
  humanizerTimeoutMs,
} from "./config.ts";
import {
  SupervisorResourceExhaustedError,
  withServiceLease,
} from "../supervisor-control.ts";

export type HumanizerModelState = "not_installed" | "installed_not_loaded" | "loaded" | "unknown";

export interface HumanizerHealth {
  status: "ok" | "busy" | "degraded" | "unreachable";
  modelState: HumanizerModelState;
  serviceVersion: string;
  pythonVersion: string;
  torchVersion: string;
  transformersVersion: string;
  cudaVersion: string;
  modelId: string;
  modelRevision: string;
  device: string;
  dtype: string;
  modelLoaded: boolean;
  modelInstalled: boolean;
  busy: boolean;
  detail: string;
}

export interface HumanizerWarning {
  code: string;
  chunkIndex: number;
  kinds: string[];
  count: number;
}

export interface HumanizerRewrite {
  requestId: string;
  status: "complete" | "preservation_failed";
  modelId: string;
  modelRevision: string;
  device: string;
  dtype: string;
  originalText: string;
  rewrittenText: string;
  chunks: { total: number; rewritten: number; reverted: number };
  preservation: { passed: boolean; warnings: HumanizerWarning[] };
  timingMs: { load: number; inference: number; total: number };
  /**
   * The local AI-text detector's P(machine-written), 0..1, for both versions.
   * Null while the detector is downloading or could not run; a side is null
   * when the passage is too short to score.
   */
  detector: HumanizerDetectorReport | null;
}

export interface HumanizerDetectorReport {
  model: string;
  revision: string;
  original: number | null;
  rewrite: number | null;
}

/** The closed set of ways a rewrite can fail to happen. */
export type HumanizerFailureReason =
  | "disabled"
  | "unavailable"
  | "not_installed"
  | "busy"
  | "cancelled"
  | "timeout"
  | "invalid_input"
  | "preservation_failed"
  | "inference_failed";

export interface HumanizerFailure {
  ok: false;
  reason: HumanizerFailureReason;
  detail: string;
}

export type HumanizerResult = ({ ok: true } & HumanizerRewrite) | HumanizerFailure;

const HEALTH_TIMEOUT_MS = 5_000;

function unreachable(detail: string): HumanizerHealth {
  return {
    status: "unreachable",
    modelState: "unknown",
    serviceVersion: "",
    pythonVersion: "",
    torchVersion: "",
    transformersVersion: "",
    cudaVersion: "",
    modelId: "",
    modelRevision: "",
    device: "",
    dtype: "",
    modelLoaded: false,
    modelInstalled: false,
    busy: false,
    detail,
  };
}

interface CallOutcome {
  status: number;
  body: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function call(
  route: string,
  init: { method: string; body?: unknown; timeoutMs: number; signal?: AbortSignal },
  env: NodeJS.ProcessEnv = process.env,
): Promise<CallOutcome | { aborted: boolean } | null> {
  const secret = humanizerServiceSecret(env);
  if (!secret) return null;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A browser that went away must not leave a beam search running. The caller's
  // signal is forwarded so the fetch is torn down, and `/cancel` below tells the
  // service to stop between chunks rather than finish the job for nobody.
  const forwardAbort = () => controller.abort(new Error("cancelled"));
  if (init.signal?.aborted) forwardAbort();
  else init.signal?.addEventListener("abort", forwardAbort, { once: true });
  try {
    const perform = async () => {
      // Runtime bounds cold startup separately. Give inference its full budget
      // only after the on-demand service lease is ready.
      timer = setTimeout(() => controller.abort(new Error("timeout")), init.timeoutMs);
      const response = await fetch(`${humanizerBaseUrl(env)}${route}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${secret}`,
          ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      return { status: response.status, body: parsed };
    };
    if (controller.signal.aborted) return { aborted: true };
    // /check and /detect may need the on-demand service started; /health is
    // a passive probe and must not wake it.
    return route === "/check" || route === "/detect"
      ? await withServiceLease("humanizer", "check", perform, env)
      : await perform();
  } catch (error) {
    if (error instanceof SupervisorResourceExhaustedError) throw error;
    // A service that is not running is the ordinary case on a machine that
    // never ran setup, not an exception worth propagating.
    if (init.signal?.aborted) return { aborted: true };
    if (controller.signal.aborted) return { aborted: false };
    return null;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", forwardAbort);
  }
}

function isOutcome(value: unknown): value is CallOutcome {
  return typeof value === "object" && value !== null && "status" in value;
}

export async function humanizerHealth(
  env: NodeJS.ProcessEnv = process.env,
): Promise<HumanizerHealth> {
  if (humanizerMode(env) === "disabled") {
    return unreachable("The humanizer is turned off.");
  }
  const result = await call("/health", { method: "GET", timeoutMs: HEALTH_TIMEOUT_MS }, env);
  if (!isOutcome(result)) return unreachable("The humanizer service is not running.");
  if (result.status !== 200) {
    return unreachable(`The humanizer service answered ${result.status}.`);
  }
  if (!isRecord(result.body)) {
    return unreachable("The humanizer service returned an invalid health response.");
  }
  const body = result.body;
  const modelState = String(body.modelState ?? "");
  return {
    status:
      body.status === "ok" ? "ok" : body.status === "busy" ? "busy" : "degraded",
    modelState:
      modelState === "not_installed" ||
      modelState === "installed_not_loaded" ||
      modelState === "loaded"
        ? modelState
        : "unknown",
    serviceVersion: String(body.serviceVersion ?? ""),
    pythonVersion: String(body.pythonVersion ?? ""),
    torchVersion: String(body.torchVersion ?? ""),
    transformersVersion: String(body.transformersVersion ?? ""),
    cudaVersion: String(body.cudaVersion ?? ""),
    modelId: String(body.modelId ?? ""),
    modelRevision: String(body.modelRevision ?? ""),
    device: String(body.device ?? ""),
    dtype: String(body.dtype ?? ""),
    modelLoaded: body.modelLoaded === true,
    modelInstalled: body.modelInstalled === true,
    busy: body.busy === true,
    detail: String(body.detail ?? ""),
  };
}

/**
 * Agent preflight for an explicit rewrite. Unlike the passive settings health
 * probe, this wakes the on-demand service before deciding whether it can run.
 * Both agent tool surfaces must use the same readiness contract.
 */
export async function humanizerToolStatus(env: NodeJS.ProcessEnv = process.env) {
  let health = unreachable("The humanizer is turned off.");
  const disabled = humanizerMode(env) === "disabled";
  if (!disabled) {
    try {
      health = await withServiceLease("humanizer", "humanize-status", () => humanizerHealth(env), env);
    } catch (error) {
      if (error instanceof SupervisorResourceExhaustedError) throw error;
      health = unreachable("The humanizer service could not be started.");
    }
  }
  const state = disabled
    ? "disabled"
    : health.status === "unreachable"
      ? "unavailable"
      : health.status === "degraded"
        ? "error"
        : health.busy
          ? "busy"
          : "ready";
  return {
    state,
    ready: state === "ready",
    modelId: health.modelId || humanizerModel(env),
    modelRevision: health.modelRevision || humanizerRevision(env),
    requestedDevice: humanizerDevice(env),
    device: health.device,
    busy: health.busy,
    modelInstalled: health.modelInstalled,
    summary: state === "ready"
      ? health.modelInstalled
        ? `humanize_check is ready (AI-text detector on ${health.device || "first use"}). Write the rewrite yourself, then check it.`
        : "humanize_check is ready; the AI-text detector (1.7 GB) downloads on first use, and its fact and meaning flags work meanwhile."
      : state === "disabled"
        ? "The humanizer checks are switched off in this installation's settings. Rewrite carefully without them."
        : state === "error"
          ? "The AI-text detector could not load. humanize_check still reports fact and meaning flags."
          : "The humanizer service could not be started. Rewrite carefully and check facts yourself.",
  };
}

/**
 * Score passages with the local AI-text detector: P(machine-written) per text,
 * null for a passage too short to score. Returns null when the detector cannot
 * answer (service down, still downloading, disabled); callers then fall back.
 */
export async function humanizerDetect(
  texts: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ model: string; revision: string; probabilities: (number | null)[] } | null> {
  if (humanizerMode(env) === "disabled" || texts.length === 0) return null;
  const result = await call(
    "/detect",
    { method: "POST", body: { texts }, timeoutMs: Math.min(humanizerTimeoutMs(env), 120_000) },
    env,
  );
  if (result === null || !isOutcome(result) || result.status !== 200 || !isRecord(result.body)) {
    return null;
  }
  const scores = Array.isArray(result.body.scores) ? result.body.scores : [];
  if (scores.length !== texts.length) return null;
  return {
    model: String(result.body.model ?? ""),
    revision: String(result.body.revision ?? ""),
    probabilities: scores.map((entry) => {
      const value = isRecord(entry) ? entry.probability : null;
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    }),
  };
}

/**
 * Rewrite text for the automatic paths ("Rewrite naturally", artifacts, garden
 * notes, Learn). There is no local rewriting model since 2026-12-02: this runs
 * the same loop as the /humanize skill (see loop.ts), with `model` (the
 * user's chosen model, else the default) writing and humanize_check judging.
 */
export async function humanizerRewrite(
  input: {
    requestId: string;
    text: string;
    model?: string | null;
    signal?: AbortSignal;
    /** Legacy recovery knob from the removed engine; ignored. */
    maxChunkTokens?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<HumanizerResult> {
  if (humanizerMode(env) === "disabled") {
    return { ok: false, reason: "disabled", detail: "The humanizer is turned off." };
  }
  const { runHumanizeLoop } = await import("./loop.ts");
  return runHumanizeLoop({
    requestId: input.requestId,
    text: input.text,
    model: input.model ?? null,
    env,
    ...(input.signal ? { signal: input.signal } : {}),
    check: (request) => humanizerCheckWhenReady(request, env),
  });
}

export interface HumanizerCheckFlag {
  severity: "fact" | "style" | "meaning" | "review" | "structure";
  code: string;
  message: string;
  values: string[];
}

export interface HumanizerCheckReport {
  detectorAvailable: boolean;
  target: number;
  overall: { original: number | null; rewrite: number | null };
  paragraphs: {
    index: number;
    kind: string;
    opening: string;
    words: number;
    aiLikelihood: { original: number | null; rewrite: number | null };
    flags: HumanizerCheckFlag[];
  }[];
  documentFlags: HumanizerCheckFlag[];
  revise: number[];
  review: number[];
  done: boolean;
  detector: { model: string; revision: string; device: string; unavailable: { error: string; detail: string; retryAfterSeconds?: number } | null };
}

export type HumanizerCheckResult =
  | { ok: true; report: HumanizerCheckReport }
  | { ok: false; reason: "disabled" | "unavailable" | "timeout" | "invalid_input" | "failed"; detail: string };

/**
 * Compare the agent's rewrite with its original: per-paragraph AI likelihood
 * from the local detector, and every fact, meaning and style flag. The heart
 * of the /humanize loop.
 */
/**
 * A check that waits while the detector is still downloading, instead of
 * returning a blind report: the caller stays busy until the scores are real.
 * Gives up after `maxWaitMs` (default 10 min) and returns the last report,
 * which then says why it has no scores. Used by paths that are not behind the
 * Hermes plugin (which does the same for every `pending` tool result).
 */
export async function humanizerCheckWhenReady(
  input: { original: string; rewrite: string; signal?: AbortSignal },
  env: NodeJS.ProcessEnv = process.env,
  options: { maxWaitMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<HumanizerCheckResult> {
  const maxWaitMs = options.maxWaitMs ?? 10 * 60_000;
  const sleep =
    options.sleep ??
    ((ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      }));
  let waited = 0;
  for (;;) {
    const result = await humanizerCheck(input, env);
    const installing = result.ok ? result.report.detector.unavailable : null;
    if (!installing || installing.error !== "detector_installing" || input.signal?.aborted) return result;
    const delay = Math.min(30, Math.max(1, installing.retryAfterSeconds ?? 15)) * 1000;
    if (waited + delay > maxWaitMs) return result;
    await sleep(delay, input.signal);
    waited += delay;
  }
}

export async function humanizerCheck(
  input: { original: string; rewrite: string; signal?: AbortSignal },
  env: NodeJS.ProcessEnv = process.env,
): Promise<HumanizerCheckResult> {
  if (humanizerMode(env) === "disabled") {
    return { ok: false, reason: "disabled", detail: "The humanizer checks are turned off." };
  }
  const result = await call(
    "/check",
    {
      method: "POST",
      body: { original: input.original, rewrite: input.rewrite },
      timeoutMs: humanizerTimeoutMs(env),
      ...(input.signal ? { signal: input.signal } : {}),
    },
    env,
  );
  if (result === null) {
    return { ok: false, reason: "unavailable", detail: "The humanizer service is not running on this machine." };
  }
  if (!isOutcome(result)) {
    return { ok: false, reason: "timeout", detail: "The check took too long and was stopped." };
  }
  const body = isRecord(result.body) ? result.body : {};
  if (result.status === 413 || result.status === 422 || result.status === 400) {
    return { ok: false, reason: "invalid_input", detail: String(body.detail ?? body.error ?? "The text could not be checked.") };
  }
  if (result.status !== 200 || !Array.isArray(body.paragraphs)) {
    return { ok: false, reason: "failed", detail: `The humanizer service answered ${result.status}.` };
  }
  return { ok: true, report: body as unknown as HumanizerCheckReport };
}

/** Nothing to cancel remotely: the loop stops when the caller's signal aborts. */
export async function humanizerCancel(_requestId: string): Promise<void> {
  void _requestId;
}

/** What the dashboard expects, for side-by-side comparison with health. */
export function humanizerExpectation(env: NodeJS.ProcessEnv = process.env) {
  return { device: humanizerDevice(env), mode: humanizerMode(env) };
}
