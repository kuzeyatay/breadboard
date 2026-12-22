import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { ElectronApplication, Page } from "playwright";
import { present, type Visit } from "./residency";
import { fixtureController } from "./residency-controller";

type Pool = "full" | "small" | "cold" | "moderate";
export type SpareTrial = {
  round: number; mode: Pool; presentation: number; firstKey: number;
  prepared: boolean; native: boolean; glassReady: boolean; verified: number;
};

export async function measureSpares(app: ElectronApplication, page: Page, tabs: Visit[], results: SpareTrial[],
    sample: (phase: string, start?: number) => Promise<number>, verify: () => Promise<void>, save: () => void,
    pressureTrial = false) {
  const first = tabs[0]!;
  assert(first.role === "garden" && tabs.length === 26 && new Set(tabs.map(t => t.document.contents)).size === 26);
  const fixture = await fixtureController(app, first.document.contents, new URL(first.url).origin);
  const configure = async (mode: Pool) => {
    await fixture.evaluate(async ({ manager, host, headroom }, { mode, pressureTrial }) => {
      if (host.tabs.length !== 26) throw Error("Expected only the original tabs");
      if (pressureTrial) {
        // Exercise the real decision path in this test manager only. Never
        // increase reported headroom or alter the independent Windows sampler.
        if (process.env.BREADBOARD_TRIM_SPARES !== "1" || (headroom.call(manager) ?? 0) < 8448) {
          throw Error("Missing standby policy or insufficient real headroom");
        }
        manager.commitHeadroom = mode === "moderate" ? () => Math.min(headroom.call(manager) ?? 0, 6144) : headroom;
        await manager.unloadIdleTabs();
        if (manager.sparePressure !== (mode === "moderate" ? "small" : "normal")) throw Error("Unexpected spare policy");
        return;
      }
      // Discard alone does not model a cold pool. A subsequent layout
      // schedules a replacement unless preparation is still suspended.
      manager.sparePressure = mode === "cold" ? "small" : "normal";
      host.unified.setPoolMode(mode === "full" ? "normal" : "small");
      if (mode === "cold") manager.discardPreparedNewTab(host);
      else manager.scheduleNewTabPreparation(host);
    }, { mode, pressureTrial });
    const until = Date.now() + 35_000;
    while (Date.now() < until) {
      const current = await fixture.evaluate(({ host }) => ({
        app: host.unified.spare.app.length, web: host.unified.spare.web.length,
        ready: !!host.preparedNewTab?.painted && host.preparedNewTab.loaded && !host.newTabPreparation,
        prepared: !!host.preparedNewTab,
      }));
      if (current.app === (mode === "full" ? 2 : 1) && current.web === (mode === "full" || mode === "moderate" ? 1 : 0) &&
          (mode === "cold" ? !current.prepared : current.ready)) return;
      await wait(100);
    }
    throw Error("Pool failed to reach " + mode);
  };
  const verifyDocuments = async () => app.evaluate(async ({ webContents }, docs) => {
    for (const doc of docs) {
      const guest = webContents.fromId(doc.contents);
      if (!guest || guest.isDestroyed() || guest.isCrashed() ||
          await guest.executeJavaScript("performance.timeOrigin") !== doc.origin) throw Error("Lost an original tab");
    }
    return docs.length;
  }, tabs.map(t => t.document));
  const order: Pool[][] = pressureTrial ? Array.from({ length: 6 }, (_, index) =>
    index % 2 === 0 ? ["full", "moderate"] : ["moderate", "full"]) : [
    ["full", "small", "cold"], ["cold", "small", "full"],
    ["small", "cold", "full"], ["full", "cold", "small"],
    ["cold", "full", "small"], ["small", "full", "cold"],
  ];
  try {
    await configure("full");
    await wait(20_000);
    for (const [round, modes] of order.entries()) for (const mode of modes) {
      // The moderate policy retains only a finished Terminal. Reproduce
      // that starting state before every transition, including reversals.
      if (pressureTrial && mode === "moderate") await configure("full");
      await configure(mode);
      const phase = "spare-" + round + "-" + mode;
      await wait(2500);
      const start = await sample(phase + "-start");
      await wait(5000);
      await sample(phase, start);
      const prepared = await fixture.evaluate(({ host, manager }, mode) => {
        const { app, web } = host.unified.spare;
        const terminal = host.preparedNewTab;
        if (mode === "moderate" && manager.sparePressure !== "small") throw Error("Pressure was not held");
        if (app.length !== (mode === "full" ? 2 : 1) || web.length !== (mode === "full" || mode === "moderate" ? 1 : 0) ||
            [...app, ...web].some(g => g.webContents.getURL() !== "about:blank") ||
            (mode === "cold" ? !!terminal : !terminal?.painted)) throw Error("Pool changed while measuring " + mode);
        return terminal?.contents.id ?? null;
      }, mode);
      const began = performance.now();
      const { id, ms } = await present(page, { type: "new" }, 27);
      assert(!tabs.some(t => t.id === id));
      const result = await fixture.evaluate(async ({ host }, { id, prepared }) => {
        const target = host.tabs.find(t => t.id === id)?.contents;
        if (!target || host.activeId !== id || new URL(target.getURL()).pathname !== "/terminal" ||
            (prepared !== null && target.id !== prepared)) throw Error("Did not claim the expected Terminal");
        const hit = await target.executeJavaScript(`(() => {
          const field = document.querySelector('input[type="search"][role="combobox"]');
          if (!field || field.disabled || field.value || document.hidden) return null;
          const rect = field.getBoundingClientRect();
          const x = Math.round(rect.left + rect.width * .5), y = Math.round(rect.top + rect.height * .5);
          if (document.elementFromPoint(x, y) !== field) return null;
          return { x, y, glassReady: !!document.querySelector('[data-glass-ready]') };
        })()`) as { x: number; y: number; glassReady: boolean } | null;
        if (!hit) throw Error("Search was not usable on presentation");
        const { x, y, glassReady } = hit;
        target.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, x, y });
        target.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, x, y });
        target.sendInputEvent({ type: "char", keyCode: "q" });
        const typed = await target.executeJavaScript(`new Promise(resolve => {
          const field = document.querySelector('input[type="search"][role="combobox"]');
          const start = performance.now();
          const check = () => {
            if (document.activeElement === field && field.value === "q") resolve(true);
            else if (performance.now() - start > 1000) resolve(false);
            else requestAnimationFrame(check);
          };
          check();
        })`);
        if (!typed) throw Error("The new tab lost the first search character");
        return { native: target.getType() !== "webview", glassReady: !!glassReady };
      }, { id, prepared });
      const firstKey = Math.round((performance.now() - began) * 10) / 10;
      await present(page, { type: "close", id }, 26);
      await present(page, { type: "activate", id: first.id }, 26);
      if (mode === "moderate") {
        await wait(750);
        assert(await fixture.evaluate(({ host, manager }) => !host.preparedNewTab && !host.newTabPreparation &&
          manager.sparePressure === "small"), "A second Terminal was prepared under pressure");
      }
      const verified = await verifyDocuments();
      await verify();
      results.push({ round, mode, presentation: ms, firstKey, prepared: prepared !== null, ...result, verified });
      save();
    }
    await configure("full");
    await verifyDocuments();
  } finally {
    try {
      await fixture.evaluate(({ manager, host, headroom }) => {
        manager.commitHeadroom = headroom;
        manager.sparePressure = "normal";
        host.unified.setPoolMode("normal");
        manager.scheduleNewTabPreparation(host);
      });
    } finally { await fixture.dispose(); }
  }
}
