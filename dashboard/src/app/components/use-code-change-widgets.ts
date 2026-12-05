"use client";

import { useSyncExternalStore } from "react";
import { patchAssistantPreferences } from "../../lib/assistant-bootstrap-client.ts";
import {
  hydrateComposerSwitches,
  markComposerSwitchTouched,
  registerComposerSwitch,
} from "./composer-switch-preferences.ts";

const storageKey = "breadboard:code-change-widgets";
const listeners = new Set<() => void>();
let enabled = false;

function applyPreference(next: boolean): void {
  if (next === enabled) return;
  enabled = next;
  for (const listener of listeners) listener();
}

registerComposerSwitch("codeChangeWidgets", applyPreference);

function onStorage(event: StorageEvent): void {
  if (event.key !== storageKey || (event.newValue !== "true" && event.newValue !== "false")) return;
  markComposerSwitchTouched("codeChangeWidgets");
  applyPreference(event.newValue === "true");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", onStorage);
    void hydrateComposerSwitches();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

export function useCodeChangeWidgets(): boolean {
  return useSyncExternalStore(subscribe, () => enabled, () => false);
}

export async function saveCodeChangeWidgets(next: boolean): Promise<void> {
  await patchAssistantPreferences({ switches: { codeChangeWidgets: next } });
  markComposerSwitchTouched("codeChangeWidgets");
  applyPreference(next);
  // Notify other open dashboard tabs. A newly opened page reads the account.
  try { window.localStorage.setItem(storageKey, String(next)); } catch {}
}
