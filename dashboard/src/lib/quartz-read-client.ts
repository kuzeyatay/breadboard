import { dashboardReadWorker } from "./dashboard-read-worker.ts";
import type { QuartzJob, QuartzRequests, QuartzResults } from "./quartz-read-worker.ts";

const reader = dashboardReadWorker<QuartzJob, QuartzResults[keyof QuartzResults]>("src/lib/quartz-read-worker.ts", "Quartz reader");

export function renderQuartz<K extends keyof QuartzRequests>(type: K, input: QuartzRequests[K], signal?: AbortSignal): Promise<QuartzResults[K]> {
  return reader({ type, input } as QuartzJob, signal) as Promise<QuartzResults[K]>;
}
