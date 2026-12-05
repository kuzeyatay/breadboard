import * as http from "node:http";
import * as net from "node:net";

export type HealthCheckSpec =
  | {
      type: "http";
      /** Full URL, e.g. http://127.0.0.1:8765/health */
      url: string;
      /** Request method. Defaults to GET. */
      method?: "GET" | "POST";
      /** Request body, for POST probes. */
      body?: string;
      /** Extra request headers (e.g. Basic auth). */
      headers?: Record<string, string>;
      /** Response-body substring that must be present, if any. */
      expectBodyIncludes?: string;
      /**
       * Exact status codes that count as healthy, replacing the 2xx/3xx rule.
       *
       * Used by adoption probes, where the interesting answer is "the service
       * accepted our credentials" rather than "the request succeeded": a gated
       * endpoint answers 401 to a foreign caller and 400/404/405 to an
       * authenticated one, and only the second means the running instance is
       * ours.
       */
      acceptStatuses?: number[];
      /**
       * Treat any HTTP response as healthy, including 4xx. Used where the
       * service is ready as soon as it answers, but the specific URL may
       * legitimately 404 — e.g. Quartz serving a garden that has no pages yet
       * on a fresh install.
       */
      acceptAnyStatus?: boolean;
      timeoutMs: number;
    }
  | {
      type: "tcp";
      host: string;
      port: number;
      timeoutMs: number;
    }
  | {
      type: "process";
    };

/**
 * What a probe actually learned, for callers that need more than pass/fail.
 *
 * - `pass`        — healthy per the spec.
 * - `answered`    — the server replied, but not the way this spec expects.
 *                   A definitive "not this service": a wrong status, a wrong
 *                   body, a 401 from a gated route.
 * - `timeout`     — the request was accepted and never answered in time. The
 *                   signature of a server that is up but still warming: a cold
 *                   `next dev` holds the request while it compiles the route.
 * - `unreachable` — nothing to talk to: connection refused, reset, closed.
 */
export type HealthProbeResult = "pass" | "answered" | "timeout" | "unreachable";

/** CAD and ColPali expose a lightweight authenticated check before loading their engines. */
export function pythonServiceReadiness(baseUrl: string, secret: string): Extract<HealthCheckSpec, { type: "http" }> {
  return {
    type: "http",
    url: `${baseUrl}/health`,
    headers: { Authorization: `Bearer ${secret}`, "X-Breadboard-Readiness": "1" },
    acceptStatuses: [200],
    timeoutMs: 2_500,
  };
}

export async function runHealthProbe(spec: HealthCheckSpec): Promise<HealthProbeResult> {
  switch (spec.type) {
    case "http":
      return httpProbe(spec).catch(() => "unreachable");
    case "tcp":
      return (await tcpCheck(spec.host, spec.port, spec.timeoutMs).catch(() => false)) ? "pass" : "unreachable";
    case "process":
      // Liveness of the child process is tracked by the supervisor itself.
      return "pass";
  }
}

export async function runHealthCheck(spec: HealthCheckSpec): Promise<boolean> {
  return (await runHealthProbe(spec)) === "pass";
}

function httpProbe(
  spec: Extract<HealthCheckSpec, { type: "http" }>,
): Promise<HealthProbeResult> {
  const { url, timeoutMs, expectBodyIncludes } = spec;
  const headers = { ...(spec.headers ?? {}) };
  const method = spec.method ?? "GET";
  const body = spec.body;
  if (body !== undefined && headers["Content-Length"] === undefined) {
    headers["Content-Length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve) => {
    const request = http.request(url, { method, headers }, (response) => {
      response.on("error", () => finish("unreachable"));
      response.on("aborted", () => finish("unreachable"));
      const status = response.statusCode ?? 0;
      const statusOk = spec.acceptStatuses
        ? spec.acceptStatuses.includes(status)
        : spec.acceptAnyStatus === true
          ? status > 0
          : status >= 200 && status < 400;
      if (!statusOk) {
        finish("answered");
        return;
      }
      if (!expectBodyIncludes) {
        finish("pass");
        return;
      }
      let received = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        const limit = 512 * 1024;
        const overlap = Math.max(0, received.length - expectBodyIncludes.length + 1);
        received += chunk.slice(0, limit - received.length);
        if (received.includes(expectBodyIncludes, overlap)) finish("pass");
        else if (received.length === limit) finish("answered");
      });
      response.on("end", () => finish("answered"));
    });
    // Socket inactivity timeouts reset on every byte. A service still warming
    // up can stream a partial reply indefinitely and hold up every dependent.
    const deadline = setTimeout(() => finish("timeout"), timeoutMs);
    let settled = false;
    function finish(result: HealthProbeResult) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
      request.destroy();
    }
    request.on("error", () => finish("unreachable"));
    request.end(body);
  });
}

function tcpCheck(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

/** Poll a health check until it passes or the deadline expires. */
export async function waitForHealthy(
  spec: HealthCheckSpec,
  options: {
    startupTimeoutMs: number;
    intervalMs: number;
    /** Abort early (e.g. the process died). Return a reason string to fail fast. */
    shouldAbort?: () => string | null;
  },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const deadline = performance.now() + options.startupTimeoutMs;
  while (performance.now() < deadline) {
    const abortReason = options.shouldAbort?.() ?? null;
    if (abortReason !== null) return { ok: false, reason: abortReason };
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
    const probe = spec.type === "process" ? spec : { ...spec, timeoutMs: Math.min(spec.timeoutMs, remaining) };
    if (await runHealthCheck(probe)) return { ok: true };
    const pause = Math.min(options.intervalMs, deadline - performance.now());
    if (pause > 0) await delay(pause);
  }
  return { ok: false, reason: `health check timed out after ${options.startupTimeoutMs}ms` };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
