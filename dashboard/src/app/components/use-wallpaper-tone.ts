"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { beginStartupLoading } from "./startup-readiness";
import type { AppearanceTheme } from "@/lib/page-appearance";
import { sampleWallpaperTone } from "@/lib/wallpaper-tone";

export function useWallpaperTone(src: string | undefined, fallback: AppearanceTheme, waitForStartup = false): AppearanceTheme {
  const [sample, setSample] = useState<{ src: string; tone: AppearanceTheme | null } | null>(null);
  const sampledSrc = sample?.src;
  // Release readiness in the same commit that applies the sampled foreground.
  useLayoutEffect(() => {
    if (waitForStartup && src && sampledSrc !== src) return beginStartupLoading();
  }, [src, sampledSrc, waitForStartup]);
  useEffect(() => {
    if (!src) return;
    let active = true;
    void sampleWallpaperTone(src).then((tone) => {
      if (active) setSample({ src, tone });
    });
    return () => { active = false; };
  }, [src]);
  // A slow previous image must never supply the current background's color.
  return sample && sample.src === src ? sample.tone ?? fallback : fallback;
}
