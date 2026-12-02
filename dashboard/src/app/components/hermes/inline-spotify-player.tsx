"use client";
import { holdForegroundAudio } from '@/lib/speech/clap/audio-focus';

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Heart,
  Music2,
  Pause,
  Play,
  Shuffle,
  SkipBack,
  SkipForward,
} from "lucide-react";
import { BrowserSpotifyProgress } from "@/app/browser/browser-spotify-progress";
import { spotifyInlineRequest, spotifyPlayerRequest } from "@/lib/spotify/control-request";
import { parseChatTimestamp } from "@/lib/chat-time-separators";
import {
  DEFAULT_PLAYER_PALETTE,
  paletteFromCover,
} from "@/lib/spotify/player-palette";

interface SpotifyTrack {
  id: string;
  uri: string;
  name: string;
  artist: string;
  album: string;
  imageUrl: string | null;
  durationMs: number;
}

interface PlaybackIntent {
  target: "inline" | "phone";
  revision: string;
  track: SpotifyTrack;
  queueUris: string[];
  requestedAt: string;
}

interface PlaybackResponse {
  configured: boolean;
  connected: boolean;
  status: "connected" | "needs_reauth" | "not_connected";
  intent: PlaybackIntent | null;
  playback: ManagedPlaybackState | null;
  device: {
    name: string;
    type: string;
  } | null;
  library: SpotifyLibraryState | null;
}

interface ManagedPlaybackState {
  track: SpotifyTrack;
  isPlaying: boolean;
  positionMs: number;
  shuffle: boolean;
  deviceId: string | null;
}

interface PlaybackActionResponse {
  ok?: boolean;
  positionMs?: number;
  revision?: string;
  playback?: ManagedPlaybackState | null;
  library?: SpotifyLibraryState | null;
}

interface SpotifyLibraryState {
  trackId: string;
  saved: boolean;
}

const POLL_INTERVAL_MS = 1_800;
const MAX_INTENT_POLLS = 6;
const ENGINE_VIEW_HEARTBEAT_MS = 20_000;

function belongsToRequest(intent: PlaybackIntent | null, requestedAt?: string): boolean {
  if (!intent || !requestedAt) return Boolean(intent);
  const intentTime = parseChatTimestamp(intent.requestedAt);
  const requestTime = parseChatTimestamp(requestedAt);
  return intentTime === null || requestTime === null || intentTime >= requestTime;
}

function responseMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") return fallback;
  const record = payload as Record<string, unknown>;
  if (typeof record.message === "string") return record.message;
  return typeof record.error === "string" ? record.error : fallback;
}

