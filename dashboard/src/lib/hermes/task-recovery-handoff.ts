import { createScheduledHandoff, requestScheduledHandoff } from "../runtime-v2/scheduled-handoff.ts";

export interface RecoverySweepResult { version: 1; resumed: number; reconciled: number }

/** The native scheduler retains ownership; this worker gets no job-control bearer. */
export async function requestRecoveryHandoff(env: NodeJS.ProcessEnv = process.env, transport: typeof fetch = fetch): Promise<RecoverySweepResult> {
  const value = await requestScheduledHandoff("task-recovery", 300_000, env, transport) as RecoverySweepResult | null;
  if (!value || value.version !== 1 || Object.keys(value).sort().join(",") !== "reconciled,resumed,version" ||
      !Number.isSafeInteger(value.resumed) || value.resumed < 0 || !Number.isSafeInteger(value.reconciled) || value.reconciled < 0) {
    throw new Error("Task recovery returned an invalid receipt.");
  }
  return value;
}

export function createRecoveryHandoffHandler(sweep: () => Promise<RecoverySweepResult>, env: NodeJS.ProcessEnv = process.env) {
  return createScheduledHandoff("task-recovery", sweep, env);
}
