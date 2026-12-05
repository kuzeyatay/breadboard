"use client";

import { useEffect, useRef, useState } from "react";
import { Heart } from "lucide-react";
import type { SpotifyTrack } from "@/lib/spotify/service";

export type TrackLikeControls = {
  current: { uri: string; saved: boolean } | null;
  saving: boolean;
  change: (track: SpotifyTrack, saved: boolean) => Promise<boolean>;
};

/** One membership read per visible song list. Saved tracks already carry that information. */
export function useSpotifyTrackHearts(tracks: SpotifyTrack[], active: boolean, controls: TrackLikeControls, allSaved = false) {
  const ids = active && !allSaved
    ? [...new Set(tracks.filter(track => track.uri !== controls.current?.uri).map(track => track.id))].join(",")
    : "";
  const [checked, setChecked] = useState<{ ids: string; saved: Record<string, boolean> }>({ ids: "", saved: {} });
  const changes = useRef<Record<string, boolean>>({});

  useEffect(() => {
    if (!ids) return;
    const controller = new AbortController();
    changes.current = {};
    async function read() {
      let saved: Record<string, boolean> = {};
      try {
        const response = await fetch(`/api/browser/spotify?view=saved-tracks&ids=${encodeURIComponent(ids)}`, { cache: "no-store", signal: controller.signal });
        if (response.ok) saved = (await response.json()).saved ?? {};
      } catch { /* An unknown heart still supports an idempotent save. */ }
      if (!controller.signal.aborted) setChecked({ ids, saved: { ...saved, ...changes.current } });
    }
    void read();
    return () => controller.abort();
  }, [ids]);

  return function trackHeart(track: SpotifyTrack) {
    const current = controls.current?.uri === track.uri;
    const saved = allSaved ? true : current ? controls.current?.saved : checked.ids === ids ? checked.saved[track.id] : undefined;
    const label = saved ? `Remove ${track.name} from Liked Songs` : `Add ${track.name} to Liked Songs`;
    return <button type="button" className="browser-spotify-track-action browser-spotify-heart"
      aria-pressed={saved ?? "mixed"} aria-label={label} title={label}
      disabled={controls.saving || (!allSaved && !current && checked.ids !== ids)}
      onClick={async () => {
        const accepted = await controls.change(track, !saved);
        if (accepted && !allSaved && !current) {
          changes.current[track.id] = !saved;
          setChecked(previous => previous.ids === ids ? { ...previous, saved: { ...previous.saved, [track.id]: !saved } } : previous);
        }
      }}><Heart aria-hidden="true" /></button>;
  };
}
