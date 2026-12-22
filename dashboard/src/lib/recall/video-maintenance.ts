import { getRecallConfig } from "./config.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { recallClient } from "./client.ts";
import { RecallError } from "./errors.ts";
import { expireHistory, historyDays } from "./history-retention.ts";
import { readRecallRuntimeStatus } from "./runtime-service.ts";
import { expireVideos, videoDays } from "./video-storage.ts";

const HOUR = 60 * 60_000;
const jobs = globalThis as typeof globalThis & {
  __recallVideoJobs?: Map<number, ReturnType<typeof setTimeout>>;
};
const timers = jobs.__recallVideoJobs ??= new Map();

export async function videoOwner(userId: number) {
  const config = getRecallConfig();
  if (!config.enabled) throw new RecallError("feature_disabled");
  if (path.toNamespacedPath(config.dataDir) !== path.toNamespacedPath(path.join(config.home, "data"))) {
    throw new RecallError("engine_unavailable", { userMessage: "Video cleanup requires the managed Recall data folder." });
  }
  const status = await readRecallRuntimeStatus(userId);
  if (!status?.ownedByRequester) {
    throw new RecallError("engine_auth_failed", {
      userMessage: "Only the owner of the local recorder can manage video storage.",
    });
  }
  return { root: config.home, issue: status.storageIssue };
}

/** An unreadable rule disables only its own cleanup. */
function rules(root: string, userId: number) {
  let video = 0, history = 0;
  try { video = videoDays(root, userId); } catch { /* Unavailable for this account. */ }
  try { history = historyDays(root, userId); } catch { /* Unavailable for this account. */ }
  return { video, history };
}

// Run independently of the memory model and agent access. History is bounded
// by default; video expires only after the recorder's owner saves a rule. A
// blocked or busy database can wait. Recheck ownership and rules every pass.
export function scheduleRecallMaintenance(userId: number, reschedule = false) {
  const existing = timers.get(userId);
  if (existing && !reschedule) return;
  if (existing) clearTimeout(existing);
  timers.delete(userId);
  const root = getRecallConfig().home;
  const initial = rules(root, userId);
  if (!initial.video && !initial.history) return;
  const queue = (delay: number) => {
    const timer = setTimeout(async () => {
      let next = HOUR;
      try {
        const owner = await videoOwner(userId);
        if (timers.get(userId) !== timer) return;
        const { video, history } = rules(owner.root, userId);
        if (!video && !history) { timers.delete(userId); return; }
        if (!owner.issue || owner.issue === "low-disk") {
          if (history) {
            try {
              if (!(await expireHistory(owner.root, userId, recallClient())).done) next = 60_000;
            } catch {
              console.warn("[recall] History cleanup deferred. Will retry in an hour.");
            }
          }
          if (video && (await expireVideos(owner.root, userId)).files >= 256) next = 60_000;
        }
      } catch {
        console.warn("[recall] Video cleanup deferred. Will retry in an hour.");
      }
      if (timers.get(userId) === timer) queue(next);
    }, delay);
    timer.unref?.();
    timers.set(userId, timer);
  };
  queue(reschedule ? 1_000 : 60_000);
}
