import "server-only";
import { timingSafeEqual } from "node:crypto";
import { acquireServiceLease, releaseSupervisorLeaseStrict, isRuntimeV2ServiceControlConfigured } from "../supervisor-control.ts";
import { readRuntimeResponseJson } from "../runtime-response-json.ts";
import { fail } from "./types.ts";
import type { PrinterAdapter, PrinterAccess } from "./adapter.ts";
import type { BambuStore } from "./store.ts";

function endpoint() {
  const token = process.env.BREADBOARD_BAMBU_SERVICE_TOKEN ?? "";
  let url: URL;
  try { url = new URL(process.env.BREADBOARD_BAMBU_SERVICE_URL ?? ""); } catch { fail("The supervised printer service is unavailable. Start Breadboard with its desktop runtime.", "bambu_runtime_unavailable", 503); }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.pathname !== "/" || url.search || url.hash || token.length < 32) fail("Printer runtime configuration is invalid.", "bambu_runtime_unavailable", 503);
  return { origin: url.origin, token };
}
export function authorizeBambuRuntime(request: Request) {
  const expected = Buffer.from(`Bearer ${endpoint().token}`), provided = Buffer.from(request.headers.get("authorization") ?? "");
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) fail("Printer runtime authorization failed.", "runtime_unauthorized", 401);
}
async function request<T>(action: string, body: unknown, timeoutMs = 20000): Promise<T> {
  const { origin, token } = endpoint();
  const response = await fetch(`${origin}/v1/${action}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), cache: "no-store", redirect: "error" });
  const payload = await readRuntimeResponseJson(response, 256 * 1024, "Printer service") as {
    ok?: unknown; result?: unknown;
  };
  if (!response.ok || payload?.ok !== true) fail("Printer communication failed. Check its status before retrying.", "bambu_transport", 502);
  return payload.result as T;
}
export class BambuRuntimeAdapter implements PrinterAdapter {
  test(access: PrinterAccess) { return request<Awaited<ReturnType<PrinterAdapter["test"]>>>("test", { access }); }
  observe(access: PrinterAccess, fresh = false) { return request<Awaited<ReturnType<PrinterAdapter["observe"]>>>("observe", { access, fresh }); }
  upload(access: PrinterAccess, input: Parameters<PrinterAdapter["upload"]>[1]) { return request<Awaited<ReturnType<PrinterAdapter["upload"]>>>("upload", { access, input }, 15 * 60_000); }
  start(access: PrinterAccess, input: Parameters<PrinterAdapter["start"]>[1]) { return request<void>("start", { access, input }); }
  control(access: PrinterAccess, input: Parameters<PrinterAdapter["control"]>[1]) { return request<void>("control", { access, input }); }
}

const pending = new WeakMap<BambuStore["db"], Promise<void>>();

function leaseIds(store: BambuStore): string[] {
  const rows = store.db.prepare("SELECT lease_id FROM bambu_runtime_leases").all() as { lease_id: string }[];
  return rows.map(row => row.lease_id);
}

function rememberLease(store: BambuStore, id: string) {
  store.db.prepare("INSERT OR IGNORE INTO bambu_runtime_leases (lease_id) VALUES (?)").run(id);
}

// Only forget a lease after Runtime acknowledges release or confirms that
// the exact lease is already gone. The next idle tick retries a lost reply.
async function retireLease(store: BambuStore, id: string, recorded = true): Promise<boolean> {
  try {
    await releaseSupervisorLeaseStrict(id, process.env, { timeoutMs: 5_000 });
  } catch {
    if (!recorded) {
      try { rememberLease(store, id); } catch { /* Runtime still enforces the lease expiry. */ }
    }
    return false;
  }
  if (recorded) {
    try { store.db.prepare("DELETE FROM bambu_runtime_leases WHERE lease_id = ?").run(id); }
    catch { return false; }
  }
  return true;
}

async function acquirePrinterRuntime(store: BambuStore): Promise<void> {
  endpoint();
  if (!isRuntimeV2ServiceControlConfigured()) fail("Printer work requires Breadboard's supervised desktop runtime.", "bambu_runtime_unavailable", 503);
  const lease = await acquireServiceLease("bambu-printer", "Approved printer job or read-only connection test");
  if (!lease) fail("Printer runtime could not be acquired.", "bambu_runtime_unavailable", 503);
  let previous: string[];
  try {
    const status = await request<{ ready?: unknown }>("ready", {});
    if (status?.ready !== true) fail("Printer recovery has not completed.", "bambu_runtime_unavailable", 503);
    previous = leaseIds(store);
    rememberLease(store, lease.id);
  } catch (error) {
    await retireLease(store, lease.id, false);
    throw error;
  }
  for (const id of previous) {
    if (id !== lease.id && !await retireLease(store, id)) break;
  }
}

export function ensureBambuRuntime(store: BambuStore): Promise<void> {
  const existing = pending.get(store.db);
  if (existing) return existing;
  const started = acquirePrinterRuntime(store).finally(() => pending.delete(store.db));
  pending.set(store.db, started);
  return started;
}

export async function releaseIdleBambuRuntime(store: BambuStore) {
  if (pending.has(store.db) || store.active().length) return;
  for (const id of leaseIds(store)) {
    if (pending.has(store.db) || store.active().length || !await retireLease(store, id)) break;
  }
}

export async function restoreBambuRuntime(store: BambuStore) {
  if (store.active().length) await ensureBambuRuntime(store);
}
