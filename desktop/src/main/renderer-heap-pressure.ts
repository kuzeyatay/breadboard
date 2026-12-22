// Memory Saver caps Breadboard at a few renderer processes, so several app
// pages share one V8 heap. Low-end mode used to cap it near 256 MiB.
// A process can fill it while the machine still has plenty of RAM. V8 then
// collects garbage back to back: one core pegged, every page in that process
// stalls. The machine-wide pressure governor cannot see that, so the idle
// sweep also asks each app renderer how full its heap is, and unloads that
// process's longest-hidden tab early while the heap stays nearly full.

export interface RendererHeapUsage {
  usedKiB: number;
  limitKiB: number;
}

/** A heap this full is close enough to its limit that V8 starts collecting continuously. */
export const HEAP_PRESSURE_RATIO = 0.8;
/** Consecutive full readings needed before acting, so a burst of short-lived garbage is not mistaken for a full heap. */
export const HEAP_PRESSURE_SAMPLES = 2;
/** Readings further apart than this do not count as consecutive. */
export const HEAP_SAMPLE_GAP_MS = 3 * 60_000;
/** A tab hidden for less than this is still in use; it is never unloaded for heap relief. */
export const HEAP_RELIEF_MIN_IDLE_MS = 60_000;

/** A preload's answer, or undefined for anything malformed. */
export function readHeapUsage(value: unknown): RendererHeapUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { usedKiB, limitKiB } = value as Record<string, unknown>;
  if (typeof usedKiB !== "number" || typeof limitKiB !== "number" ||
      !Number.isFinite(usedKiB) || !Number.isFinite(limitKiB) || usedKiB < 0 || limitKiB <= 0) return undefined;
  return { usedKiB, limitKiB };
}

/** Tracks, per renderer process, how many consecutive readings found its heap nearly full. */
export class RendererHeapPressure {
  private readonly streaks = new Map<number, { at: number; count: number }>();

  // A larger hard ceiling gives a shared process time to respond. Keep the
  // old idle-tab relief threshold in Memory Saver so idle heaps needn't grow
  // to the new ceiling before we try to unload a safe background page.
  constructor(private readonly memorySaver = process.argv.includes("--breadboard-memory-saver")) {}

  /** An unanswered probe keeps what was known: a renderer busy collecting answers late. */
  record(pid: number, usage: RendererHeapUsage | undefined, now: number): void {
    if (!usage) return;
    const targetKiB = this.memorySaver ? Math.min(usage.limitKiB, 259 * 1024) : usage.limitKiB;
    if (usage.usedKiB < targetKiB * HEAP_PRESSURE_RATIO) {
      this.streaks.delete(pid);
      return;
    }
    const last = this.streaks.get(pid);
    const count = last && now - last.at <= HEAP_SAMPLE_GAP_MS ? last.count + 1 : 1;
    this.streaks.set(pid, { at: now, count });
  }

  pressured(pid: number, now: number): boolean {
    const streak = this.streaks.get(pid);
    return !!streak && streak.count >= HEAP_PRESSURE_SAMPLES && now - streak.at <= HEAP_SAMPLE_GAP_MS;
  }

  /** After a tab was unloaded for this process, the next one needs fresh evidence. */
  relieved(pid: number): void {
    this.streaks.delete(pid);
  }

  /** Forget processes that no longer host a hidden app tab. */
  retain(pids: ReadonlySet<number>): void {
    for (const pid of this.streaks.keys()) if (!pids.has(pid)) this.streaks.delete(pid);
  }
}

/** The background tab left most recently. It stays loaded even under heap
 * pressure, so flipping back to the previous tab is always instant. */
export function latestBackgroundTabId(tabs: ReadonlyArray<{ id: number; backgroundSince?: number }>): number | undefined {
  let latest: { id: number; backgroundSince: number } | undefined;
  for (const tab of tabs) {
    if (tab.backgroundSince !== undefined && (!latest || tab.backgroundSince > latest.backgroundSince)) {
      latest = { id: tab.id, backgroundSince: tab.backgroundSince };
    }
  }
  return latest?.id;
}
