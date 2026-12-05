import "server-only";

import crypto from "node:crypto";
import db from "../db.ts";
import {
  connectedAppTokensFor,
  embeddedProviderRequest,
} from "../connected-apps/broker.ts";
import { readConnectedAppTokens } from "../connected-apps/vault.ts";
import { findNangoIntegration } from "../nango/catalog.ts";
import { ApiError } from "../hermes/route-core.ts";
import { createSpotifyHistoryStore } from "./history-store.ts";
import { likedSongsCollection, SPOTIFY_LIKED_SONGS_ID } from "./liked-songs.ts";
export { SPOTIFY_LIKED_SONGS_ID, SPOTIFY_LIKED_SONGS_URI } from "./liked-songs.ts";
import {
  selectSpotifyPhoneDevice,
  type SpotifyConnectDevice,
} from "./devices.ts";

export const SPOTIFY_CONNECTION_SLUG = "spotify";
export const spotifyListeningHistory = createSpotifyHistoryStore(db);
export const SPOTIFY_SKILL_SLUG = "spotify";
// Spotify's current Search API rejects values above 10. Keep this guard at
// the provider boundary so every caller, including playback queue resolution,
// stays valid even if it asks for a larger local result set.
export const SPOTIFY_SEARCH_RESULT_LIMIT = 10;
// Artist albums also cap each provider request at 10 results.
const SPOTIFY_ARTIST_ALBUM_PAGE_SIZE = 10;
const SPOTIFY_ARTIST_RELEASE_LIMIT = 30;
export const SPOTIFY_PLAYLIST_WRITE_SCOPE = "playlist-modify-private";
export const SPOTIFY_PUBLIC_PLAYLIST_WRITE_SCOPE = "playlist-modify-public";
export const SPOTIFY_REQUIRED_SCOPES = [
  "streaming",
  "user-read-email",
  "user-read-private",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-library-read",
  "user-library-modify",
  "playlist-read-private",
] as const;

// Private-playlist discovery was added after the first Spotify connections
// shipped. It enriches the dock, but it is not required for search, playback,
// liked songs, or playlist creation. Keep those existing grants usable instead
// of presenting a healthy, refreshable Spotify account as disconnected.
const SPOTIFY_OPTIONAL_CONNECTION_SCOPES = new Set<string>([
  "playlist-read-private",
]);

export interface SpotifyTrack {
  id: string;
  uri: string;
  name: string;
  artist: string;
  album: string;
  albumUri?: string;
  imageUrl: string | null;
  durationMs: number;
}

export interface SpotifyArtist {
  id: string;
  uri: string;
  name: string;
  imageUrl: string | null;
}

export interface SpotifyRelease {
  id: string;
  uri: string;
  name: string;
  imageUrl: string | null;
  type: "album" | "single" | "compilation";
  releaseDate: string;
}

export interface SpotifyArtistProfile {
  artist: SpotifyArtist;
  tracks: SpotifyTrack[];
  tracksSource: "top" | "search";
  releases: SpotifyRelease[];
  playlists: SpotifyLibraryPlaylist[];
  errors: Partial<Record<"tracks" | "releases" | "playlists", string>>;
}

export interface SpotifyPlaybackIntent {
  target: "inline" | "phone";
  revision: string;
  track: SpotifyTrack;
  queueUris: string[];
  requestedAt: string;
}

export interface SpotifyPlaybackState {
  track: SpotifyTrack;
  isPlaying: boolean;
  positionMs: number;
  shuffle: boolean;
  deviceId: string | null;
  deviceName: string | null;
  /** Authenticated SDK queue hints; absent on cloud/older-engine samples. */
  hasNextTrack?: boolean;
  repeatMode?: 0 | 1 | 2;
}

export interface SpotifyPlaylist {
  id: string;
  uri: string;
  name: string;
  description: string;
  trackCount: number;
  isPublic: false;
}

export interface SpotifyLibraryPlaylist {
  id: string;
  uri: string;
  kind: "playlist" | "liked-songs";
  name: string;
  description: string;
  imageUrl: string | null;
  trackCount: number | null;
  owner: string;
  ownerId: string;
  collaborative: boolean;
  isPublic: boolean | null;
  canAddTracks: boolean;
  canRemoveTracks: boolean;
  canEditDetails: boolean;
  canDelete: boolean;
}

type PlaybackIntentRow = {
  target: "inline" | "phone";
  revision: string;
  track_json: string;
  queue_json: string;
  requested_at: string;
};

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function scopes(value: string | null | undefined): Set<string> {
  return new Set((value ?? "").split(/\s+/).filter(Boolean));
}

export function spotifyConnectionStatus(userId: number): {
  configured: boolean;
  connected: boolean;
  status: "connected" | "needs_reauth" | "not_connected";
  playlistAccess: boolean;
  playlistWriteAccess: boolean;
} {
  const tokens = readConnectedAppTokens(userId, SPOTIFY_CONNECTION_SLUG);
  if (!tokens) {
    return {
      configured: false,
      connected: false,
      status: "not_connected",
      playlistAccess: false,
      playlistWriteAccess: false,
    };
  }
  const granted = scopes(tokens.scope);
  const playlistAccess = granted.has("playlist-read-private");
  const playlistWriteAccess =
    granted.has(SPOTIFY_PLAYLIST_WRITE_SCOPE) ||
    granted.has(SPOTIFY_PUBLIC_PLAYLIST_WRITE_SCOPE);
  const connected = SPOTIFY_REQUIRED_SCOPES.every(
    (scope) => granted.has(scope) || SPOTIFY_OPTIONAL_CONNECTION_SCOPES.has(scope),
  );
  return {
    configured: true,
    connected,
    status: connected ? "connected" : "needs_reauth",
    playlistAccess,
    playlistWriteAccess,
  };
}

export async function spotifyBrowserAccessToken(userId: number): Promise<{
  accessToken: string;
  expiresAt: string | null;
}> {
  const status = spotifyConnectionStatus(userId);
  if (!status.connected) {
    throw new ApiError(
      409,
      "spotify_connection_required",
      "Connect Spotify from Settings → Connections before using the player.",
    );
  }
  const tokens = await connectedAppTokensFor(userId, SPOTIFY_CONNECTION_SLUG);
  return { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt };
}

