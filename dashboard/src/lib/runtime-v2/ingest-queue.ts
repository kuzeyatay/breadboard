import type { RuntimeJobAuthority, RuntimeJobSnapshot } from "@/lib/supervisor-control";
import { withRuntimeV2Database } from "@/lib/runtime-v2/runtime-database";

export const POLL_INTERVAL_MS = 200;

// A queue check is a hint only. The control API supplies every status and
// progress event. A missing, busy, changed or mismatched row falls through
// to the same API on this tick, and we recheck the controller every second.
type QueueCheck = {
  authority: RuntimeJobAuthority;
  job: RuntimeJobSnapshot;
  done: (unchanged: boolean) => void;
};
let pendingQueue: QueueCheck[] = [];

function checkQueue() {
  const batch = pendingQueue;
  pendingQueue = [];
  const statuses = withRuntimeV2Database(database => {
    const same = database.prepare(`
      SELECT 1 FROM runtime_jobs
       WHERE job_id=? AND owner_principal=? AND user_id=?
         AND garden_id IS ? AND conversation_id IS ?
         AND job_type='document-ingestion' AND worker_kind='document-ingestion-node'
         AND state=? AND stage IS ? AND created_at=? AND updated_at=?
         AND attempt=0 AND worker_instance_id IS NULL
         AND last_worker_sequence=0 AND cancellation_requested=0
    `);
    return batch.map(({ authority, job }) => Boolean(same.get(
      job.jobId, "user:" + authority.userId, authority.userId,
      authority.gardenId, authority.conversationId, job.state, job.stage,
      job.createdAt, job.updatedAt,
    )));
  }, { noWait: true });
  batch.forEach((request, i) => request.done(statuses?.[i] === true));
}

export function waitForQueueCheck(authority: RuntimeJobAuthority, job: RuntimeJobSnapshot) {
  return new Promise<boolean>(done => {
    if (!pendingQueue.length) setTimeout(checkQueue, POLL_INTERVAL_MS);
    pendingQueue.push({ authority, job, done });
  });
}
