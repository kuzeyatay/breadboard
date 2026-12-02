import { Pool, type Dispatcher } from "undici";

export const RUNTIME_JOB_CONTROL_CONNECTIONS = 16;
export const RUNTIME_SERVICE_CONTROL_CONNECTIONS = 8;
export const RUNTIME_SERVICE_STATUS_CONNECTIONS = 2;
export const RUNTIME_CONTROL_KEEP_ALIVE_MS = 1_000;

type DispatcherFactory = (options: {
  connections: number;
  pipelining: number;
  keepAliveTimeout: number;
  keepAliveMaxTimeout: number;
}, origin: string) => Dispatcher;

type DispatcherFetch = (
  input: RequestInfo | URL,
  init?: RequestInit & { dispatcher?: Dispatcher },
) => Promise<Response>;

interface RuntimeControlTransportOptions {
  dispatcherFactory?: DispatcherFactory;
  fetchImplementation?: DispatcherFetch;
  onTransportError?: (evidence: RuntimeControlTransportErrorEvidence) => void;
}

interface RuntimeControlTransportErrorEvidence {
  readonly pool: "job" | "service";
  readonly realm: string;
  readonly code: string | null;
  readonly bytesWritten: number | null;
  readonly bytesRead: number | null;
}

export interface RuntimeControlTransports {
  job: typeof fetch;
  service: (input: RequestInfo | URL, init?: RequestInit, kind?: "acquire") => Promise<Response>;
}

function boundedFetch(
  pool: RuntimeControlTransportErrorEvidence["pool"],
  realm: string,
  dispatcherFor: (origin: string) => Dispatcher,
  fetchImplementation: DispatcherFetch,
  onTransportError: (evidence: RuntimeControlTransportErrorEvidence) => void,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url = typeof input === "string" || input instanceof URL ? input : input.url;
      return await fetchImplementation(input, {
        ...(init ?? {}),
        dispatcher: dispatcherFor(new URL(url).origin),
      });
    } catch (error) {
      if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
      let candidate: unknown = error;
      let code: string | null = null;
      let bytesWritten: number | null = null;
      let bytesRead: number | null = null;
      for (let depth = 0; depth < 3 && candidate && typeof candidate === "object"; depth += 1) {
        const record = candidate as {
          cause?: unknown;
          code?: unknown;
          socket?: { bytesWritten?: unknown; bytesRead?: unknown };
        };
        if (
          code === null &&
          typeof record.code === "string" &&
          /^(?:UND_ERR_[A-Z_]+|E[A-Z0-9_]{2,31})$/u.test(record.code)
        ) {
          code = record.code;
        }
        if (record.socket && typeof record.socket === "object") {
          bytesWritten ??= safeByteCount(record.socket.bytesWritten);
          bytesRead ??= safeByteCount(record.socket.bytesRead);
        }
        candidate = record.cause;
      }
      try {
        onTransportError({ pool, realm, code, bytesWritten, bytesRead });
      } catch {
        // Diagnostics must never replace the bounded transport failure.
      }
      throw new Error(
        code
          ? `Runtime control transport failed (${code}).`
          : "Runtime control transport failed.",
      );
    }
  }) as typeof fetch;
}

/**
 * Keep dashboard Runtime traffic below the native handler budget.
 *
 * Job and service requests use separate pools so a manifest-bounded service
 * cold start cannot starve uploads or job status. Their combined ceiling is
 * deliberately below Runtime's hard connection bound, leaving a lifecycle
 * reserve for status and shutdown.
 */
export function createRuntimeControlTransports(
  options: RuntimeControlTransportOptions = {},
): RuntimeControlTransports {
  const dispatcherFactory =
    options.dispatcherFactory ?? ((poolOptions, origin) => new Pool(origin, poolOptions));
  const fetchImplementation =
    options.fetchImplementation ??
    ((input, init) => globalThis.fetch(input, init as RequestInit));
  const realm = `${process.pid}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  const onTransportError =
    options.onTransportError ??
    ((evidence: RuntimeControlTransportErrorEvidence) => {
      console.warn(
        `[runtime-control] transport failed pool=${evidence.pool} realm=${evidence.realm} ` +
          `code=${evidence.code ?? "unknown"} bytesWritten=${evidence.bytesWritten ?? "unknown"} ` +
          `bytesRead=${evidence.bytesRead ?? "unknown"}`,
      );
    });
  const sharedOptions = {
    // Runtime is deliberately a one-request-per-connection server. Undici's
    // documented zero setting disables keep-alive so Hot compilation cannot
    // leave speculative idle sockets consuming native prelude handlers.
    pipelining: 0,
    keepAliveTimeout: RUNTIME_CONTROL_KEEP_ALIVE_MS,
    keepAliveMaxTimeout: RUNTIME_CONTROL_KEEP_ALIVE_MS,
    // Every caller bounds its request with its own AbortSignal (a service
    // lease waits out the manifest's startup budget, which can exceed undici's
    // 300 s default). Undici's timers would cut a legitimate cold start short
    // with UND_ERR_HEADERS_TIMEOUT, so the caller's deadline is the only one.
    headersTimeout: 0,
    bodyTimeout: 0,
  };
  function transport(kind: "job" | "service", connections: number): typeof fetch {
    // Breadboard has one active Runtime origin. Keep its actual connection
    // pool through socket disconnects, including the gap between a contract
    // read and a cold acquire. Drain the retired pool when the Runtime moves.
    let active: { origin: string; dispatcher: Dispatcher } | undefined;
    return boundedFetch(kind, realm, origin => {
      if (active?.origin !== origin) {
        const dispatcher = dispatcherFactory({ ...sharedOptions, connections }, origin);
        const retired = active;
        active = { origin, dispatcher };
        if (retired) void retired.dispatcher.close().catch(() => undefined);
      }
      return active.dispatcher;
    }, fetchImplementation, onTransportError);
  }
  const service = transport("service", RUNTIME_SERVICE_STATUS_CONNECTIONS);
  const acquire = transport("service", RUNTIME_SERVICE_CONTROL_CONNECTIONS - RUNTIME_SERVICE_STATUS_CONNECTIONS);
  return {
    job: transport("job", RUNTIME_JOB_CONTROL_CONNECTIONS),
    service: (input, init, kind) => (kind === "acquire" ? acquire : service)(input, init),
  };
}

function safeByteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

const globalTransport = globalThis as typeof globalThis & {
  __breadboardRuntimeControlTransportsV1?: RuntimeControlTransports;
};

export function runtimeControlTransports(): RuntimeControlTransports {
  return (
    globalTransport.__breadboardRuntimeControlTransportsV1 ??=
      createRuntimeControlTransports()
  );
}