const spotifyRequestGlobal = globalThis as typeof globalThis & {
  spotifyRequestPolicy?: {
    cooldowns: Map<string, number>;
    reads: Map<string, Promise<unknown>>;
  };
};
const spotifyRequestPolicy = spotifyRequestGlobal.spotifyRequestPolicy ??= {
  cooldowns: new Map(),
  reads: new Map(),
};

// Use a recent provider sample only for the same account and visible track.
// Each read owns its slot, so a response overtaken by a write cannot re-arm it.
const seekSamples = new Map<number, { account: string; at: number; playback: SpotifyPlaybackState | null }>();
function spotifyAccountKey(userId: number) {
  const token = readConnectedAppTokens(userId, SPOTIFY_CONNECTION_SLUG)?.accessToken ?? "";
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function recentSpotifySeekPlayback(userId: number, trackUri: string) {
  const sample = seekSamples.get(userId);
  const playback = sample?.playback;
  if (!sample || !playback?.deviceId || playback.track.uri !== trackUri) return null;
  const age = Date.now() - sample.at;
  if (age < 0 || age > 10_000 || sample.account !== spotifyAccountKey(userId)) return null;
  if (playback.isPlaying && playback.positionMs + age + 1_000 >= playback.track.durationMs) return null;
  return playback;
}

function spotifyCooldownError(retryAfterMs: number): ApiError {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1_000));
  const wait = seconds < 60 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
  return Object.assign(new ApiError(429, "spotify_rate_limited", `Spotify is receiving too many requests. Try again in ${wait}.`), { retryAfterMs });
}

export async function spotifyApiRequest(input: {
  userId: number;
  method: "GET" | "POST" | "PUT" | "DELETE";
  endpoint: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
}): Promise<unknown> {
  if (!spotifyConnectionStatus(input.userId).connected) {
    throw new ApiError(
      409,
      "spotify_connection_required",
      "Connect Spotify from Settings → Connections before using the player.",
    );
  }
  const integration = findNangoIntegration(SPOTIFY_CONNECTION_SLUG);
  if (!integration) {
    throw new ApiError(503, "spotify_unavailable", "Spotify is temporarily unavailable.");
  }
  // Playback reads and writes share a cooldown across all mounted players.
  // Other endpoints can have their own limits, so browsing stays available.
  const resource = /^\/v1\/me\/player(?:\/|$)/u.test(input.endpoint) ? "/v1/me/player" : input.endpoint;
  const cooldownKey = `${input.userId}:${resource}`;
  const now = Date.now();
  for (const [key, until] of spotifyRequestPolicy.cooldowns) {
    if (until <= now) spotifyRequestPolicy.cooldowns.delete(key);
  }
  const retryAt = spotifyRequestPolicy.cooldowns.get(cooldownKey);
  if (retryAt && retryAt > now) throw spotifyCooldownError(retryAt - now);
  const readKey = input.method === "GET" && !input.signal ? `${input.userId}:${input.endpoint}:${JSON.stringify(input.query ?? {})}` : null;
  const pending = readKey ? spotifyRequestPolicy.reads.get(readKey) : null;
  if (pending) return pending;
  const seekWrite = input.method === "PUT" && input.endpoint === "/v1/me/player/seek";
  const seekSample = seekWrite ? seekSamples.get(input.userId) : null;
  const playbackWrite = input.method !== "GET" && resource === "/v1/me/player" && !seekWrite;
  if (playbackWrite) {
    seekSamples.delete(input.userId);
    spotifyRequestPolicy.reads.delete(`${input.userId}:/v1/me/player:{}`);
  }
  const send = () => embeddedProviderRequest({
    userId: input.userId,
    integration,
    signal: input.signal,
    request: {
      method: input.method,
      endpoint: input.endpoint,
      ...(input.query ? { query: input.query } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    },
  });
  const request: Promise<unknown> = Promise.resolve().then(async () => {
    try {
      return await send();
    } catch (error) {
      // One broken connection must not blank every mounted player. Retry only
      // the read: a timed-out next/previous command may already have succeeded.
      if (input.method !== "GET" || input.endpoint !== "/v1/me/player" ||
        !(error instanceof ApiError) || error.code !== "provider_unavailable") throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
      return send();
    }
  }).then(value => {
    if (seekSample?.playback && seekSample === seekSamples.get(input.userId) &&
      seekSample.playback.deviceId === input.query?.device_id && typeof input.query.position_ms === "number") {
      // Detach any read that started before the acknowledgement. It may still
      // resolve for its caller, but cannot overwrite this position or extend its age.
      seekSamples.set(input.userId, {
        ...seekSample, playback: { ...seekSample.playback, positionMs: input.query.position_ms },
      });
      spotifyRequestPolicy.reads.delete(`${input.userId}:/v1/me/player:{}`);
    }
    return value;
  }).catch((error: unknown) => {
    if (seekWrite && seekSamples.get(input.userId) === seekSample) seekSamples.delete(input.userId);
    if (error instanceof ApiError && error.code === "spotify_rate_limited") {
      const supplied = (error as ApiError & { retryAfterMs?: number }).retryAfterMs;
      const retryAfterMs = typeof supplied === "number" && Number.isFinite(supplied) ? Math.max(1_000, supplied) : 60_000;
      const until = Math.max(spotifyRequestPolicy.cooldowns.get(cooldownKey) ?? 0, Date.now() + retryAfterMs);
      spotifyRequestPolicy.cooldowns.set(cooldownKey, until);
      while (spotifyRequestPolicy.cooldowns.size > 128) {
        spotifyRequestPolicy.cooldowns.delete(spotifyRequestPolicy.cooldowns.keys().next().value!);
      }
      throw spotifyCooldownError(until - Date.now());
    }
    throw error;
  }).finally(() => {
    if (playbackWrite) {
      seekSamples.delete(input.userId);
      spotifyRequestPolicy.reads.delete(`${input.userId}:/v1/me/player:{}`);
    }
    if (readKey && spotifyRequestPolicy.reads.get(readKey) === request) spotifyRequestPolicy.reads.delete(readKey);
  });
  if (readKey) spotifyRequestPolicy.reads.set(readKey, request);
  return request;
}

export async function spotifySavedTrackFlags(
  userId: number,
  trackIds: string[],
): Promise<Record<string, boolean>> {
  if (!trackIds.length || trackIds.length > 40 || trackIds.some(id => !/^[A-Za-z0-9]{10,64}$/.test(id))) {
    throw new ApiError(400, "invalid_spotify_track", "The Spotify track is invalid.");
  }
  const payload = await spotifyApiRequest({
    userId,
    method: "GET",
    endpoint: "/v1/me/library/contains",
    query: { uris: trackIds.map(id => `spotify:track:${id}`).join(",") },
  });
  if (!Array.isArray(payload) || payload.length !== trackIds.length || payload.some(item => typeof item !== "boolean")) {
    throw new ApiError(502, "spotify_library_invalid_response", "Spotify could not confirm your saved songs.");
  }
  return Object.fromEntries(trackIds.map((id, index) => [id, payload[index]]));
}

export async function spotifyLibraryContains(userId: number, trackId: string): Promise<boolean> {
  return (await spotifySavedTrackFlags(userId, [trackId]))[trackId];
}

function safeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const allowed =
      url.protocol === "https:" &&
      (url.hostname === "i.scdn.co" ||
        url.hostname.endsWith(".spotifycdn.com") ||
        url.hostname === "mosaic.scdn.co");
    return allowed ? url.toString() : null;
  } catch {
    return null;
  }
}

