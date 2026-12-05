import { activityMemoryAllowed, recentActivitySegments, syncActivityMemory } from "../recall/activity-memory.ts";
import { isExcluded } from "../recall/policy.ts";
import { getRecallSettings } from "../recall/settings.ts";
import { createHash } from "node:crypto";
import type { Signal } from "./engine.ts";

/** Give different apps a place in the scout's limited context. The activity
 * memory pipeline already merges adjacent captures and removes sensitive text. */
export function recentRecallSignals(userId: number, now = new Date()): Signal[] {
  if (!activityMemoryAllowed(userId)) return [];
  const { excludedWindows, defaultLookbackHours } = getRecallSettings(userId);
  syncActivityMemory(userId, { now });
  const apps = new Map<string, Signal[]>();
  const windows = new Map<string, { signal: Signal; latest: string; compared: boolean }>();
  for (const segment of recentActivitySegments(userId, undefined, Math.min(24, defaultLookbackHours), now).reverse()) {
    if (!segment.text.trim() || isExcluded({ appName: segment.app, windowName: segment.window }, excludedWindows)) continue;
    const key = JSON.stringify([segment.app, segment.window]);
    const text = segment.text.replace(/\s+/g, " ").trim();
    // A long editing session often starts with persistent window chrome.
    // Include the end where the latest result or revision appeared.
    const passage = text.length <= 280 ? text : `${text.slice(0, 90)} … ${text.slice(-180)}`;
    const previous = windows.get(key);
    if (previous) {
      if (!previous.compared && previous.latest !== passage) {
        previous.signal.summary = `Latest observation: ${previous.latest}\nEarlier in this window: ${passage.slice(-145)}`;
        previous.compared = true;
      }
      continue;
    }
    const signals = apps.get(segment.app) ?? [];
    const signal = {
      id: "recall-activity:" + createHash("sha256").update(JSON.stringify([key, passage])).digest("hex").slice(0, 32),
      source: "recall",
      title: [segment.app, segment.window].filter(Boolean).join(" — "),
      summary: `Seen on screen: ${passage}`,
      timestamp: segment.endedAt.replace(" ", "T") + "Z",
    };
    windows.set(key, { signal, latest: passage, compared: false });
    signals.push(signal);
    apps.set(segment.app, signals);
  }
  const groups = [...apps.values()];
  return [...groups.map(group => group[0]), ...groups.flatMap(group => group.slice(1))].slice(0, 8);
}
