"use client";

import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  persistComposerSwitch,
  registerComposerSwitch,
} from "./composer-switch-preferences.ts";

const STORAGE_KEY = "breadboard:yolo-mode";
const CHANGE_EVENT = "breadboard:yolo-mode-change";
let memoryValue = false;

export function isYoloModeEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === null ? memoryValue : stored === "true";
  } catch {
    return memoryValue;
  }
}

function applyYoloMode(next: boolean): void {
  memoryValue = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, String(next));
  } catch {
    // The in-memory UI can still update through the local event when storage
    // is unavailable (for example, in a restricted browser context).
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function setYoloModeEnabled(next: boolean): void {
  applyYoloMode(next);
  window.dispatchEvent(new Event("breadboard:yolo-mode-selected"));
  persistComposerSwitch("yoloMode", next);
}

/** Hydrating a preference or opening a different chat must never change a running turn. */
export function useLiveYoloSwitch(session: RefObject<string | number | null>, run: RefObject<string | null>) {
  const pending = useRef(Promise.resolve());
  useEffect(() => {
    function sync() {
      const sessionId = session.current;
      const runId = run.current;
      if (!sessionId || !runId) return;
      const enabled = isYoloModeEnabled();
      pending.current = pending.current.then(async () => {
        await fetch(`/api/hermes/sessions/${sessionId}/yolo`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled, runId }),
        });
      }).catch(() => undefined);
    }
    window.addEventListener("breadboard:yolo-mode-selected", sync);
    return () => window.removeEventListener("breadboard:yolo-mode-selected", sync);
  }, [session, run]);
  return pending;
}

// Hydrated from the account on load: the localStorage copy belongs to one
// origin, and the desktop dashboard's origin changes on every launch.
registerComposerSwitch("yoloMode", applyYoloMode);

function subscribe(onStoreChange: () => void): () => void {
  const handleStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) onStoreChange();
  };
  window.addEventListener("storage", handleStorage);
  window.addEventListener(CHANGE_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(CHANGE_EVENT, onStoreChange);
  };
}

export function useYoloMode(): readonly [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, isYoloModeEnabled, () => false);
  return [enabled, setYoloModeEnabled] as const;
}