function spotifyArtist(value: unknown): SpotifyArtist | null {
  const artist = objectRecord(value);
  const id = typeof artist?.id === "string" ? artist.id : "";
  const uri = typeof artist?.uri === "string" ? artist.uri : "";
  const name = typeof artist?.name === "string" ? artist.name.trim() : "";
  if (!/^[A-Za-z0-9]{10,64}$/.test(id) || uri !== `spotify:artist:${id}` || !name) return null;
  const images = Array.isArray(artist?.images) ? artist.images : [];
  return {
    id,
    uri,
    name: name.slice(0, 300),
    imageUrl: images.map(objectRecord).map((image) => safeImageUrl(image?.url)).find(Boolean) ?? null,
  };
}

function spotifyTrack(value: unknown): SpotifyTrack | null {
  const track = objectRecord(value);
  const album = objectRecord(track?.album);
  const artists = Array.isArray(track?.artists) ? track.artists : [];
  const artistNames = artists
    .map(objectRecord)
    .map((artist) => (typeof artist?.name === "string" ? artist.name.trim() : ""))
    .filter(Boolean);
  const images = Array.isArray(album?.images) ? album.images : [];
  const imageUrl = images
    .map(objectRecord)
    .map((image) => safeImageUrl(image?.url))
    .find(Boolean) ?? null;
  const id = typeof track?.id === "string" ? track.id : "";
  const uri = typeof track?.uri === "string" ? track.uri : "";
  const name = typeof track?.name === "string" ? track.name.trim() : "";
  const albumName = typeof album?.name === "string" ? album.name.trim() : "";
  const albumUri = typeof album?.uri === "string" && /^spotify:album:[A-Za-z0-9]{10,64}$/.test(album.uri) ? album.uri : undefined;
  const durationMs = Number(track?.duration_ms);
  if (
    !/^[A-Za-z0-9]{10,64}$/.test(id) ||
    uri !== `spotify:track:${id}` ||
    !name ||
    !artistNames.length ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return null;
  }
  return {
    id,
    uri,
    name: name.slice(0, 300),
    artist: artistNames.join(", ").slice(0, 300),
    album: albumName.slice(0, 300),
    ...(albumUri ? { albumUri } : {}),
    imageUrl,
    durationMs: Math.round(durationMs),
  };
}

// Spotify restricts Recommendations for some app registrations. Avoid probing
// a known denial on every click, while allowing a reconnected account to retry.
const recommendationsUnavailable = new Map<string, number>();

function radioTracks(values: unknown, seed: SpotifyTrack, seedArtist: string, recent: SpotifyTrack[]): string[] {
  if (!Array.isArray(values)) return [];
  const seenUris = new Set([seed.uri]);
  const seenSongs = new Set([seedArtist + "\n" + seed.name.toLowerCase()]);
  const recentUris = new Set(recent.map(track => track.uri));
  const candidates: { track: SpotifyTrack; artist: string }[] = [];
  for (const value of values) {
    const raw = objectRecord(value);
    if (raw?.is_playable === false || raw?.is_local || objectRecord(raw?.restrictions)?.reason) continue;
    const track = spotifyTrack(raw);
    if (!track || seenUris.has(track.uri)) continue;
    const sameAlbum = seed.albumUri && track.albumUri
      ? track.albumUri === seed.albumUri
      : seed.album && track.album.toLowerCase() === seed.album.toLowerCase();
    if (sameAlbum) continue;
    const artists = Array.isArray(raw?.artists) ? raw.artists : [];
    const primaryName = objectRecord(artists[0])?.name;
    const artist = (typeof primaryName === "string" ? primaryName : track.artist).trim().toLowerCase();
    const song = artist + "\n" + track.name.toLowerCase();
    if (seenSongs.has(song)) continue;
    seenUris.add(track.uri);
    seenSongs.add(song);
    candidates.push({ track, artist });
  }
  // Keep the provider's ranking within each group. Give unheard songs and
  // different artists the first slots even when search groups an artist's hits.
  candidates.sort((a, b) => Number(recentUris.has(a.track.uri)) - Number(recentUris.has(b.track.uri)));
  const seenArtists = new Set([seedArtist]);
  const seenAlbums = new Set<string>();
  const first: string[] = [];
  const rest: string[] = [];
  for (const { track, artist } of candidates) {
    const album = track.albumUri ?? (track.album && artist + "\n" + track.album.toLowerCase());
    if (album && seenAlbums.has(album)) continue;
    if (album) seenAlbums.add(album);
    (seenArtists.has(artist) ? rest : first).push(track.uri);
    seenArtists.add(artist);
  }
  return [...first, ...rest];
}

