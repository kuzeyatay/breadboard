/**
 * Short-lived, renderer-only cache for the Settings overview.
 *
 * These endpoints proxy local services and can take noticeably longer than the
 * panel itself takes to render. Their payloads may describe configured accounts,
 * so they deliberately stay in memory instead of localStorage or Cache Storage.
 */

import { AUTH_CHANGED_EVENT } from "./auth-events.ts";
import { cacheBoundsEnabled, expireStale } from "./resource-experiments.ts";

export const SETTINGS_CACHE_TTL_MS = 5 * 60_000;

export const SETTINGS_OVERVIEW_URLS = [
  "/api/chatmock/account",
  "/api/chatmock/accounts",
  "/api/cliproxy/status",
  "/api/chatmock/providers",
] as const;

interface CachedResponseSnapshot {
  body: string;
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  expiresAt: number;
}

const snapshots = new Map<string, CachedResponseSnapshot>();
const requests = new Map<string, Promise<CachedResponseSnapshot>>();
let cacheGeneration = 0;
let accountGeneration = 0;
let expiry: ReturnType<typeof setTimeout> | undefined;

function expireSnapshots() {
  clearTimeout(expiry);
  const now = Date.now();
  let next = Infinity;
  for (const [url, entry] of snapshots) {
    if (entry.expiresAt > now) next = Math.min(next, entry.expiresAt);
    else snapshots.delete(url);
  }
  if (!Number.isFinite(next)) return;
  // Explicit maxAgeMs may exceed the signed browser timer range.
  expiry = setTimeout(expireSnapshots, Math.min(next - now, 2_147_483_647));
  expiry.unref?.();
}

if (typeof window !== "undefined") {
  const clearAccount = () => {
    accountGeneration++;
    invalidateSettingsCache();
  };
  window.addEventListener(AUTH_CHANGED_EVENT, clearAccount);
  window.addEventListener("storage", event => { if (event.key === "nextauth.message") clearAccount(); });
}

function responseFromSnapshot(snapshot: CachedResponseSnapshot): Response {
  return new Response(snapshot.body, {
    status: snapshot.status,
    statusText: snapshot.statusText,
    headers: snapshot.headers,
  });
}

const SETTINGS_REQUEST_TIMEOUT_MS = 20_000;

async function readSettingsResponse(
  url: string,
  maxAgeMs: number,
  requestGeneration: number,
): Promise<CachedResponseSnapshot> {
  // Every Settings panel reads through here. A request the server never
  // answers left panels on "Reading…" for good; fail it so the panel can show
  // its error and retry instead.
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(SETTINGS_REQUEST_TIMEOUT_MS) })
    .catch((error: unknown) => {
      if (error instanceof Error && error.name === "TimeoutError") throw new Error("This took too long to load. Try again.");
      throw error;
    });
  const headers: Array<[string, string]> = [];
  response.headers.forEach((value, key) => headers.push([key, value]));
  const snapshot: CachedResponseSnapshot = {
    body: await response.text(),
    status: response.status,
    statusText: response.statusText,
    headers,
    expiresAt: Date.now() + maxAgeMs,
  };
  // A transient service error must not make Settings look broken for five
  // minutes. Concurrent readers still share the failed request below.
  if (response.ok && requestGeneration === cacheGeneration && (!cacheBoundsEnabled || snapshot.body.length <= 512 * 1024)) {
    // At most 2 MiB of UTF-16 response bodies, even with many query variants.
    snapshots.delete(url);
    snapshots.set(url, snapshot);
    if (cacheBoundsEnabled) {
      let remaining = 1024 * 1024;
      for (const [key, entry] of [...snapshots.entries()].reverse()) {
        if (entry.body.length > remaining) snapshots.delete(key);
        else remaining -= entry.body.length;
      }
      while (snapshots.size > 24) snapshots.delete(snapshots.keys().next().value!);
    }
    if (expireStale) expireSnapshots();
  }
  return snapshot;
}

export async function fetchCachedSettings(
  url: string,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<Response> {
  const force = options.force === true;
  const account = accountGeneration;
  const requestedAge = options.maxAgeMs ?? SETTINGS_CACHE_TTL_MS;
  const maxAgeMs = cacheBoundsEnabled ? Math.min(requestedAge, SETTINGS_CACHE_TTL_MS) : requestedAge;
  if (force) invalidateSettingsCache(url);

  const cached = snapshots.get(url);
  if (!force && cached && cached.expiresAt > Date.now()) {
    return responseFromSnapshot(cached);
  }

  const existing = force ? undefined : requests.get(url);
  let pending = existing;
  if (!pending) {
    const request = readSettingsResponse(url, maxAgeMs, cacheGeneration);
    const clearRequest = () => {
      if (requests.get(url) === request) requests.delete(url);
    };
    void request.then(clearRequest, clearRequest);
    pending = request;
    requests.set(url, request);
  }
  const snapshot = await pending;
  if (account !== accountGeneration) throw new DOMException("The account changed.", "AbortError");
  return responseFromSnapshot(snapshot);
}

/** Remove exact URLs and their query-string variants. No arguments clears all. */
export function invalidateSettingsCache(...urls: string[]): void {
  cacheGeneration += 1;
  if (urls.length === 0) {
    snapshots.clear();
    requests.clear();
    clearTimeout(expiry);
    return;
  }
  for (const key of new Set([...snapshots.keys(), ...requests.keys()])) {
    if (urls.some((url) => key === url || key.startsWith(`${url}?`))) {
      snapshots.delete(key);
      requests.delete(key);
    }
  }
}

/** Warm only the default overview; other tabs remain lazy until first opened. */
export async function preloadSettingsOverview(): Promise<void> {
  await Promise.allSettled(
    SETTINGS_OVERVIEW_URLS.map((url) => fetchCachedSettings(url)),
  );
}