export default function InlineSpotifyPlayer({
  conversationPublicId,
  requestedAt,
  turnPending = false,
}: {
  conversationPublicId: string;
  requestedAt?: string;
  turnPending?: boolean;
}) {
  const playingRevisionRef = useRef<string | null>(null);
  const controlRevision = useRef(0);
  const pendingControl = useRef(false);
  const expectedSeek = useRef<{ uri: string; positionMs: number; at: number } | null>(null);
  const [connection, setConnection] = useState<PlaybackResponse | null>(null);
  const [managedPlaying, setManagedPlaying] = useState(false);
  const [managedShuffle, setManagedShuffle] = useState(false);
  const [managedQueueLoaded, setManagedQueueLoaded] = useState(false);
  const [managedTrack, setManagedTrack] = useState<SpotifyTrack | null>(null);
  const [deviceReady, setDeviceReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [seeking, setSeeking] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [displayPosition, setDisplayPosition] = useState(0);
  const [cover, setCover] = useState<{ url: string; palette: typeof DEFAULT_PLAYER_PALETTE } | null>(null);

  const intent = belongsToRequest(connection?.intent ?? null, requestedAt)
    ? connection?.intent ?? null
    : null;
  const intentRevision = intent?.revision;
  const playbackTarget = intent?.target ?? "inline";

  useEffect(() => {
    playingRevisionRef.current = null;
    setManagedPlaying(false);
    setManagedQueueLoaded(false);
    setManagedTrack(null);
    setDisplayPosition(0);
    setSaved(false);
  }, [intentRevision]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    let attempts = 0;
    let foundIntent = false;
    const load = async () => {
      try {
        if (pendingControl.current) return;
        const revision = controlRevision.current;
        const response = await spotifyInlineRequest(conversationPublicId);
        if (!response.ok || cancelled) return;
        const payload = (await response.json()) as PlaybackResponse;
        if (!cancelled && revision === controlRevision.current && !pendingControl.current) {
          setConnection(payload);
          foundIntent = belongsToRequest(payload.intent, requestedAt);
        }
      } catch {
        // The assistant response remains available if this optional player fails.
      } finally {
        attempts += 1;
        // Wait for each request to settle before scheduling another one. A cold
        // Next.js compile used to let setInterval accumulate dozens of pending
        // playback reads. Continue observing the selected device after finding
        // the intent so the controls follow actual playback and track changes.
        if (
          !cancelled &&
          (foundIntent || turnPending || attempts < MAX_INTENT_POLLS)
        ) {
          timer = window.setTimeout(() => void load(), POLL_INTERVAL_MS);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [conversationPublicId, requestedAt, turnPending]);

  useEffect(() => {
    if (!connection?.connected || !intentRevision) return;
    if (playbackTarget !== "phone") return;
    setDeviceReady(Boolean(connection.device));
    setError(connection.device ? null : "Spotify is not currently available on your phone. Open Spotify on the phone and try again.");
  }, [connection?.connected, connection?.device, intentRevision, playbackTarget]);

  useEffect(() => {
    if (!connection?.connected || !intentRevision || playbackTarget === "phone") return;
    const viewId = crypto.randomUUID();
    const controller = new AbortController();
    let cancelled = false;
    let timer: number | null = null;
    setDeviceReady(false);
    const renew = async () => {
      try {
        const response = await spotifyPlayerRequest("engine", "POST", { viewId }, controller.signal);
        const payload = await response.json();
        if (cancelled) { release(); return; }
        if (!response.ok) throw new Error(responseMessage(payload, "Breadboard's Spotify player could not start."));
        setDeviceReady(payload.ready === true);
        setError(payload.error ?? null);
        timer = window.setTimeout(() => void renew(), payload.ready ? ENGINE_VIEW_HEARTBEAT_MS : POLL_INTERVAL_MS);
      } catch (reason) {
        if (cancelled) return;
        setDeviceReady(false);
        setError(reason instanceof Error ? reason.message : "Spotify playback failed.");
        timer = window.setTimeout(() => void renew(), ENGINE_VIEW_HEARTBEAT_MS);
      }
    };
    const release = () => {
      void spotifyPlayerRequest("engine", "DELETE", { viewId }).catch(() => undefined);
    };
    window.addEventListener("pagehide", release);
    void renew();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [connection?.connected, intentRevision, playbackTarget]);

  useEffect(() => {
    if (!managedPlaying) return;
    const timer = window.setInterval(() => {
      setDisplayPosition((position) =>
        Math.min(
          managedTrack?.durationMs ?? intent?.track.durationMs ?? position,
          position + 500,
        ),
      );
    }, 500);
    return () => window.clearInterval(timer);
  }, [intent?.track.durationMs, managedPlaying, managedTrack?.durationMs]);

  const postAction = useCallback(
    async (action: string, extra?: Record<string, unknown>) => {
      const response = await spotifyInlineRequest(conversationPublicId, { action, ...extra });
      const payload = (await response.json()) as PlaybackActionResponse &
        Record<string, unknown>;
      if (!response.ok) throw new Error(responseMessage(payload, "Spotify could not play that."));
      return payload;
    },
    [conversationPublicId],
  );

  const runControl = useCallback(async (control: () => Promise<void>, seek = false) => {
    if (pendingControl.current) return false;
    pendingControl.current = true;
    controlRevision.current++;
    expectedSeek.current = null;
    setSeeking(seek);
    setBusy(true);
    setError(null);
    try {
      await control();
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Spotify playback failed.");
      return false;
    } finally {
      pendingControl.current = false;
      setSeeking(false);
      setBusy(false);
    }
  }, []);

  const applyManagedPlayback = useCallback((playback: ManagedPlaybackState | null | undefined) => {
    if (!playback) return;
    setManagedTrack(playback.track);
    setManagedPlaying(playback.isPlaying);
    setManagedShuffle(playback.shuffle);
    setDisplayPosition(playback.positionMs);
  }, []);

  useEffect(() => {
    const playback = connection?.playback;
    if (
      !intentRevision ||
      !playback ||
      !intent?.queueUris.includes(playback.track.uri)
    ) {
      setManagedPlaying(false);
      return;
    }
    playingRevisionRef.current = intentRevision;
    setManagedQueueLoaded(true);
    const expected = expectedSeek.current;
    if (expected && expected.uri === playback.track.uri) {
      const age = performance.now() - expected.at;
      const position = expected.positionMs + (playback.isPlaying ? age : 0);
      if (age < 4_000 && Math.abs(playback.positionMs - position) > 2_500) return;
    }
    expectedSeek.current = null;
    applyManagedPlayback(playback);
  }, [
    applyManagedPlayback,
    connection?.playback,
    intent?.queueUris,
    intentRevision,
  ]);

  const togglePlayback = () => void runControl(async () => {
    const action = playingRevisionRef.current !== intentRevision ? "play" : managedPlaying ? "pause" : "resume";
    setManagedPlaying(action !== "pause");
    try {
      await postAction(action);
      if (action === "play") {
        playingRevisionRef.current = intentRevision ?? null;
        setManagedQueueLoaded(true);
        setManagedTrack(intent?.track ?? null);
        setDisplayPosition(0);
      }
    } catch (reason) {
      setManagedPlaying(managedPlaying);
      throw reason;
    }
  });

  const visibleTrack = useMemo<SpotifyTrack | null>(
    () => managedTrack ?? intent?.track ?? null,
    [intent?.track, managedTrack],
  );

  useEffect(() => {
    const library = connection?.library;
    if (!visibleTrack || !library || library.trackId !== visibleTrack.id) {
      setSaved(false);
      return;
    }
    setSaved(library.saved);
  }, [connection?.library, visibleTrack]);

  useEffect(() => {
    let cancelled = false;
    const imageUrl = visibleTrack?.imageUrl;
    if (!imageUrl) return;
    void paletteFromCover(imageUrl)
      .then((nextPalette) => {
        if (!cancelled) setCover({ url: imageUrl, palette: nextPalette });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [visibleTrack?.imageUrl]);

  const duration = visibleTrack?.durationMs ?? 0;
  const isPlaying = managedPlaying;
  useEffect(() => { if (isPlaying) return holdForegroundAudio(); }, [isPlaying]);
  const connectionRequired = connection !== null && !connection.connected;
  if (!intent || !visibleTrack) return null;
  const palette = cover && cover.url === visibleTrack.imageUrl ? cover.palette : DEFAULT_PLAYER_PALETTE;

  return (
    <section
      aria-label="Spotify player"
      className="relative isolate mb-4 w-full overflow-hidden rounded-[20px] border shadow-[0_16px_40px_rgba(20,20,20,0.18)]"
      style={
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
          color: palette.foreground,
          "--spotify-control-fg": palette.foreground,
          "--spotify-control-muted": palette.muted,
          "--spotify-control-hover": palette.hover,
          "--spotify-control-active": palette.active,
          "--spotify-button-bg": palette.buttonBackground,
          "--spotify-button-ink": palette.buttonForeground,
        } as React.CSSProperties
      }
    >
      {visibleTrack.imageUrl ? (
        <div
          aria-hidden
          className="absolute -inset-8 -z-20 scale-110 bg-cover bg-center opacity-90 blur-[32px] saturate-[1.15]"
          style={{ backgroundImage: `url(${visibleTrack.imageUrl})` }}
        />
      ) : null}
      <div
        aria-hidden
        className="absolute inset-0 -z-10"
        style={{ background: palette.overlay }}
      />
      <div className="relative flex min-h-[116px] items-center gap-4 p-4 sm:p-5">
        <div
          aria-hidden
          className="grid size-[84px] shrink-0 place-items-center overflow-hidden rounded-[10px] border shadow-[0_8px_24px_rgba(0,0,0,0.28)]"
          style={
            visibleTrack.imageUrl
              ? {
                  backgroundImage: `url(${visibleTrack.imageUrl})`,
                  backgroundPosition: "center",
                  backgroundSize: "cover",
                  borderColor: palette.border,
                }
              : {
                  backgroundColor: palette.hover,
                  borderColor: palette.border,
                }
          }
        >
          {!visibleTrack.imageUrl ? <Music2 className="size-7 opacity-70" /> : null}
        </div>
        <div className="min-w-0 flex-1">
          {connectionRequired ? (
            <>
              <p className="text-base font-semibold tracking-[-0.01em]">
                Reconnect Spotify
              </p>
              <p className="mt-1 text-sm" style={{ color: palette.muted }}>
                Settings → Connections → Spotify
              </p>
            </>
          ) : (
            <>
              <p className="truncate text-xl font-semibold leading-tight tracking-[-0.025em] drop-shadow-sm">
                {visibleTrack.name}
              </p>
              <p
                className="mt-1.5 truncate text-sm drop-shadow-sm"
                style={{ color: palette.muted }}
              >
                {visibleTrack.artist}
              </p>
            </>
          )}
          {duration > 0 ? (
            <div
              className="mt-3 flex items-center gap-2.5 text-[10px] tabular-nums"
              style={{ color: palette.muted }}
            >
              <BrowserSpotifyProgress
                key={`${conversationPublicId}:${intentRevision}:${visibleTrack.uri}`}
                playback={{ track: visibleTrack, positionMs: displayPosition, isPlaying }}
                inlineColor={palette.foreground}
                active={false}
                busy={!deviceReady || !managedQueueLoaded || (busy && !seeking)}
                seek={value => runControl(async () => {
                  const positionMs = Math.min(value, duration - 1);
                  const result = await postAction("seek", { positionMs });
                  const accepted = result.positionMs ?? result.playback?.positionMs ?? positionMs;
                  expectedSeek.current = { uri: visibleTrack.uri, positionMs: accepted, at: performance.now() };
                  setDisplayPosition(accepted);
                }, true)}
              />
            </div>
          ) : null}
        </div>
      </div>
      <div
        className="relative grid grid-cols-5 items-center border-t px-4 py-2.5 backdrop-blur-xl last:rounded-b-[19px]"
        style={{
          backgroundColor: palette.surface,
          borderColor: palette.border,
        }}
      >
        <PlayerButton
          label={managedShuffle ? "Disable shuffle" : "Enable shuffle"}
          disabled={!deviceReady || busy || !intent}
          active={managedShuffle}
          onClick={() =>
            void runControl(async () => {
              const enabled = !managedShuffle;
              await postAction("shuffle", { enabled });
              setManagedShuffle(enabled);
            })
          }
        >
          <Shuffle className="size-[17px]" />
        </PlayerButton>
        <PlayerButton
          label="Previous track"
          disabled={
            !deviceReady ||
            busy ||
            !managedQueueLoaded
          }
          onClick={() =>
            void runControl(async () => {
              if (!visibleTrack) return;
              const result = await postAction("previous", {
                currentTrackId: visibleTrack.id,
              });
              playingRevisionRef.current = intentRevision ?? null;
              applyManagedPlayback(result.playback);
              setSaved(result.library?.saved ?? false);
            })
          }
        >
          <SkipBack className="size-[18px] fill-current" />
        </PlayerButton>
        <PlayerButton
          label={isPlaying ? "Pause" : "Play"}
          disabled={!deviceReady || busy || !intent}
          prominent
          onClick={togglePlayback}
        >
          {isPlaying ? (
            <Pause className="size-5 fill-current" />
          ) : (
            <Play className="size-5 fill-current" />
          )}
        </PlayerButton>
        <PlayerButton
          label="Next track"
          disabled={
            !deviceReady ||
            busy ||
            !managedQueueLoaded
          }
          onClick={() =>
            void runControl(async () => {
              if (!visibleTrack) return;
              const result = await postAction("next", {
                currentTrackId: visibleTrack.id,
              });
              playingRevisionRef.current = intentRevision ?? null;
              applyManagedPlayback(result.playback);
              setSaved(result.library?.saved ?? false);
            })
          }
        >
          <SkipForward className="size-[18px] fill-current" />
        </PlayerButton>
        <PlayerButton
          label={saved ? "Remove from liked songs" : "Save to liked songs"}
          disabled={busy || !visibleTrack}
          active={saved}
          onClick={() =>
            void runControl(async () => {
              if (!visibleTrack) return;
              const result = await postAction(saved ? "unsave" : "save", {
                trackId: visibleTrack.id,
              });
              setSaved(result.library?.saved ?? !saved);
            })
          }
        >
          <Heart className={`size-[18px] ${saved ? "fill-current" : ""}`} />
        </PlayerButton>
      </div>
      {error ? (
        <p
          className="relative rounded-b-[19px] border-t px-4 py-2.5 text-xs backdrop-blur-xl"
          style={{
            backgroundColor: palette.errorSurface,
            borderColor: palette.border,
            color: palette.foreground,
          }}
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}

function PlayerButton({
  label,
  disabled,
  active = false,
  prominent = false,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  active?: boolean;
  prominent?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      style={{
        backgroundColor: prominent
          ? "var(--spotify-button-bg)"
          : active
            ? "var(--spotify-control-active)"
            : undefined,
        color: prominent
          ? "var(--spotify-button-ink)"
          : "var(--spotify-control-fg)",
      }}
      className={`mx-auto grid place-items-center rounded-full transition-[transform,color,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50 disabled:active:scale-100 ${
        prominent
          ? "size-10 shadow-[0_4px_14px_rgba(0,0,0,0.2)] hover:opacity-90"
          : "size-9 hover:bg-[var(--spotify-control-hover)]"
      }`}
    >
      {children}
    </button>
  );
}
