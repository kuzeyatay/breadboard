import { createHmac, timingSafeEqual } from "node:crypto";

type ScheduledOperation = "initiative" | "task-recovery";

function bearer(operation: ScheduledOperation, env: NodeJS.ProcessEnv): string {
  const secret = env.BREADBOARD_HERMES_TOOL_SECRET?.trim() || env.HERMES_TOOL_SECRET?.trim();
  if (!secret) throw new Error("Scheduled handoff authentication is unavailable.");
  return createHmac("sha256", secret).update(`breadboard:${operation}:v1`).digest("hex");
}

function localUrl(raw: string, normalizedRequest = false): URL {
  const url = new URL(raw);
  // Next normalizes incoming loopback IPs to localhost. Outbound calls still
  // require a literal loopback address and never resolve a hostname.
  const local = ["127.0.0.1", "[::1]"].includes(url.hostname) || (normalizedRequest && url.hostname === "localhost");
  if (url.protocol !== "http:" || !local || url.username || url.password) {
    throw new Error("A scheduled handoff requires the local dashboard.");
  }
  return url;
}

async function hasEmptyBody(request: Request): Promise<boolean> {
  const length = request.headers.get("content-length");
  if (length !== null && length !== "0") return false;
  if (!request.body) return true;
  // Next's Node adapter supplies a stream even for Content-Length: 0. Read
  // only its first item, with a bound, rather than treating the stream as data.
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read().then(result => result.done === true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2_000); }),
    ]);
  } catch { return false; }
  finally { clearTimeout(timer); void reader.cancel().catch(() => undefined); }
}

export async function requestScheduledHandoff(operation: ScheduledOperation, timeoutMs: number, env: NodeJS.ProcessEnv = process.env, transport: typeof fetch = fetch): Promise<unknown> {
  const url = localUrl(env.BREADBOARD_INTERNAL_URL ?? "");
  const response = await transport(new URL(`/api/internal/${operation}`, url), {
    method: "POST", headers: { authorization: `Bearer ${bearer(operation, env)}` },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw Object.assign(new Error(`Scheduled handoff failed (${response.status}).`), { status: response.status });
  return response.json();
}

/** A closed, authenticated nudge: no request can choose a job, user, path or command. */
export function createScheduledHandoff<T>(operation: ScheduledOperation, sweep: () => Promise<T>, env: NodeJS.ProcessEnv = process.env) {
  let pending: Promise<T> | undefined;
  return async (request: Request): Promise<Response> => {
    let expected: string;
    try { expected = `Bearer ${bearer(operation, env)}`; } catch { return new Response(null, { status: 503 }); }
    const supplied = request.headers.get("authorization") ?? "";
    if (Buffer.byteLength(supplied) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
      return new Response(null, { status: 401 });
    }
    let url: URL;
    try { url = localUrl(request.url, true); } catch { return new Response(null, { status: 400 }); }
    if (request.method !== "POST" || url.pathname !== `/api/internal/${operation}` || url.search || request.headers.has("origin") || !(await hasEmptyBody(request))) {
      return new Response(null, { status: 400 });
    }
    try {
      const work = pending ??= Promise.resolve().then(sweep);
      try { return Response.json(await work, { headers: { "cache-control": "no-store" } }); }
      finally { if (pending === work) pending = undefined; }
    } catch { return new Response(null, { status: 503 }); }
  };
}