/** Build a single playback command so a late lookup cannot append songs to a new session. */
export async function spotifySongRadio(userId: number, trackUri: string, signal: AbortSignal) {
  const solo = { uris: [trackUri] };
  const trackId = trackUri.slice("spotify:track:".length);
  const get = async (endpoint: string, query?: Record<string, string | number>) => {
    signal.throwIfAborted();
    return objectRecord(await spotifyApiRequest({ userId, method: "GET", endpoint, query, signal }));
  };
  try {
    const raw = await get(`/v1/tracks/${trackId}`);
    const seed = spotifyTrack(raw);
    if (!seed || (seed.uri !== trackUri && objectRecord(raw?.linked_from)?.uri !== trackUri)) return solo;
    // A one-track release ends at the seed, which lets Spotify itself supply
    // personalized Autoplay on devices that support it.
    if (seed.albumUri && objectRecord(raw?.album)?.total_tracks === 1) {
      return { context_uri: seed.albumUri, offset: { uri: trackUri } };
    }

    const artists = Array.isArray(raw?.artists) ? raw.artists.map(objectRecord) : [];
    const lead = artists[0];
    const seedArtist = (typeof lead?.name === "string" ? lead.name : seed.artist).trim().toLowerCase();
    const recent = spotifyListeningHistory.read(userId);
    const key = `${userId}:${spotifyAccountKey(userId)}`;
    if ((recommendationsUnavailable.get(key) ?? 0) <= Date.now()) {
      try {
        const result = await get("/v1/recommendations", { seed_tracks: trackId, limit: 30 });
        const next = radioTracks(result?.tracks, seed, seedArtist, recent);
        if (next.length) return { uris: [trackUri, ...next] };
      } catch (error) {
        if (!(error instanceof ApiError) || (error.status !== 403 && !/HTTP (?:404|410)\b/u.test(error.message))) throw error;
        recommendationsUnavailable.set(key, Date.now() + 60 * 60_000);
        if (recommendationsUnavailable.size > 128) {
          recommendationsUnavailable.delete(recommendationsUnavailable.keys().next().value!);
        }
      }
    }

    const artist = typeof lead?.id === "string" && /^[A-Za-z0-9]{10,64}$/u.test(lead.id)
      ? await get(`/v1/artists/${lead.id}`) : null;
    const genre = Array.isArray(artist?.genres) ? artist.genres.find(g => typeof g === "string" && g.trim()) : null;
    const search = async (field: "genre" | "artist", term: string) => {
      const q = `${field}:"${term.replace(/["\\]/gu, " ").slice(0, 170)}"`;
      const result = await get("/v1/search", { q, type: "track", limit: SPOTIFY_SEARCH_RESULT_LIMIT });
      return radioTracks(objectRecord(result?.tracks)?.items, seed, seedArtist, recent);
    };
    if (genre) {
      const next = await search("genre", genre);
      if (next.length) return { uris: [trackUri, ...next] };
    }
    const artistName = artists[1]?.name ?? lead?.name;
    return typeof artistName === "string" ? { uris: [trackUri, ...await search("artist", artistName)] } : solo;
  } catch {
    // Optional discovery must never prevent the requested song from playing.
    return solo;
  }
}

function spotifyLikedSongsCollection(value: unknown): SpotifyLibraryPlaylist {
  const total = objectRecord(value)?.total;
  return {
    ...likedSongsCollection,
    trackCount: typeof total === "number" && Number.isFinite(total) ? Math.max(0, Math.round(total)) : null,
  };
}

function spotifySavedTracks(value: unknown): SpotifyTrack[] {
  const page = objectRecord(value);
  return (Array.isArray(page?.items) ? page.items : [])
    .map((value) => {
      const item = objectRecord(value);
      return spotifyTrack(item?.track ?? item?.item ?? value);
    })
    .filter((track): track is SpotifyTrack => Boolean(track));
}

function spotifyLibraryPlaylist(value: unknown): SpotifyLibraryPlaylist | null {
  const playlist = objectRecord(value);
  const owner = objectRecord(playlist?.owner);
  const itemCollection = objectRecord(playlist?.items) ?? objectRecord(playlist?.tracks);
  const images = Array.isArray(playlist?.images) ? playlist.images : [];
  const imageUrl = images
    .map(objectRecord)
    .map((image) => safeImageUrl(image?.url))
    .find(Boolean) ?? null;
  const id = typeof playlist?.id === "string" ? playlist.id : "";
  const uri = typeof playlist?.uri === "string" ? playlist.uri : "";
  const name = typeof playlist?.name === "string" ? playlist.name.trim() : "";
  const description =
    typeof playlist?.description === "string" ? playlist.description.trim() : "";
  const ownerName =
    typeof owner?.display_name === "string" && owner.display_name.trim()
      ? owner.display_name.trim()
      : "Spotify";
  const ownerId = typeof owner?.id === "string" ? owner.id : "";
  const trackCount = Number(itemCollection?.total);
  if (!/^[A-Za-z0-9]{10,64}$/.test(id) || uri !== `spotify:playlist:${id}` || !name) {
    return null;
  }
  return {
    id,
    uri,
    kind: "playlist",
    name: name.slice(0, 300),
    description: description.slice(0, 500),
    imageUrl,
    trackCount: Number.isFinite(trackCount) ? Math.max(0, Math.round(trackCount)) : 0,
    owner: ownerName.slice(0, 200),
    ownerId,
    collaborative: playlist?.collaborative === true,
    isPublic: typeof playlist?.public === "boolean" ? playlist.public : null,
    canAddTracks: false,
    canRemoveTracks: false,
    canEditDetails: false,
    canDelete: false,
  };
}

function spotifyPlaylistCapabilities(
  playlist: SpotifyLibraryPlaylist,
  currentUserId: string,
): SpotifyLibraryPlaylist {
  if (playlist.kind === "liked-songs") return playlist;
  const owned = Boolean(currentUserId) && playlist.ownerId === currentUserId;
  const editable = owned || playlist.collaborative;
  return {
    ...playlist,
    canAddTracks: editable,
    canRemoveTracks: editable,
    canEditDetails: owned,
    canDelete: owned,
  };
}

export async function spotifyCurrentPlaybackState(
  userId: number,
): Promise<SpotifyPlaybackState | null> {
  const started = Date.now();
  const account = spotifyAccountKey(userId);
  const previous = seekSamples.get(userId);
  const sample = { account, at: previous?.at ?? 0, playback: previous?.account === account ? previous.playback : null };
  seekSamples.set(userId, sample);
  if (seekSamples.size > 256) seekSamples.delete(seekSamples.keys().next().value!);
  const playback = objectRecord(
    await spotifyApiRequest({
      userId,
      method: "GET",
      endpoint: "/v1/me/player",
    }).catch((error: unknown) => {
      if (seekSamples.get(userId) === sample) seekSamples.delete(userId);
      throw error;
    }),
  );
  const track = spotifyTrack(playback?.item);
  if (!playback || !track) { sample.playback = null; return null; }
  const device = objectRecord(playback.device);
  const progressMs = Number(playback.progress_ms);
  const providerDeviceId = typeof device?.id === "string" ? device.id : null;
  if (playback.is_playing === true && seekSamples.get(userId) === sample) spotifyListeningHistory.record(userId, track);
  sample.at = started;
  sample.playback = {
    track,
    isPlaying: playback.is_playing === true,
    positionMs: Number.isFinite(progressMs)
      ? Math.max(0, Math.min(track.durationMs, Math.round(progressMs)))
      : 0,
    shuffle: playback.shuffle_state === true,
    deviceId: providerDeviceId,
    deviceName: typeof device?.name === "string" ? device.name.trim() || null : null,
  };
  return sample.playback;
}

