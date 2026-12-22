// Recall history is bounded by default. Without a limit the recorder's
// database grows by every captured frame, word box and input event forever,
// and fills the drive. Video replay keeps its own opt-in rule (video-storage.ts);
// this rule removes whole moments: searchable text, UI elements, input events,
// and any video or stills that only those moments used. Deletion goes through
// the recorder's own delete-range endpoint, the single writer, so search
// indexes, shared element anchors and media files stay consistent.
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { checkedPaths, directory, regular } from "./video-storage.ts";

const DAY = 86_400_000;
/** One recorder transaction per slice keeps the capture writer's wait short. */
const SLICE_SECONDS = 15 * 60;
export const HISTORY_WINDOWS = [0, 7, 14, 30, 90] as const;
export type HistoryDays = typeof HISTORY_WINDOWS[number];
/** Applies until the recorder's owner picks a rule. 0 means keep everything. */
export const DEFAULT_HISTORY_DAYS: HistoryDays = 30;

export function isHistoryDays(value: unknown): value is HistoryDays {
  return HISTORY_WINDOWS.some(days => value === days);
}

function policyPath(root: string) {
  directory(root);
  return path.join(root, "history-retention.json");
}

export function historyDays(root: string, owner: number): HistoryDays {
  const file = policyPath(root);
  const stat = regular(file);
  if (!stat) return DEFAULT_HISTORY_DAYS;
  if (stat.size > 1024) throw new Error("Invalid history policy");
  const rule = JSON.parse(fs.readFileSync(file, "utf8"));
  if (rule?.version !== 1 || !isHistoryDays(rule.days) || rule.owner !== owner) {
    throw new Error("History policy unavailable for this account");
  }
  return rule.days;
}

export function saveHistoryDays(root: string, owner: number, days: HistoryDays) {
  if (!Number.isSafeInteger(owner) || owner <= 0 || !isHistoryDays(days)) throw new Error("Invalid history policy");
  historyDays(root, owner);
  const target = policyPath(root);
  const tmp = target + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, owner, days }), { flag: "wx", mode: 0o600 });
  try { fs.renameSync(tmp, target); }
  catch (error) { fs.unlinkSync(tmp); throw error; }
}

export interface HistoryDeleter {
  deleteHistory(start: Date, end: Date): Promise<unknown>;
}

/** Unix seconds of the oldest frame, or null when nothing dated remains. */
function oldestFrameSecond(file: string): number | null {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 50 });
  try {
    db.pragma("trusted_schema = OFF");
    const value = db.prepare("SELECT CAST(strftime('%s', min(timestamp)) AS INTEGER) FROM frames").pluck().get();
    return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  } finally { db.close(); }
}

// Oldest first, one bounded slice per recorder call. Every range starts at the
// epoch so rows the recorder dated in another text format, and input events
// older than the oldest frame, leave with the slice that passes them. A slice
// that removes nothing stops the pass instead of repeating forever.
export async function expireHistory(
  root: string, owner: number, deleter: HistoryDeleter,
  options: { maxSlices?: number; pauseMs?: number } = {},
) {
  const days = historyDays(root, owner);
  const result = { slices: 0, done: true };
  if (!days) return result;
  const cutoff = Math.floor((Date.now() - days * DAY) / 1000);
  let previous: number | null = null;
  for (let slice = 0; slice < (options.maxSlices ?? 96); slice++) {
    if (historyDays(root, owner) !== days) return result;
    const oldest = oldestFrameSecond(checkedPaths(root).file);
    if (oldest === null || oldest >= cutoff) return result;
    if (oldest === previous) throw new Error("Recall history did not shrink");
    previous = oldest;
    await deleter.deleteHistory(new Date(0), new Date(Math.min(oldest + SLICE_SECONDS, cutoff) * 1000));
    result.slices++;
    // Let the recorder write and checkpoint its log between deletions.
    await delay(options.pauseMs ?? 1_000);
  }
  result.done = false;
  return result;
}
