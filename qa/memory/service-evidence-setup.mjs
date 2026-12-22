import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { request } from "playwright";

const optional = new Set(["vlm-ocr", "colpali", "humanizer", "cad", "voicebox"]);
const synchronous = new Set(["money-printer", "deer-flow", "vibe-trading", "stock-analyst"]);
const failed = new Set(["failed", "error", "interrupted", "cancelled", "resource_exhausted", "uncertain"]);

export function serviceNeedsSetup(id) {
  return optional.has(id) || synchronous.has(id) || ["acestep", "comfyui", "recall"].includes(id);
}

// The caller obtains this loopback origin from its own freshly launched, PID-verified Runtime.
// Each private dashboard allows one registration. If login or the capture
// opt-out fails, a later service can retry with the same account. Never adopt
// a pre-existing account or reuse a failed setup promise.
export function createServiceSetupProfile(origin, signal) {
  const account = { password: randomBytes(32).toString("base64url"), created: false };
  let session;
  return {
    async open() {
      signal.throwIfAborted();
      session ??= openServiceSetupSession(origin, signal, account).catch(error => {
        session = undefined;
        throw error;
      });
      return session;
    },
    async close() {
      const active = await session?.catch(() => undefined);
      await active?.close();
    },
  };
}

export async function freshServiceSetupSession(origin, signal) {
  return createServiceSetupProfile(origin, signal).open();
}

async function openServiceSetupSession(origin, signal, account) {
  const url = new URL(origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.origin !== origin || !url.port) {
    throw new Error("Setup requires the private packaged dashboard origin.");
  }
  signal.throwIfAborted();
  const client = await request.newContext({ baseURL: origin, maxRedirects: 0 });
  const abort = () => { void client.dispose().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });

  async function send(route, options = {}) {
    signal.throwIfAborted();
    const response = await client.fetch(route, { timeout: 30_000, ...options, maxRedirects: 0 });
    try {
      if (!response.ok()) {
        const status = response.status();
        const body = await response.json().catch(() => null);
        const code = typeof body?.code === "string" && /^[a-z][a-z0-9_]{0,63}$/iu.test(body.code) ? body.code : null;
        throw Object.assign(new Error(`${route.split("?")[0]} returned HTTP ${status}${code ? " (" + code + ")" : ""}.`), { status });
      }
      return await response.json();
    } finally {
      await response.dispose();
    }
  }
  async function close() {
    signal.removeEventListener("abort", abort);
    await client.dispose();
  }
  try {
    const { password } = account;
    if (!account.created) {
      const registration = await send("/api/register", { method: "POST", data: { name: "Service QA", password } });
      if (registration.success !== true) throw new Error("The new QA account was not created.");
      account.created = true;
    }
    const { csrfToken } = await send("/api/auth/csrf");
    if (!csrfToken) throw new Error("The new QA account has no sign-in token.");
    const login = await client.post("/api/auth/callback/credentials", {
      form: { csrfToken, password, json: "true", callbackUrl: origin + "/terminal" }, maxRedirects: 0,
    });
    try {
      if (login.status() >= 400) throw new Error(`QA sign-in returned HTTP ${login.status()}.`);
    } finally {
      await login.dispose();
    }
    if (!(await send("/api/auth/session")).user) throw new Error("The QA session is not signed in.");
    // Installing components must never start ambient capture for the setup
    // account. The dedicated Recall evidence operation uses its own test user.
    const captureSettings = { captureEnabled: false, autoStartCapture: false, captureAudio: false };
    let settings;
    for (let attempt = 0; ; attempt++) {
      try {
        ({ settings } = await send("/api/recall/settings", { method: "PATCH", data: captureSettings }));
        break;
      } catch (error) {
        // The dashboard can accept sign-in before the native service
        // controller answers its first status check. Disabling is idempotent.
        if (error.status !== 503 || attempt >= 2) throw error;
        await delay(1_000 * (attempt + 1), undefined, { signal });
      }
    }
    if (Object.keys(captureSettings).some(key => settings?.[key] !== false)) {
      throw new Error("The private setup account could not disable automatic recording.");
    }
    return { send, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// Use the same install routes as Settings. A submitted job is not proof of installation.
export async function installEvidenceService(id, send, signal, pollIntervalMs = 2_000) {
  signal.throwIfAborted();
  const post = (route, data, timeout = 30_000) => send(route, { method: "POST", data, timeout });
  if (synchronous.has(id)) {
    const response = await post(`/api/${id}/setup`, { action: "install" }, 60 * 60_000);
    if (response.ok !== true || response.result?.ok !== true) throw new Error(`${id} setup failed.`);
    return;
  }
  const deadline = Date.now() + 2 * 60 * 60_000;
  async function waitFor(read) {
    for (;;) {
      signal.throwIfAborted();
      if (await read()) return;
      if (Date.now() >= deadline) throw new Error(`${id} setup timed out.`);
      await delay(pollIntervalMs, undefined, { signal });
    }
  }
  if (optional.has(id)) {
    const route = "/api/optional-components";
    const installed = async () => (await send(route)).components.find(component => component.id === id)?.installed === true;
    if (await installed()) return;
    const { jobId } = await post(route, { id, action: "install" });
    if (typeof jobId !== "string" || !jobId) throw new Error(`${id} returned no setup job.`);
    await waitFor(async () => {
      const { job } = await send(route + "?job=" + encodeURIComponent(jobId));
      if (job?.jobId !== jobId) throw new Error(`${id} returned a different setup job.`);
      if (!job.done) return false;
      if (job.ok !== true || !(await installed())) throw new Error(`${id} setup did not produce an installed component.`);
      return true;
    });
    return;
  }
  if (id === "acestep") {
    const route = "/api/music-producer/setup";
    const { jobId } = await post(route, { confirmDownloads: true });
    if (typeof jobId !== "string" || !jobId) throw new Error("AceStep returned no setup job.");
    await waitFor(async () => {
      const job = await send(route);
      if (job.jobId !== jobId || failed.has(job.state)) throw new Error("AceStep setup failed.");
      return job.state === "succeeded";
    });
    return;
  }
  if (id === "comfyui") {
    if ((await post("/api/comfyui", { action: "setup" })).ok !== true) throw new Error("ComfyUI setup was not accepted.");
    await waitFor(async () => {
      const { comfyui } = await send("/api/comfyui");
      if (comfyui.setup?.stalled || failed.has(comfyui.setup?.phase)) throw new Error("ComfyUI setup stopped.");
      return comfyui.setup?.phase === "installed";
    });
    return;
  }
  if (id === "recall") {
    if ((await post("/api/recall/install", {})).started !== true) throw new Error("Recall setup was not accepted.");
    await waitFor(async () => {
      const { status } = await send("/api/recall/status");
      if (status.installStatus?.stalled || failed.has(status.installStatus?.phase)) throw new Error("Recall setup stopped.");
      return status.install.installed === true;
    });
    return;
  }
  throw new Error(`No setup route for service ${id}.`);
}