export async function spotifyPhonePlaybackDevice(
  userId: number,
): Promise<SpotifyConnectDevice | null> {
  const payload = await spotifyApiRequest({
    userId,
    method: "GET",
    endpoint: "/v1/me/player/devices",
  });
  return selectSpotifyPhoneDevice(payload);
}

export async function activateSpotifyPhonePlayback(input: {
  userId: number;
  device: SpotifyConnectDevice;
  play: boolean;
}): Promise<SpotifyConnectDevice> {
  if (input.device.isActive) return input.device;
  await spotifyApiRequest({
    userId: input.userId,
    method: "PUT",
    endpoint: "/v1/me/player",
    body: {
      device_ids: [input.device.id],
      play: input.play,
    },
  });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const current = await spotifyPhonePlaybackDevice(input.userId);
    if (current?.id === input.device.id && current.isActive) return current;
  }
  throw new ApiError(
    502,
    "spotify_phone_activation_failed",
    "Spotify could not make your phone the active playback device.",
  );
}

export async function searchSpotifyTracks(
  userId: number,
  query: string,
  limit = 10,
): Promise<SpotifyTrack[]> {
  return (await searchSpotifyCatalog(userId, query, limit, "track")).tracks;
}

export async function searchSpotifyCatalog(
  userId: number,
  query: string,
  limit = 10,
  type: "track" | "track,artist" = "track,artist",
): Promise<{ tracks: SpotifyTrack[]; artists: SpotifyArtist[] }> {
  const normalized = query.trim().slice(0, 200);
  if (!normalized) {
    throw new ApiError(400, "spotify_query_required", "A track or artist is required.");
  }
  const payload = objectRecord(
    await spotifyApiRequest({
      userId,
      method: "GET",
      endpoint: "/v1/search",
      query: {
        q: normalized,
        type,
        limit: Math.min(SPOTIFY_SEARCH_RESULT_LIMIT, Math.max(1, limit)),
      },
    }),
  );
  const tracks = objectRecord(payload?.tracks);
  const artists = objectRecord(payload?.artists);
  return {
    tracks: (Array.isArray(tracks?.items) ? tracks.items : [])
      .map(spotifyTrack)
      .filter((track): track is SpotifyTrack => Boolean(track)),
    artists: (Array.isArray(artists?.items) ? artists.items : [])
      .map(spotifyArtist)
      .filter((artist): artist is SpotifyArtist => Boolean(artist)),
  };
}

function spotifyRelease(value: unknown): SpotifyRelease | null {
  const album = objectRecord(value);
  const id = typeof album?.id === "string" ? album.id : "";
  const uri = typeof album?.uri === "string" ? album.uri : "";
  const name = typeof album?.name === "string" ? album.name.trim() : "";
  if (!/^[A-Za-z0-9]{10,64}$/.test(id) || uri !== `spotify:album:${id}` || !name) return null;
  const images = Array.isArray(album?.images) ? album.images : [];
  return {
    id, uri, name: name.slice(0, 300),
    imageUrl: images.map(objectRecord).map((image) => safeImageUrl(image?.url)).find(Boolean) ?? null,
    type: album?.album_type === "single" ? "single" : album?.album_type === "compilation" ? "compilation" : "album",
    releaseDate: typeof album?.release_date === "string" ? album.release_date.slice(0, 10) : "",
  };
}

async function spotifyArtistSongs(userId: number, artist: SpotifyArtist): Promise<Pick<SpotifyArtistProfile, "tracks" | "tracksSource">> {
  try {
    const payload = objectRecord(await spotifyApiRequest({userId, method: "GET", endpoint: `/v1/artists/${artist.id}/top-tracks`}));
    return {
      tracks: (Array.isArray(payload?.tracks) ? payload.tracks : []).map(spotifyTrack).filter((track): track is SpotifyTrack => Boolean(track)),
      tracksSource: "top",
    };
  } catch (error) {
    // Development-mode connections lost this endpoint in February 2026.
    // Preserve access to the artist's songs without inventing a popularity ranking.
    if (!(error instanceof ApiError) || (error.status !== 403 && !/HTTP (?:404|410)/u.test(error.message))) throw error;
    const payload = objectRecord(await spotifyApiRequest({
      userId, method: "GET", endpoint: "/v1/search",
      query: {q: `artist:"${artist.name.replace(/["\\]/gu, " ")}"`, type: "track", limit: SPOTIFY_SEARCH_RESULT_LIMIT},
    }));
    const tracks = objectRecord(payload?.tracks);
    return {
      tracks: (Array.isArray(tracks?.items) ? tracks.items : [])
        .filter((value) => {
          const track = objectRecord(value);
          return Array.isArray(track?.artists) && track.artists.some((item) => objectRecord(item)?.id === artist.id);
        })
        .map(spotifyTrack).filter((track): track is SpotifyTrack => Boolean(track)),
      tracksSource: "search",
    };
  }
}

async function spotifyArtistReleasePage(userId: number, artistId: string): Promise<{ items: unknown[] }> {
  const items: unknown[] = [];
  for (let offset = 0; offset < SPOTIFY_ARTIST_RELEASE_LIMIT; offset += SPOTIFY_ARTIST_ALBUM_PAGE_SIZE) {
    const page = objectRecord(await spotifyApiRequest({
      userId,
      method: "GET",
      endpoint: `/v1/artists/${artistId}/albums`,
      query: { include_groups: "album,single,compilation", limit: SPOTIFY_ARTIST_ALBUM_PAGE_SIZE, offset },
    }));
    const pageItems = Array.isArray(page?.items) ? page.items : [];
    items.push(...pageItems.slice(0, SPOTIFY_ARTIST_ALBUM_PAGE_SIZE));
    if (!page?.next || !pageItems.length) break;
  }
  return { items };
}

