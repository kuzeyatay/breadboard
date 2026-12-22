// The background entry point: one initiative pass for each owner who has it
// switched on, preceded by the morning brief when it is due. Called from the
// twenty-minute memory tick; the engine paces itself, and with nothing to do a
// call costs a few indexed reads per owner.

import { runInitiativePass, runMorningBrief, type PassResult } from "./engine.ts";
import { getTelegramStore } from "../telegram/instance.ts";
import { getWhatsAppStore } from "../whatsapp/instance.ts";
import { getInitiativeStore, initiativeDeps, readRhythm } from "./runtime.ts";
import { inQuietHours, localDay, morningHours } from "./gate.ts";

let running = false;
const arriving = new Set<number>();

/** An attended screen can shorten the wait for the next native tick.
 * The existing brief lease, daily receipt and budgets still govern both paths.
 * No screen or owner message evidence means the normal scheduler decides. */
export async function checkMorningArrival(userId: number, day: string): Promise<boolean> {
  const now = new Date();
  if (!morningHours(now) || localDay(now) !== day || arriving.has(userId)) return false;
  const store = getInitiativeStore();
  if (store.briefState(userId).day === day) return true;
  const settings = store.settings(userId);
  if (settings.mode !== "on" || !settings.morningBrief || (settings.pausedUntil ?? 0) > now.getTime() ||
      (!settings.briefOnActivity && inQuietHours(now, settings.quietStart, settings.quietEnd)) ||
      (settings.sources.recall === false && settings.sources.chats === false)) return false;
  const deps = initiativeDeps();
  if (!deps.telegramReady(userId)) return false;
  arriving.add(userId);
  try {
    const observed = await readRhythm(userId, now.getTime(), 1);
    if (observed?.firstSeenTodayAt == null) return false;
    await runMorningBrief(userId, { ...deps, rhythm: async () => observed });
    return store.briefState(userId).day === day;
  } finally {
    arriving.delete(userId);
  }
}

export async function runInitiativeTick(): Promise<Array<{ userId: number; result: PassResult }>> {
  // A pass can outlast many ticks while it researches.
  if (running) return [];
  running = true;
  try {
    const store = getInitiativeStore();
    const results: Array<{ userId: number; result: PassResult }> = [];
    // Writing first is on by default for whoever owns the Telegram link.
    const owners = new Set([getTelegramStore().settings().ownerUserId, getWhatsAppStore().settings().ownerUserId, ...store.optedInOwners()]);
    for (const userId of owners) {
      if (userId === null || store.settings(userId).mode === "off") continue;
      try {
        // The brief first: when it goes out, the pass after it keeps its distance.
        await runMorningBrief(userId, initiativeDeps());
        results.push({ userId, result: await runInitiativePass(userId, initiativeDeps()) });
      } catch (cause) {
        process.stderr.write(
          `[initiative] pass failed for user ${userId}: ${cause instanceof Error ? cause.message : String(cause)}\n`,
        );
      }
    }
    return results;
  } finally {
    running = false;
  }
}
