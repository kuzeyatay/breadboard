"use client";

import { expireStale } from "../resource-experiments.ts";

// Commands, Skills and the Agency roster share one timer in a document.
// Keep only the live maps here. A timeout must never capture the payload
// of an entry that has since been replaced or invalidated.
const active = new Set<Map<string, { expiresAt: number }>>();
let timer: ReturnType<typeof setTimeout> | undefined;
let scheduled = Infinity;

function sweep() {
  const now = Date.now();
  let next = Infinity;
  for (const entries of active) {
    for (const [key, { expiresAt }] of entries) {
      if (expiresAt <= now) entries.delete(key);
      else if (expiresAt < next) next = expiresAt;
    }
    if (!entries.size) active.delete(entries);
  }
  // Several catalogs usually finish warming a few milliseconds apart.
  // Group their cleanup within a second. Reads still check the exact TTL.
  next = Math.ceil(next / 1000) * 1000;
  if (next === scheduled) return;
  clearTimeout(timer);
  timer = undefined;
  scheduled = next;
  if (!Number.isFinite(next)) return;
  timer = setTimeout(() => {
    scheduled = Infinity;
    timer = undefined;
    sweep();
  }, Math.min(2_147_483_647, next - now));
  timer.unref?.();
}

/** Preserve the existing insertion order and refresh on replacement. */
export function catalogResponses<T = unknown>(limit: number) {
  const entries = new Map<string, { expiresAt: number; value: T }>();
  return {
    get: (key: string) => entries.get(key),
    keys: () => entries.keys(),
    set(key: string, value: T, expiresAt: number) {
      entries.delete(key);
      // A throttled or rounded timer may still be pending. Recover stale
      // slots before choosing a fresh response for eviction.
      if (expireStale && entries.size >= limit) sweep();
      entries.set(key, { value, expiresAt });
      if (entries.size > limit) entries.delete(entries.keys().next().value!);
      if (expireStale) {
        active.add(entries);
        sweep();
      }
    },
    delete(key: string) {
      if (entries.delete(key) && expireStale) sweep();
    },
    clear() {
      entries.clear();
      if (active.delete(entries)) sweep();
    },
  };
}
