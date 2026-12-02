"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { asciiWallpaperSlug } from "@/lib/ascii-wallpapers";
import { beginStartupLoading } from "./startup-readiness";
import { useWallpaperTone } from "./use-wallpaper-tone";
import { hydratePageAppearance, savePageAppearance } from "@/lib/page-appearance-client";
import {
  APP_THEME_CHANGE_EVENT, APP_THEME_STORAGE_KEY, APP_THEME_MODE_STORAGE_KEY, APP_THEME_LOCATION_STORAGE_KEY, APP_THEME_OVERRIDE_STORAGE_KEY,
  APP_THEME_MODE_CHANGE_EVENT,
  resolveAppTheme,
} from "@/lib/app-theme";
import {
  PAGE_APPEARANCE_CHANGE_EVENT, pageAppearanceKey, ambientBackgroundOptions, readPageAppearance, resolveWallpaper,
  advanceRandomBackgrounds, RANDOM_BACKGROUND_MAX_DELAY_MS,
  writePageAppearance, type AppearancePage, type RainMode,
} from "@/lib/page-appearance";

const serverSnapshot = {
  preference: { backgrounds: { light: "none", dark: "none" } } as ReturnType<typeof readPageAppearance>,
  appTheme: "light" as "light" | "dark", ready: false,
};
const readServerSnapshot = () => serverSnapshot;

function appearanceStore(ownerKey: string, page: AppearancePage) {
  // React can ask for this snapshot many times during a tab-state broadcast.
  // An uploaded wallpaper may be hundreds of kilobytes. Read it once per change.
  let snapshot: typeof serverSnapshot | undefined;
  const keys = new Set([pageAppearanceKey(ownerKey, page), "dashboard:bg-image",
    `breadboard:browser-wallpaper:${ownerKey}:light`, `breadboard:browser-wallpaper:${ownerKey}:dark`]);
  const themeKeys = new Set([APP_THEME_STORAGE_KEY, APP_THEME_MODE_STORAGE_KEY, APP_THEME_LOCATION_STORAGE_KEY, APP_THEME_OVERRIDE_STORAGE_KEY]);
  const affectsBackground = (event: Event) => event.type !== "storage" || (event as StorageEvent).key == null || keys.has((event as StorageEvent).key!);
  return {
    affectsBackground,
    read() {
      if (!snapshot) {
        try {
          snapshot = { preference: readPageAppearance(window.localStorage, ownerKey, page), appTheme: resolveAppTheme(window.localStorage).theme, ready: true };
        } catch { return serverSnapshot; }
      }
      return snapshot;
    },
    subscribe(changed: () => void) {
      const refresh = (event?: Event) => {
        if (document.visibilityState === "hidden") return;
        if (event && !affectsBackground(event) && !themeKeys.has((event as StorageEvent).key!)) return;
        snapshot = undefined;
        changed();
      };
      const events = ["storage", PAGE_APPEARANCE_CHANGE_EVENT, APP_THEME_CHANGE_EVENT, APP_THEME_MODE_CHANGE_EVENT];
      for (const event of events) window.addEventListener(event, refresh);
      document.addEventListener("visibilitychange", refresh);
      refresh(); // Cover writes between render and subscription.
      return () => {
        for (const event of events) window.removeEventListener(event, refresh);
        document.removeEventListener("visibilitychange", refresh);
      };
    },
  };
}

export function usePageAppearance(ownerKey: string, page: AppearancePage) {
  const store = useMemo(() => appearanceStore(ownerKey, page), [ownerKey, page]);
  useEffect(() => {
    const finish = page === "new-tab" ? beginStartupLoading() : undefined;
    void hydratePageAppearance(ownerKey, page).finally(finish);
    return finish;
  }, [ownerKey, page]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    const refresh = (event?: Event) => {
      if (checking || (event && !store.affectsBackground(event))) return;
      checking = true;
      clearTimeout(timer);
      try {
        if (advanceRandomBackgrounds(window.localStorage, ownerKey, page)) {
          window.dispatchEvent(new Event(PAGE_APPEARANCE_CHANGE_EVENT));
        }
        const { random } = readPageAppearance(window.localStorage, ownerKey, page);
        const deadlines = Object.values(random ?? {}).map((rotation) => rotation.nextChangeAt);
        if (deadlines.length > 0) {
          timer = setTimeout(refresh, Math.max(1, Math.min(
            RANDOM_BACKGROUND_MAX_DELAY_MS, Math.min(...deadlines) - Date.now(),
          )));
        }
      } catch {
        // Keep the current image if storage is temporarily unavailable.
        timer = setTimeout(refresh, 60_000);
      } finally {
        checking = false;
      }
    };
    const events = ["storage", PAGE_APPEARANCE_CHANGE_EVENT, "focus", "pageshow"];
    for (const event of events) window.addEventListener(event, refresh);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [ownerKey, page, store]);

  const { preference, appTheme, ready } = useSyncExternalStore(store.subscribe, store.read, readServerSnapshot);
  const theme = appTheme;
  const rainMode: RainMode = preference.rain?.[theme] ?? "off";
  const asciiBackground = asciiWallpaperSlug(preference.backgrounds[theme]);
  const wallpaper = resolveWallpaper(preference.backgrounds[theme], theme);
  const { spotify: spotifyBackground, random: randomColorsBackground } = ambientBackgroundOptions(preference.backgrounds[theme]);
  const wallpaperTone = useWallpaperTone(wallpaper?.src, wallpaper?.tone ?? theme, page === "new-tab");
  const save = (patch: Parameters<typeof writePageAppearance>[3]) => {
    return savePageAppearance(ownerKey, page, patch);
  };
  return { preference, appTheme, theme, wallpaper, wallpaperTone, asciiBackground, spotifyBackground, randomColorsBackground, rainMode, ambientBackground: spotifyBackground || randomColorsBackground, ready, hasWallpaper: Boolean(wallpaper), save };
}