export async function spotifyArtistProfile(userId: number, artistId: string): Promise<SpotifyArtistProfile> {
  if (!/^[A-Za-z0-9]{10,64}$/.test(artistId)) throw new ApiError(400, "invalid_spotify_artist", "The Spotify artist is invalid.");
  const artist = spotifyArtist(await spotifyApiRequest({userId, method: "GET", endpoint: `/v1/artists/${artistId}`}));
  if (!artist || artist.id !== artistId) throw new ApiError(502, "spotify_artist_unavailable", "This artist profile is unavailable. Try again shortly.");
  const [songs, releases, playlists] = await Promise.allSettled([
    spotifyArtistSongs(userId, artist),
    spotifyArtistReleasePage(userId, artistId),
    spotifyApiRequest({userId, method: "GET", endpoint: "/v1/search", query: {q: artist.name, type: "playlist", limit: 10}}),
  ]);
  const errors: SpotifyArtistProfile["errors"] = {};
  const readSection = (key: keyof typeof errors, result: PromiseSettledResult<unknown>) => {
    if (result.status === "fulfilled") return objectRecord(result.value);
    errors[key] = result.reason instanceof ApiError ? result.reason.message : `Could not load ${key}. Try again.`;
    return null;
  };
  readSection("tracks", songs);
  const releasePage = readSection("releases", releases);
  const playlistPage = objectRecord(readSection("playlists", playlists)?.playlists);
  return {
    artist,
    ...(songs.status === "fulfilled" ? songs.value : {tracks: [], tracksSource: "top" as const}),
    releases: (Array.isArray(releasePage?.items) ? releasePage.items : [])
      .map(spotifyRelease).filter((release): release is SpotifyRelease => Boolean(release))
      .filter((release, index, items) => items.findIndex((item) => item.id === release.id) === index),
    // Search results are playlists about the artist, not necessarily owned by them.
    playlists: (Array.isArray(playlistPage?.items) ? playlistPage.items : [])
      .map(spotifyLibraryPlaylist).filter((playlist): playlist is SpotifyLibraryPlaylist => Boolean(playlist)),
    errors,
  };
}

const spotifyLibraryMetadataCache = new Map<string, {
  expiresAt: number;
  request: Promise<unknown>;
}>();

function spotifyLibraryMetadata(userId: number, endpoint: "/v1/me" | "/v1/me/tracks"): Promise<unknown> {
  // Separate connections, including reconnects to a different Spotify account.
  const token = readConnectedAppTokens(userId, SPOTIFY_CONNECTION_SLUG)?.accessToken ?? "";
  const key = `${userId}:${crypto.createHash("sha256").update(token).digest("hex")}:${endpoint}`;
  const cached = spotifyLibraryMetadataCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.request;
  const entry = {
    expiresAt: Date.now() + (endpoint === "/v1/me" ? 5 * 60_000 : 30_000),
    request: Promise.resolve<unknown>(null),
  };
  entry.request = spotifyApiRequest({
    userId,
    method: "GET",
    endpoint,
    ...(endpoint === "/v1/me/tracks" ? { query: { limit: 1 } } : {}),
  }).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === "spotify_rate_limited") {
      const retryAfterMs = (error as ApiError & { retryAfterMs?: number }).retryAfterMs;
      entry.expiresAt = Date.now() + Math.max(60_000, retryAfterMs ?? 0);
    } else if (spotifyLibraryMetadataCache.get(key) === entry) {
      spotifyLibraryMetadataCache.delete(key);
    }
    throw error;
  });
  spotifyLibraryMetadataCache.set(key, entry);
  while (spotifyLibraryMetadataCache.size > 128) {
    spotifyLibraryMetadataCache.delete(spotifyLibraryMetadataCache.keys().next().value!);
  }
  return entry.request;
}

function optionalSpotifyLibraryMetadata(error: unknown): null {
  if (error instanceof ApiError && error.code === "spotify_rate_limited") return null;
  throw error;
}

export async function spotifyUserPlaylists(
  userId: number,
  limit = 20,
): Promise<SpotifyLibraryPlaylist[]> {
  // Saved tracks are a built-in collection. The optional count can fail
  // independently of both the playlist index and the full saved-tracks read.
  const likedSongsRequest = spotifyLibraryMetadata(userId, "/v1/me/tracks").catch((error: unknown) => {
    if (error instanceof ApiError && (error.status >= 500 || error.code === "provider_request_forbidden")) return null;
    return optionalSpotifyLibraryMetadata(error);
  });
  if (!spotifyConnectionStatus(userId).playlistAccess) {
    return [spotifyLikedSongsCollection(await likedSongsRequest)];
  }
  try {
    const [likedSongsPayload, playlistPayload, profilePayload] = await Promise.all([
      likedSongsRequest,
      spotifyApiRequest({
        userId,
        method: "GET",
        endpoint: "/v1/me/playlists",
        query: { limit: Math.min(50, Math.max(1, limit)) },
      }),
      spotifyLibraryMetadata(userId, "/v1/me").catch(optionalSpotifyLibraryMetadata),
    ]);
    const payload = objectRecord(playlistPayload);
    const profile = objectRecord(profilePayload);
    const currentUserId = typeof profile?.id === "string" ? profile.id : "";
    const playlists = (Array.isArray(payload?.items) ? payload.items : [])
      .map(spotifyLibraryPlaylist)
      .filter((playlist): playlist is SpotifyLibraryPlaylist => Boolean(playlist))
      .map((playlist) => spotifyPlaylistCapabilities(playlist, currentUserId))
      .filter(
        (playlist) => !currentUserId || playlist.ownerId === currentUserId || playlist.collaborative,
      );
    return [spotifyLikedSongsCollection(likedSongsPayload), ...playlists];
  } catch (error) {
    if (error instanceof ApiError && error.code === "provider_request_forbidden") {
      return [spotifyLikedSongsCollection(await likedSongsRequest)];
    }
    throw error;
  }
}

