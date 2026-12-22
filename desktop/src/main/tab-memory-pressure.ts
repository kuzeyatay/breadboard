import { app } from "electron";
import { MemoryGovernor } from "./memory-governor";
import { fallbackMemoryPolicy, type MemoryPolicy } from "./memory-policy";
import type { TabMemoryPressure } from "./tab-surface-cache";

/** The full policy can refuse small machines (it throws below ~4 GB of RAM,
 * or on a malformed memory env override). This observer only needs its own
 * fixed surface thresholds, so it must never stop the window from opening. */
function surfacePolicy(): MemoryPolicy {
  let base: MemoryPolicy | null = null;
  try {
    base = fallbackMemoryPolicy();
  } catch {
    base = null;
  }
  return {
    dashboardDevHeapMb: base?.dashboardDevHeapMb ?? 1024,
    dashboardTreeSoftLimitMb: base?.dashboardTreeSoftLimitMb ?? 2048,
    dashboardTreeHardLimitMb: base?.dashboardTreeHardLimitMb ?? 2560,
    sampleIntervalMs: base?.sampleIntervalMs ?? 15_000,
    minFreeCommitMb: 2048,
    criticalFreeCommitMb: 1024,
    emergencyFreeCommitMb: 512,
    recoveryHysteresisMb: 256,
  };
}

/** Reuse the governor's thresholds, hysteresis and sampling cadence for surfaces.
 * Physical headroom is a conservative fallback: swap is never surface-cache
 * capacity. This observer has no service-admission or document-discard authority.
 */
export function observeTabMemoryPressure(changed: (state: TabMemoryPressure) => void): () => void {
  // Plain Node (unit tests) has no Electron process memory info and nothing to observe.
  if (typeof process.getSystemMemoryInfo !== "function") return () => undefined;
  const governor = new MemoryGovernor({
    // The admission floors (20% of RAM: 6.4 GB on 32 GB) protect multi-GB
    // service launches. Holding them against a 128 MB surface cache and one
    // spare new-tab page kept both off whenever this machine sat at its usual
    // ~3.5 GB free: every new Terminal loaded cold and every switch repainted.
    policy: surfacePolicy(),
    metrics: { async sample() {
      const memory = process.getSystemMemoryInfo();
      return { sampledAt: Date.now(), physicalTotalMb: memory.total / 1024,
        physicalAvailableMb: memory.free / 1024, commitLimitMb: memory.total / 1024,
        commitTotalMb: (memory.total - memory.free) / 1024 };
    } },
  });
  governor.on("state-changed", changed);
  governor.start();
  void governor.refresh().catch(() => undefined);
  const stop = () => {
    governor.stop();
    governor.removeListener("state-changed", changed);
    app.removeListener("will-quit", stop);
  };
  // Learn can veto before-quit and a Runtime drain can fail. The same
  // windows still need pressure updates if either leaves the app open.
  app.once("will-quit", stop);
  return stop;
}
