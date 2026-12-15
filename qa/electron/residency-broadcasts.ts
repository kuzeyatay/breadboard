import assert from "node:assert/strict";
import type { ElectronApplication } from "playwright";
import type { Visit } from "./residency";
import { fixtureController } from "./residency-controller";

export type BroadcastCounts = {
  coalesce: boolean; sameRenderer: boolean; flushes: number; background: number; direct: number; pair: number;
  activation?: { sharedController: boolean[]; durations: number[] };
};

// Count send attempts without serializing state or reading page content.
// The wrappers run only during the 50 synthetic Garden switches.
export async function trackBroadcasts(app: ElectronApplication, visits: Visit[], coalesce: boolean, timed = false):
    Promise<() => Promise<BroadcastCounts>> {
  const first = visits[0]!;
  assert(first.role === "garden" && visits.length === 26);
  const pair = visits.slice(1, 3);
  assert(pair.every(t => t.role === "garden" && t.kept));
  const fixture = await fixtureController(app, first.document.contents, new URL(first.url).origin);
  try {
    const probe = await fixture.evaluateHandle(({ manager, host }, { pair, coalesce, controller, timed }) => {
      if (process.env.BREADBOARD_COALESCE_BACKGROUND_TABS !== (coalesce ? "1" : "0")) {
        throw Error("Unexpected background update policy");
      }
      const targets = new Set(pair);
      const tabFor = (id: number) => {
        const tab = host.tabs.find(t => t.contents.id === id);
        if (!tab) throw Error("Missing switching fixture tab");
        return tab;
      };
      const tabs = pair.map(tabFor);
      const identities = tabs.map(t => t.contents);
      const driver = tabFor(controller).contents;
      const driverPid = driver.getOSProcessId();
      if (driverPid <= 0 || targets.size !== 2 || targets.has(controller)) throw Error("Unexpected switching targets");
      const pids = identities.map(c => c.getOSProcessId());
      if (pids.some(pid => pid <= 0)) throw Error("Missing switching target process");
      const send = manager.send;
      const flush = manager.flushBackgroundBroadcast;
      const counts: BroadcastCounts = { coalesce, sameRenderer: pids[0] === pids[1],
        flushes: 0, background: 0, direct: 0, pair: 0 };
      const activate = manager.activate;
      if (timed) {
        const durations: number[] = [];
        counts.activation = { sharedController: pids.map(pid => pid === driverPid), durations };
        manager.activate = function (current, id, showLoader) {
          if (current !== host) return activate.call(this, current, id, showLoader);
          if (id !== tabs[durations.length % 2]!.id) throw Error("Unexpected activation order");
          const start = performance.now();
          activate.call(this, current, id, showLoader);
          durations.push(performance.now() - start);
        };
      }
      let background = false;
      manager.send = function (contents, state, surfaces) {
        if (background) counts.background++;
        else counts.direct++;
        if (targets.has(contents.id)) counts.pair++;
        return send.call(this, contents, state, surfaces);
      };
      manager.flushBackgroundBroadcast = function (current) {
        const previous = background;
        background = current === host;
        if (background) counts.flushes++;
        try { return flush.call(this, current); }
        finally { background = previous; }
      };
      return { finish() {
        if (timed) manager.activate = activate;
        manager.send = send;
        manager.flushBackgroundBroadcast = flush;
        if (driver.getOSProcessId() !== driverPid) throw Error("Switch controller moved");
        if (identities.some((c, i) => c.getOSProcessId() !== pids[i])) throw Error("Switching target moved");
        return counts;
      } };
    }, { pair: pair.map(t => t.document.contents), coalesce, controller: first.document.contents, timed });
    return async () => {
      try { return await probe.evaluate(p => p.finish()); }
      finally { await probe.dispose(); }
    };
  } finally { await fixture.dispose(); }
}