export async function spotifyPlaylistTracks(
  userId: number,
  playlistId: string,
  limit = 40,
): Promise<{ playlist: SpotifyLibraryPlaylist; tracks: SpotifyTrack[] }> {
  if (playlistId === SPOTIFY_LIKED_SONGS_ID) {
    const payload = await spotifyApiRequest({
      userId,
      method: "GET",
      endpoint: "/v1/me/tracks",
      query: { limit: Math.min(50, Math.max(1, limit)) },
    });
    return {
      playlist: spotifyLikedSongsCollection(payload),
      tracks: spotifySavedTracks(payload),
    };
  }
  if (!/^[A-Za-z0-9]{10,64}$/.test(playlistId)) {
    throw new ApiError(400, "invalid_spotify_playlist", "The Spotify playlist is invalid.");
  }
  const [playlistPayload, itemsPayload, profilePayload] = await Promise.all([
    spotifyApiRequest({
      userId,
      method: "GET",
      endpoint: `/v1/playlists/${playlistId}`,
    }),
    spotifyApiRequest({
      userId,
      method: "GET",
      endpoint: `/v1/playlists/${playlistId}/items`,
      query: { limit: Math.min(50, Math.max(1, limit)) },
    }),
    spotifyLibraryMetadata(userId, "/v1/me").catch(optionalSpotifyLibraryMetadata),
  ]);
  const parsedPlaylist = spotifyLibraryPlaylist(playlistPayload);
  if (!parsedPlaylist) {
    throw new ApiError(502, "spotify_playlist_invalid_response", "Spotify returned an invalid playlist.");
  }
  const profile = objectRecord(profilePayload);
  const currentUserId = typeof profile?.id === "string" ? profile.id : "";
  const playlist = spotifyPlaylistCapabilities(parsedPlaylist, currentUserId);
  const items = objectRecord(itemsPayload);
  const tracks = (Array.isArray(items?.items) ? items.items : [])
    .map((value) => {
      const item = objectRecord(value);
      return spotifyTrack(item?.item ?? item?.track ?? value);
    })
    .filter((track): track is SpotifyTrack => Boolean(track));
  return { playlist, tracks };
}

function spotifyTrackUri(value: string): string {
  const uri = value.trim();
  if (!/^spotify:track:[A-Za-z0-9]{10,64}$/.test(uri)) {
    throw new ApiError(400, "invalid_spotify_track", "The Spotify track is invalid.");
  }
  return uri;
}

function spotifyPlaylistId(value: string): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9]{10,64}$/.test(id)) {
    throw new ApiError(400, "invalid_spotify_playlist", "The Spotify playlist is invalid.");
  }
  return id;
}

async function spotifyManagedPlaylist(
  userId: number,
  playlistId: string,
): Promise<SpotifyLibraryPlaylist> {
  const id = spotifyPlaylistId(playlistId);
  const [playlistPayload, profilePayload] = await Promise.all([
    spotifyApiRequest({ userId, method: "GET", endpoint: `/v1/playlists/${id}` }),
    spotifyLibraryMetadata(userId, "/v1/me"),
  ]);
  const playlist = spotifyLibraryPlaylist(playlistPayload);
  const profile = objectRecord(profilePayload);
  const currentUserId = typeof profile?.id === "string" ? profile.id : "";
  if (!playlist) {
    throw new ApiError(502, "spotify_playlist_invalid_response", "Spotify returned an invalid playlist.");
  }
  return spotifyPlaylistCapabilities(playlist, currentUserId);
}

async function requireSpotifyPlaylistWriteScope(
  userId: number,
  playlist: Pick<SpotifyLibraryPlaylist, "isPublic"> = { isPublic: false },
): Promise<void> {
  const requiredScope = playlist.isPublic === true
    ? SPOTIFY_PUBLIC_PLAYLIST_WRITE_SCOPE
    : SPOTIFY_PLAYLIST_WRITE_SCOPE;
  const tokens = await connectedAppTokensFor(userId, SPOTIFY_CONNECTION_SLUG);
  if (!scopes(tokens.scope).has(requiredScope)) {
    throw new ApiError(
      409,
      "spotify_playlist_permission_required",
      "Reconnect Spotify from Settings → Connections to manage your playlists.",
    );
  }
}

export async function spotifySetTrackSaved(
  userId: number,
  trackUriValue: string,
  saved: boolean,
): Promise<void> {
  const trackUri = spotifyTrackUri(trackUriValue);
  await spotifyApiRequest({
    userId,
    method: saved ? "PUT" : "DELETE",
    endpoint: "/v1/me/library",
    query: { uris: trackUri },
  });
  spotifyLibraryMetadataCache.delete(`${userId}:${spotifyAccountKey(userId)}:/v1/me/tracks`);
}

export async function spotifyAddTrackToPlaylist(input: {
  userId: number;
  playlistId: string;
  trackUri: string;
}): Promise<void> {
  const trackUri = spotifyTrackUri(input.trackUri);
  if (input.playlistId === SPOTIFY_LIKED_SONGS_ID) {
    await spotifySetTrackSaved(input.userId, trackUri, true);
    return;
  }
  const playlist = await spotifyManagedPlaylist(input.userId, input.playlistId);
  if (!playlist.canAddTracks) {
    throw new ApiError(403, "spotify_playlist_not_editable", "You cannot add songs to that playlist.");
  }
  await requireSpotifyPlaylistWriteScope(input.userId, playlist);
  await spotifyApiRequest({
    userId: input.userId,
    method: "POST",
    endpoint: `/v1/playlists/${playlist.id}/items`,
    body: { uris: [trackUri] },
  });
}

export async function spotifyRemoveTrackFromPlaylist(input: {
  userId: number;
  playlistId: string;
  trackUri: string;
}): Promise<void> {
  const trackUri = spotifyTrackUri(input.trackUri);
  if (input.playlistId === SPOTIFY_LIKED_SONGS_ID) {
    await spotifySetTrackSaved(input.userId, trackUri, false);
    return;
  }
  const playlist = await spotifyManagedPlaylist(input.userId, input.playlistId);
  if (!playlist.canRemoveTracks) {
    throw new ApiError(403, "spotify_playlist_not_editable", "You cannot remove songs from that playlist.");
  }
  await requireSpotifyPlaylistWriteScope(input.userId, playlist);
  await spotifyApiRequest({
    userId: input.userId,
    method: "DELETE",
    endpoint: `/v1/playlists/${playlist.id}/items`,
    body: { items: [{ uri: trackUri }] },
  });
}

