"use client";

import { paletteFromCover } from "./player-palette";

export interface SpotifyAmbientInput {
  imageUrl: string | null;
  name: string;
  artist: string;
  playing: boolean;
}
export interface SpotifyAmbientSource extends SpotifyAmbientInput {
  observedAt?: number;
  colors: string[] | null;
  previousColors: string[] | null;
  paletteAt: number;
  paletteImageUrl: string | null;
}
interface Sample { at: number; id: string; step: number; source: SpotifyAmbientSource | null }

export const ALBUM_BLEND_MS = 2_800;

/** When a skip interrupts a fade, publish the color on screen as the next
 * starting point. Compute it once, at artwork readiness, for all renderers. */
function paletteAtTime(source: SpotifyAmbientSource | null | undefined, now: number) {
  const colors = source?.colors;
  const previous = source?.previousColors;
  if (!colors || !previous || now >= source.paletteAt + ALBUM_BLEND_MS) return colors;
  // Match albumPalette's CSS ease-in-out. Solve its x coordinate for t,
  // then evaluate y. The derivative is >= .87 across the whole curve.
  const progress = Math.max(0, now - source.paletteAt) / ALBUM_BLEND_MS;
  let t = progress;
  for (let i = 0; i < 3; i++) {
    const x = t * (1.26 + t * (-0.78 + 0.52 * t));
    t -= (x - progress) / (1.26 - 1.56 * t * (1 - t));
  }
  const mix = t * t * (3 - 2 * t);
  return colors.map((color, i) => {
    const a = previous[i]?.match(/[\d.]+/g)?.map(Number);
    const b = color.match(/[\d.]+/g)?.map(Number);
    if (a?.length !== 3 || b?.length !== 3) return color;
    return `rgb(${a.map((v, j) => Math.round(v + (b[j] - v) * mix)).join(" ")})`;
  });
}

const maxPausedRecordLength = 8192;
const maxPausedAge = 12 * 60 * 60_000;
const stores = new Map<string, ReturnType<typeof createStore>>();
const samePlayback = (a: SpotifyAmbientInput | null, b: SpotifyAmbientInput | null) =>
  a === b || Boolean(a && b && a.imageUrl === b.imageUrl && a.name === b.name && a.artist === b.artist && a.playing === b.playing);
const validColors = (value: unknown) => value === null || (Array.isArray(value) && value.length > 0 && value.length <= 3 && value.every(color => typeof color === "string" && /^rgb\([\d. ]+\)$/u.test(color)));
function validSample(value: unknown): value is Sample {
  if (!value || typeof value !== "object") return false;
  const sample = value as Sample;
  const source = sample.source;
  return Number.isFinite(sample.at) && typeof sample.id === "string" && (sample.step === 0 || sample.step === 1) && (source === null || Boolean(source &&
    (source.imageUrl === null || typeof source.imageUrl === "string") && typeof source.name === "string" &&
    typeof source.artist === "string" && typeof source.playing === "boolean" && Number.isFinite(source.paletteAt) &&
    (source.observedAt === undefined || (Number.isFinite(source.observedAt) && source.observedAt <= sample.at)) &&
    (source.paletteImageUrl === null || typeof source.paletteImageUrl === "string") && validColors(source.colors) && validColors(source.previousColors)));
}

