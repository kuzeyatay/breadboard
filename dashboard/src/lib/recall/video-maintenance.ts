import { getRecallConfig } from "./config.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { RecallError } from "./errors.ts";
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

// Run independently of the memory model and agent access. No video policy
// exists until that recorder's owner explicitly saves one. A blocked or busy
// database can wait. Recheck ownership and the rule before every pass.
export function scheduleVideoMaintenance(userId: number, reschedule = false) {
  const existing = timers.get(userId);
  if (existing && !reschedule) return;
  if (existing) clearTimeout(existing);
  timers.delete(userId);
  const root = getRecallConfig().home;
  try { if (!videoDays(root, userId)) return; } catch { return; }
  const queue = (delay: number) => {
    const timer = setTimeout(async () => {
      let next = HOUR;
      try {
        const owner = await videoOwner(userId);
        if (timers.get(userId) !== timer) return;
        if (!videoDays(owner.root, userId)) { timers.delete(userId); return; }
        if (!owner.issue || owner.issue === "low-disk") {
          const result = await expireVideos(owner.root, userId);
          if (result.files >= 256) next = 60_000;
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
