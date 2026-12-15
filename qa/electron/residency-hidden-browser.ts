import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { ElectronApplication, Page } from "playwright";
import { fixtureController } from "./residency-controller";
import { focusComposer, present, probeGardenPixels, usable, type Visit } from "./residency";

export type BrowserBlock = {
  filtered: boolean; sent: number; skipped: number; clicks: number[]; siteReturns: number[];
  pixels: Awaited<ReturnType<typeof probeGardenPixels>>;
};

// Follow the normal 26-tab run with both orders inside the same renderer
// assignment. Only the local, staged tab manager accepts these test hooks.
export async function measureHiddenBrowser(app: ElectronApplication, page: Page, visits: Visit[],
  blocks: BrowserBlock[], sample: (phase: string) => Promise<number>, verify: () => Promise<void>, save: () => void) {
  const first = visits[0]!, pair = visits.slice(1, 3), sites = visits.filter(tab => tab.role === "site");
  assert(visits.length === 26 && first.role === "garden" && pair.every(tab => tab.role === "garden" && tab.kept));
  assert.equal(sites.length, 9);
  const fixture = await fixtureController(app, first.document.contents, new URL(first.url).origin);
  const select = (tab: Visit) => present(page, { type: "activate", id: tab.id }, visits.length);
  const clearMarkers = () => app.evaluate(async ({ webContents }, docs) => {
    for (const doc of docs) {
      const guest = webContents.fromId(doc.contents);
      if (!guest || !await guest.executeJavaScript(`(() => {
        if (performance.timeOrigin !== ${doc.origin}) return false;
        const el = document.querySelector("[data-qa-color]");
        if (el?.dataset.qaColor !== "1") return false;
        el.remove();
        return true;
      })()`)) throw Error("Lost fixture marker or Garden document");
    }
  }, pair.map(t => t.document));
  try {
    const probe = await fixture.evaluateHandle(({ manager, host }, ids) => {
      const chrome = host.browserChrome?.contents;
      if (!chrome || manager.filterHiddenBrowser !== false || typeof manager.send !== "function" ||
          process.env.BREADBOARD_COALESCE_BACKGROUND_TABS !== "0") throw Error("Unexpected browser policy");
      const targets = ids.map(id => host.tabs.find(t => t.contents.id === id)?.contents);
      const pages = [chrome, ...targets];
      const pids = pages.map(c => c?.getOSProcessId());
      if (pids.some(pid => !pid || pid < 0)) throw Error("Missing renderer");
      const check = () => {
        if (host.browserChrome?.contents !== chrome || host.tabs.length !== 26 ||
            pages.some((c, i) => c?.getOSProcessId() !== pids[i])) throw Error("Browser or Garden moved");
      };
      const send = manager.send;
      let sent = 0, skipped = 0;
      manager.send = function (contents, state, surfaces) {
        const outcome = send.call(this, contents, state, surfaces);
        if (contents === chrome) {
          if (outcome === "unchanged") skipped++;
          else sent++;
        }
        return outcome;
      };
      return {
        set(filtered: boolean) {
          check();
          host.hiddenBrowserDigest = undefined;
          manager.filterHiddenBrowser = filtered;
        },
        reset() { sent = skipped = 0; },
        result() { check(); return { sent, skipped }; },
        async siteReady(id: number) {
          check();
          if (!Number.isSafeInteger(id) || id !== host.activeId) throw Error("Wrong selected site");
          return chrome.executeJavaScript(`new Promise(resolve => {
            const end = performance.now() + 3000;
            function poll() {
              const views = [...document.querySelectorAll("[data-browser-content-id]:not([hidden])")];
              const snapshot = window.__breadboardTabsSnapshot?.state;
              if (snapshot?.activeId === ${id} && snapshot?.presentedId === ${id} &&
                  views.length === 1 && Number(views[0].dataset.browserContentId) === ${id}) return resolve(true);
              if (performance.now() > end) return resolve(false);
              setTimeout(poll, 8);
            }
            poll();
          })`);
        },
        restore() {
          manager.send = send;
          manager.filterHiddenBrowser = false;
          host.hiddenBrowserDigest = undefined;
        },
      };
    }, visits.filter(t => t.role === "garden").map(t => t.document.contents));
    try {
      for (const [i, filtered] of [false, true, true, false].entries()) {
        await clearMarkers();
        await probe.evaluate((p, value) => p.set(value), filtered);
        await select(first);
        await wait(350);
        await probe.evaluate(p => p.reset());
        await sample("browser-start-" + i);
        const clicks: number[] = [];
        for (let j = 0; j < 50; j++) {
          const tab = pair[j % 2]!;
          const start = performance.now();
          await select(tab);
          assert(await focusComposer(app, tab), "Hidden browser comparison missed first click");
          clicks.push(Math.round((performance.now() - start) * 10) / 10);
          await wait(125);
        }
        await sample("browser-end-" + i);
        const counts = await probe.evaluate(p => p.result());
        await select(first);
        const pixels = await probeGardenPixels(app, page, pair, visits.length);
        const siteReturns: number[] = [];
        for (const tab of sites) {
          const start = performance.now();
          await select(tab);
          assert(await probe.evaluate((p, id) => p.siteReady(id), tab.id), "Browser controls failed to follow the site");
          assert.deepEqual(await usable(app, tab), tab.document);
          siteReturns.push(Math.round((performance.now() - start) * 10) / 10);
        }
        await verify();
        blocks.push({ filtered, ...counts, clicks, pixels, siteReturns });
        save();
      }
    } finally {
      try { await probe.evaluate(p => p.restore()); } finally { await probe.dispose(); }
    }
  } finally { await fixture.dispose(); }
}
