"use client";

import { useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { RANDOM_AMBIENT_PERIOD_MS } from "@/lib/random-ambient-palette";
import { ALBUM_BLEND_MS } from "@/lib/spotify/ambient-store";
import { AMBIENT_LIGHTING_CHANGE, setAmbientLightPhase } from "@/lib/ambient-frame-governor";
import { getDesktopTabsSnapshot, isAmbientTabPresented, isTerminalBrowsing, subscribeDesktopTabs } from "@/lib/desktop-browser-tabs";
import type { AppearanceTheme } from "@/lib/page-appearance";
import { useSpotifyAmbientSource } from "./spotify-ambient-context";
import { useRandomAmbientPalette } from "./use-random-ambient-palette";
import styles from "./spotify-ambient-background.module.css";

function subscribeVisibility(changed: () => void) {
  const unsubscribe = subscribeDesktopTabs(changed);
  document.addEventListener("visibilitychange", changed);
  return () => {
    unsubscribe();
    document.removeEventListener("visibilitychange", changed);
  };
}
function presentation() {
  if (document.visibilityState === "hidden") return "hidden";
  if (isAmbientTabPresented()) return "visible";
  const state = getDesktopTabsSnapshot();
  return state?.selfId != null && state.selfId === state.activeId && !isTerminalBrowsing(state) ? "arriving" : "hidden";
}
const serverPresentation = () => "hidden" as const;
const serverVisible = () => false;

function subscribeMotion(changed: () => void) {
  const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
  preference.addEventListener("change", changed);
  return () => preference.removeEventListener("change", changed);
}
const motionReduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
type AlbumPalette = { colors: string[]; previousColors: string[] | null; paletteAt: number };

export default function SpotifyAmbientBackground({ theme, spotifyColors = true, randomColors = false }: {
  theme: AppearanceTheme; spotifyColors?: boolean; randomColors?: boolean;
}) {
  const source = useSpotifyAmbientSource();
  const backgroundRef = useRef<HTMLDivElement>(null);
  const phase = useSyncExternalStore(subscribeVisibility, presentation, serverPresentation);
  const reducedMotion = useSyncExternalStore(subscribeMotion, motionReduced, serverVisible);
  const imageUrl = spotifyColors ? source?.imageUrl : undefined;
  // Pausing keeps the selected track and its artwork; only an absent source
  // (or unavailable artwork) should hand the background back to random colors.
  const spotifyActive = Boolean(imageUrl && source?.colors?.length);
  // Keep the outgoing album mounted even when playback clears its source, so
  // clearing the track can fade to random colors instead of deleting the lights.
  const [album, setAlbum] = useState<AlbumPalette | null>(null);
  if (source?.colors?.length && (album?.colors !== source.colors || album.paletteAt !== source.paletteAt)) {
    setAlbum({ colors: source.colors, previousColors: source.previousColors, paletteAt: source.paletteAt });
  }
  // The colours follow the clock while the tab is covered too (one render per
  // 20 s): stopped, a tab shown again opened in an old colour and turned to
  // now's a moment later, when this caught up.
  const randomPalette = useRandomAmbientPalette(true, randomColors && !spotifyActive, reducedMotion);
  const randomActive = randomColors && !spotifyActive;

  useLayoutEffect(() => {
    // Seek to the clock whenever the colours change, covered too (a one-off
    // seek, no clock): a covered or prepared tab left at the start of its blend
    // showed the previous palette, and its wallpaper canvas drew that, until it
    // was shown and jumped to now's.
    // The shell's visibility event can arrive before React commits data-playing.
    // A reduced-motion canvas also needs one frame after a palette change.
    document.dispatchEvent(new Event(AMBIENT_LIGHTING_CHANGE));
    if (reducedMotion || (!randomActive && !spotifyActive)) return;
    // One style read for the incoming layer. Keep the outgoing layer at its
    // last painted colors until its opacity reaches zero. The layer's own
    // opacity transition belongs to the governor, never seek it as a light.
    const layer = backgroundRef.current?.querySelector('[data-ambient-layer][data-active="true"]');
    if (!layer) return;
    const lights = layer.getAnimations({ subtree: true }).filter(animation => animation instanceof CSSAnimation);
    let cancelled = false;
    const align = () => {
      if (cancelled) return;
      const now = Date.now();
      const start = performance.now();
      for (const animation of lights) {
        const effect = animation.effect as KeyframeEffect | null;
        const duration = effect?.getTiming().duration;
        if (typeof duration !== "number" || duration <= 0) continue;
        // The palette lives on ::after. CSS module names can be minified.
        const elapsed = effect?.pseudoElement !== "::after" ? now % (duration * 2)
          : randomActive ? now % RANDOM_AMBIENT_PERIOD_MS : Math.max(0, now - (album?.paletteAt ?? now));
        setAmbientLightPhase(animation, now, elapsed);
        if (animation.playState === "paused") animation.currentTime = elapsed;
        else animation.startTime = start - elapsed;
      }
    };
    // A first frame may still be pending. Correct it once the compositor has
    // its timeline without queuing a second seek for every ordinary update.
    const pending = lights.filter(animation => animation.pending);
    align();
    if (pending.length) void Promise.all(pending.map(animation => animation.ready)).then(align).catch(() => {});
    return () => { cancelled = true; };
  }, [randomActive, spotifyActive, phase, reducedMotion, randomPalette, album?.paletteAt, theme]);

  // Retain the previous palette until the next cover is ready, then CSS blends
  // the colors. Playback ticks never restart the animation or sample the cover.
  const active = spotifyActive || Boolean(randomActive && randomPalette?.colors.length);
  // Always moving on the shared clock: a page that is not drawn does no work,
  // and one shown again is in phase from its first frame (pausing until the
  // app said it was shown made it flash its old colours first).
  const moving = active;
  return (
    <div ref={backgroundRef} className={styles.background} data-spotify-background data-color-source={spotifyActive ? "spotify" : randomColors ? "random" : "none"} data-random-cycle={randomActive ? randomPalette?.cycle : undefined} data-theme={theme} data-active={active} data-playing={moving} aria-hidden="true">
      {([
        { name: "random", active: randomActive, colors: randomPalette?.colors, previous: randomPalette?.previousColors, period: `${RANDOM_AMBIENT_PERIOD_MS}ms` },
        { name: "spotify", active: spotifyActive, colors: album?.colors, previous: album?.previousColors, period: `${ALBUM_BLEND_MS}ms` },
      ] as const).map(layer => <div key={layer.name} className={styles.layer} data-ambient-layer={layer.name} data-active={layer.active}>
        {layer.colors?.map((color, index) => <span key={index} className={styles.light} style={{
          backgroundColor: color,
          "--ambient-previous-color": layer.previous?.[index] ?? color,
          "--ambient-current-color": color,
          "--ambient-color-period": layer.period,
        } as CSSProperties} />)}
      </div>)}
      <div className={styles.wash} />
    </div>
  );
}