function createStore(ownerKey: string) {
  const storageKey = `breadboard:spotify-paused-display:${ownerKey}`;
  let current: Sample | null = null;
  let restored = false;
  let unfinishedCover = false;
  let channel: BroadcastChannel | null = null;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const apply = (sample: Sample) => {
    if (current && (sample.at < current.at || (sample.at === current.at && sample.id < current.id))) return;
    if (current?.id === sample.id && sample.step <= current.step) return;
    unfinishedCover = false;
    current = sample;
    notify();
  };
  const restore = () => {
    if (restored || typeof window === "undefined") return;
    restored = true;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return;
      let sample: unknown;
      if (raw.length <= maxPausedRecordLength) {
        try { sample = JSON.parse(raw); } catch { /* Discard an unreadable display below. */ }
      }
      if (validSample(sample) && sample.source?.playing === false &&
          Date.now() >= sample.at && Date.now() - sample.at < maxPausedAge &&
          (!sample.source.imageUrl || /^https:\/\//iu.test(sample.source.imageUrl))) {
        current = sample;
        unfinishedCover = sample.step === 0 && Boolean(sample.source.imageUrl && sample.source.imageUrl !== sample.source.paletteImageUrl);
      } else window.localStorage.removeItem(storageKey);
    } catch { /* Live samples still work when storage is disabled. */ }
  };
  const send = (sample: Sample) => {
    const wasPaused = current?.source?.playing === false;
    apply(sample);
    try {
      // Only a changed paused display is saved. Heartbeats never write to disk.
      if (sample.source?.playing === false) {
        const record = JSON.stringify(sample);
        if (record.length <= maxPausedRecordLength) window.localStorage.setItem(storageKey, record);
        else if (wasPaused) window.localStorage.removeItem(storageKey);
      } else if (wasPaused) window.localStorage.removeItem(storageKey);
    } catch { /* Broadcasting remains available in private browsing. */ }
    channel?.postMessage({ type: "sample", sample });
  };
  return {
    read: () => { restore(); return current?.source ?? null; },
    subscribe: (listener: () => void) => {
      restore();
      clearTimeout(releaseTimer);
      listeners.add(listener);
      if (!channel && typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(`breadboard:spotify-ambient:${ownerKey}`);
        channel.onmessage = event => {
          if (event.data?.type === "request" && current) channel?.postMessage({ type: "sample", sample: current });
          else if (event.data?.type === "sample" && validSample(event.data.sample)) apply(event.data.sample);
        };
        if (current) channel.postMessage({ type: "sample", sample: current });
        channel.postMessage({ type: "request" });
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) releaseTimer = setTimeout(() => {
          if (!listeners.size) { channel?.close(); channel = null; current = null; restored = false; }
        }, 0);
      };
    },
    publish: (input: SpotifyAmbientInput | null, observedAt = Date.now()) => {
      restore();
      if (current && (observedAt < current.at || (samePlayback(current.source, input) && !unfinishedCover))) return;
      const before = current?.source;
      const sameImage = before?.paletteImageUrl === input?.imageUrl;
      const sample: Sample = {
        at: Math.max(observedAt, (current?.at ?? 0) + 1), id: crypto.randomUUID(), step: 0,
        source: input ? { ...input, observedAt,
          colors: input.imageUrl ? before?.colors ?? null : null,
          previousColors: before?.previousColors ?? null,
          paletteAt: before?.paletteAt ?? 0,
          paletteImageUrl: before?.paletteImageUrl ?? null,
        } : null,
      };
      send(sample);
      if (!input?.imageUrl || (sameImage && before?.colors)) return;
      // One publisher samples the artwork; peers reuse both its colors and the
      // blend timestamp. Late image loads cannot replace a newer song.
      void paletteFromCover(input.imageUrl).then(palette => {
        if (current?.id !== sample.id || !sample.source) return;
        const paletteAt = Date.now();
        send({ ...sample, step: 1, source: { ...sample.source, colors: palette.ambientColors,
          previousColors: paletteAtTime(before, paletteAt) ?? palette.ambientColors, paletteAt, paletteImageUrl: input.imageUrl } });
      }).catch(() => {
        if (current?.id === sample.id && sample.source) send({ ...sample, step: 1, source: { ...sample.source, colors: null, previousColors: null, paletteImageUrl: null } });
      });
    },
  };
}

/** Palette transport only: never changes playback or starts a Spotify poller.
 * No persisted playing state can leak into a later desktop session. */
export function spotifyAmbientStore(ownerKey: string) {
  const key = ownerKey.trim().toLowerCase();
  let store = stores.get(key);
  if (!store) { store = createStore(key); stores.set(key, store); }
  return store;
}