export async function spotifyCreateManagedPlaylist(input: {
  userId: number;
  name: string;
  trackUri?: string;
}): Promise<SpotifyLibraryPlaylist> {
  const name = input.name.trim().replace(/\s+/gu, " ").slice(0, 100);
  if (!name) {
    throw new ApiError(400, "spotify_playlist_name_required", "A playlist name is required.");
  }
  const trackUri = input.trackUri ? spotifyTrackUri(input.trackUri) : null;
  await requireSpotifyPlaylistWriteScope(input.userId);
  const createdPayload = await spotifyApiRequest({
    userId: input.userId,
    method: "POST",
    endpoint: "/v1/me/playlists",
    body: {
      name,
      public: false,
      collaborative: false,
      description: "Created in Breadboard",
    },
  });
  const parsed = spotifyLibraryPlaylist(createdPayload);
  if (!parsed) {
    throw new ApiError(502, "spotify_playlist_invalid_response", "Spotify returned an invalid playlist.");
  }
  if (trackUri) {
    await spotifyApiRequest({
      userId: input.userId,
      method: "POST",
      endpoint: `/v1/playlists/${parsed.id}/items`,
      body: { uris: [trackUri] },
    });
  }
  return {
    ...spotifyPlaylistCapabilities(parsed, parsed.ownerId),
    trackCount: trackUri ? 1 : 0,
  };
}

export async function spotifyRenamePlaylist(input: {
  userId: number;
  playlistId: string;
  name: string;
}): Promise<void> {
  const name = input.name.trim().replace(/\s+/gu, " ").slice(0, 100);
  if (!name) {
    throw new ApiError(400, "spotify_playlist_name_required", "A playlist name is required.");
  }
  const playlist = await spotifyManagedPlaylist(input.userId, input.playlistId);
  if (!playlist.canEditDetails) {
    throw new ApiError(403, "spotify_playlist_not_editable", "Only the playlist owner can rename it.");
  }
  await requireSpotifyPlaylistWriteScope(input.userId, playlist);
  await spotifyApiRequest({
    userId: input.userId,
    method: "PUT",
    endpoint: `/v1/playlists/${playlist.id}`,
    body: { name },
  });
}

export async function spotifyDeletePlaylist(
  userId: number,
  playlistId: string,
): Promise<void> {
  const playlist = await spotifyManagedPlaylist(userId, playlistId);
  if (!playlist.canDelete) {
    throw new ApiError(403, "spotify_playlist_not_owned", "Only the playlist owner can delete it.");
  }
  await spotifyApiRequest({
    userId,
    method: "DELETE",
    endpoint: "/v1/me/library",
    query: { uris: playlist.uri },
  });
}

export async function createSpotifyPlaylist(input: {
  userId: number;
  name: string;
  description?: string;
  tracks: SpotifyTrack[];
}): Promise<SpotifyPlaylist> {
  const name = input.name.trim().slice(0, 100);
  const description = (input.description ?? "").trim().slice(0, 300);
  const tracks = [...new Map(input.tracks.map((track) => [track.uri, track])).values()]
    .slice(0, 100);
  if (!name) {
    throw new ApiError(400, "spotify_playlist_name_required", "A playlist name is required.");
  }
  if (!tracks.length) {
    throw new ApiError(
      404,
      "spotify_playlist_tracks_required",
      "Spotify did not find tracks for this playlist.",
    );
  }

  const tokens = await connectedAppTokensFor(input.userId, SPOTIFY_CONNECTION_SLUG);
  if (!scopes(tokens.scope).has(SPOTIFY_PLAYLIST_WRITE_SCOPE)) {
    throw new ApiError(
      409,
      "spotify_playlist_permission_required",
      "Reconnect Spotify from Settings → Connections once to allow Breadboard to create private playlists.",
    );
  }

  const created = objectRecord(
    await spotifyApiRequest({
      userId: input.userId,
      method: "POST",
      endpoint: "/v1/me/playlists",
      body: {
        name,
        public: false,
        collaborative: false,
        description,
      },
    }),
  );
  const id = typeof created?.id === "string" ? created.id : "";
  const uri = typeof created?.uri === "string" ? created.uri : "";
  if (!/^[A-Za-z0-9]{10,64}$/.test(id) || uri !== `spotify:playlist:${id}`) {
    throw new ApiError(
      502,
      "spotify_playlist_invalid_response",
      "Spotify returned an invalid playlist.",
    );
  }

  await spotifyApiRequest({
    userId: input.userId,
    method: "POST",
    endpoint: `/v1/playlists/${id}/items`,
    body: { uris: tracks.map((track) => track.uri) },
  });

  return {
    id,
    uri,
    name:
      typeof created?.name === "string" && created.name.trim()
        ? created.name.trim().slice(0, 100)
        : name,
    description,
    trackCount: tracks.length,
    isPublic: false,
  };
}

export function recordSpotifyPlaybackIntent(input: {
  userId: number;
  conversationId: number;
  tracks: SpotifyTrack[];
  target?: "inline" | "phone";
}): SpotifyPlaybackIntent {
  const [track, ...rest] = input.tracks;
  if (!track) {
    throw new ApiError(404, "spotify_track_not_found", "Spotify did not find a matching track.");
  }
  const intent: SpotifyPlaybackIntent = {
    target: input.target ?? "inline",
    revision: crypto.randomUUID(),
    track,
    queueUris: [track, ...rest].map((item) => item.uri).slice(0, 50),
    requestedAt: new Date().toISOString(),
  };
  db.prepare(
    `INSERT INTO spotify_playback_intents
       (conversation_id, user_id, revision, track_json, queue_json, requested_at, target)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       user_id = excluded.user_id,
       revision = excluded.revision,
       track_json = excluded.track_json,
       queue_json = excluded.queue_json,
       requested_at = excluded.requested_at,
       target = excluded.target,
       updated_at = datetime('now')`,
  ).run(
    input.conversationId,
    input.userId,
    intent.revision,
    JSON.stringify(intent.track),
    JSON.stringify(intent.queueUris),
    intent.requestedAt,
    intent.target,
  );
  return intent;
}

export function getSpotifyPlaybackIntent(
  userId: number,
  conversationId: number,
): SpotifyPlaybackIntent | null {
  const row = db
    .prepare(
      `SELECT revision, track_json, queue_json, requested_at, target
       FROM spotify_playback_intents
       WHERE user_id = ? AND conversation_id = ?`,
    )
    .get(userId, conversationId) as PlaybackIntentRow | undefined;
  if (!row) return null;
  try {
    const track = JSON.parse(row.track_json) as SpotifyTrack;
    const queueUris = JSON.parse(row.queue_json) as string[];
    return {
      revision: row.revision,
      track,
      queueUris: Array.isArray(queueUris) ? queueUris : [track.uri],
      requestedAt: row.requested_at,
      target: row.target,
    };
  } catch {
    return null;
  }
}
