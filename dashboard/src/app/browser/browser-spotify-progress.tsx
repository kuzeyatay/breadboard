"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";

function formatTime(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const SEEK_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

export function BrowserSpotifyProgress({ playback, active, busy, seek, inlineColor }: {
  playback: {
    positionMs: number;
    sampledAtMs?: number;
    isPlaying: boolean;
    track: { durationMs: number };
  } | null;
  active: boolean;
  busy: boolean;
  inlineColor?: string;
  seek: (positionMs: number) => Promise<boolean>;
}) {
  const [now, setNow] = useState<number | null>(null);
  const [draft, setDraft] = useState<number | null>(null);
  const draftRef = useRef<number | null>(null);
  const interactingRef = useRef(false);
  const committingRef = useRef(false);
  const queuedRef = useRef<number | null>(null);
  useEffect(() => () => { queuedRef.current = null; }, []);
  const duration = Math.max(0, playback?.track.durationMs ?? 0);
  const sampledAt = playback?.sampledAtMs;
  const isPlaying = playback?.isPlaying === true;
  const sampledPosition = playback?.positionMs ?? 0;
  const editing = draft !== null;

  useEffect(() => {
    if (!active || !isPlaying || editing || sampledAt === undefined || !duration) return;
    let frame = 0;
    let timer: number | undefined;
    const tick = () => {
      const current = performance.now();
      setNow(current);
      if (sampledPosition + current - sampledAt >= duration) window.clearInterval(timer);
    };
    const stop = () => {
      window.cancelAnimationFrame(frame);
      window.clearInterval(timer);
    };
    const sync = () => {
      stop();
      if (document.hidden) return;
      frame = window.requestAnimationFrame(tick);
      timer = window.setInterval(tick, 250);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [active, isPlaying, editing, duration, sampledAt, sampledPosition]);

  // Measure elapsed time from the received sample rather than counting timer
  // callbacks: background tabs and a busy renderer can delay those callbacks.
  const elapsed = isPlaying && sampledAt !== undefined && now !== null
    ? Math.max(0, now - sampledAt)
    : 0;
  const position = Math.min(duration, Math.max(0, draft ?? (sampledPosition + elapsed)));
  const progress = duration ? position / duration * 100 : 0;
  const disabled = busy || !playback || duration <= 0;

  const commit = async () => {
    interactingRef.current = false;
    const target = draftRef.current;
    if (target === null) return;
    draftRef.current = null;
    queuedRef.current = target;
    if (committingRef.current) return;
    committingRef.current = true;
    try {
      while (queuedRef.current !== null) {
        const next = queuedRef.current;
        queuedRef.current = null;
        await seek(next);
      }
    } finally {
      committingRef.current = false;
      if (draftRef.current === null) setDraft(null);
    }
  };

  const slider = (
      <input
        type="range"
        min={0}
        max={duration || 1}
        step={1}
        value={Math.round(position)}
        disabled={disabled}
        className={inlineColor ? "h-1 min-w-0 flex-1" : undefined}
        style={inlineColor ? { accentColor: inlineColor } : undefined}
        aria-label={inlineColor ? "Track position" : "Seek playback"}
        aria-valuetext={`${formatTime(position)} of ${formatTime(duration)}`}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          interactingRef.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onChange={(event) => {
          const target = Number(event.currentTarget.value);
          draftRef.current = target;
          setDraft(target);
          if (!interactingRef.current) void commit();
        }}
        onPointerUp={() => void commit()}
        onPointerCancel={() => {
          interactingRef.current = false;
          draftRef.current = null;
          setDraft(null);
        }}
        onKeyDown={(event) => {
          if (!SEEK_KEYS.has(event.key)) return;
          event.preventDefault();
          interactingRef.current = true;
          const current = Number(event.currentTarget.value);
          const target = event.key === "Home" ? 0 : event.key === "End" ? duration
            : current + (["ArrowLeft", "ArrowDown", "PageDown"].includes(event.key) ? -1 : 1)
              * (event.key.startsWith("Page") ? 10_000 : 5_000);
          draftRef.current = Math.min(duration, Math.max(0, target));
          setDraft(draftRef.current);
        }}
        onKeyUp={(event) => { if (SEEK_KEYS.has(event.key)) void commit(); }}
        onBlur={() => void commit()}
      />
  );
  if (inlineColor) return <><span>{formatTime(position)}</span>{slider}<span>{formatTime(duration)}</span></>;
  return <>
    <span className="browser-spotify-progress" style={{ "--spotify-progress": `${progress}%` } as CSSProperties}>
      {slider}
    </span>
    <span className="browser-spotify-times" aria-hidden="true">
      <span>{formatTime(position)}</span><span>{formatTime(duration)}</span>
    </span>
  </>;
}
