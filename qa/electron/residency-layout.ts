import assert from "node:assert/strict";
import type { ElectronApplication } from "playwright";
import { shellForGuests, type Visit } from "./residency";
import { fixtureController } from "./residency-controller";

export type LayoutPolicy = "control" | "collapse" | "skip";
type Viewport = { width: number; height: number; scroll: number; hidden: boolean };
type Check = { phase: string; bound: number; inert: number; collapsed: number; skipped: number;
  zeroViewport: number; resized: number; scrollChanges: number };
export type LayoutTrial = { policy: LayoutPolicy; warmed: number; checks: Check[]; returns: number; sites: number; resizedReturns: number;
  lostScroll: number; emptyReturns: number };

// Keep native fallback out of this comparison without editing the pool.
// Only wait during initial seeding. Never wait for spares in timed returns.
export async function layoutSeed(app: ElectronApplication, first: Visit, report: LayoutTrial) {
  const fixture = await fixtureController(app, first.document.contents, new URL(first.url).origin, "seed");
  return {
    async ready(index: number, site: boolean) {
      const polls = await fixture.evaluate(async ({ host }, { index, site }) => {
        for (let n = 0; n < 200; n++) {
          if (host.tabs.length !== index) throw Error("Guest population changed during setup");
          const spare = host.unified.spare;
          if (spare.app.length && (!site || spare.web.length)) return n;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error("No prepared slot for fixture page " + index);
      }, { index, site });
      if (polls) console.log("Wait for guest", index, polls);
      report.warmed++;
    },
    dispose: () => fixture.dispose(),
  };
}

// Only already-loaded loopback fixtures, never a spare or a future guest.
// The shell clears inert synchronously in both preview and normal selection.
// Keep the original bounds in the shell model. Observe the actual child frame.
export async function inspectLayout(app: ElectronApplication, visits: Visit[], siteOrigin: string, trial: LayoutTrial) {
  const tabs = visits.slice(1);
  const docs = tabs.map(tab => ({ ...tab.document, url: tab.url, site: tab.role === "site" }));
  const ids = docs.map(d => d.contents);
  assert.equal(new Set(ids).size, 25);
  const hostId = await shellForGuests(app, ids);
  const read = (targets: typeof docs, seed = false) => app.evaluate(async ({ app, webContents }, args) => {
    if (app.isPackaged || process.env.BREADBOARD_QA_MODE !== "1") throw Error("Disposable QA only");
    return Promise.all(args.targets.map(async doc => {
      const guest = webContents.fromId(doc.contents);
      if (!guest || guest.isDestroyed() || guest.isCrashed() ||
          guest.hostWebContents?.id !== args.hostId)
        throw Error("Missing QA guest");
      const expected = new URL(doc.url), actual = new URL(guest.getURL());
      if (!["127.0.0.1", "localhost", "[::1]"].includes(expected.hostname) ||
          actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
          (doc.site && (actual.origin !== args.siteOrigin || !/^\/site\/\d+$/.test(actual.pathname))))
        throw Error("Unexpected layout fixture");
      return guest.executeJavaScript(`(() => {
        if (performance.timeOrigin !== ${doc.origin}) throw Error("Replaced layout fixture");
        if (${args.seed && doc.site}) {
          if (document.querySelectorAll("article p").length !== 128) throw Error("Invalid scroll site");
          scrollTo(0, 700);
        }
        return { width: innerWidth, height: innerHeight, scroll: scrollY, hidden: document.hidden };
      })()`) as Promise<Viewport>;
    }));
  }, { hostId, siteOrigin, targets, seed });

  const base = await read(docs, true);
  assert(base.every((v, i) => v.width > 0 && v.height > 0 && (!docs[i]!.site || v.scroll > 0)),
    "Empty or unscrollable fixture before layout trial");
  const shell = (install: boolean) => app.evaluate(async ({ app, webContents }, args) => {
    const host = webContents.fromId(args.hostId);
    const url = host && URL.parse(host.getURL());
    if (app.isPackaged || process.env.BREADBOARD_QA_MODE !== "1" || !host || url?.protocol !== "file:" ||
        !url.pathname.endsWith("/window-shell/index.html")) throw Error("Missing test shell");
    const counts = await host.executeJavaScript(`(() => {
      const ids = new Set(${JSON.stringify(args.ids)});
      const counts = { bound: 0, inert: 0, collapsed: 0, skipped: 0 };
      for (const el of document.querySelectorAll("webview.bb-surface")) {
        let id;
        try { id = el.getWebContentsId(); } catch { continue; }
        if (!ids.delete(id)) continue;
        if (${args.install}) el.setAttribute("data-qa-layout", "");
        if (!el.hasAttribute("data-qa-layout")) throw Error("Replaced guest element");
        const style = getComputedStyle(el);
        const inert = el.hasAttribute("inert");
        const collapsed = style.display === "none";
        const skipped = style.contentVisibility === "hidden";
        if ((collapsed || skipped) && (!inert || el.style.visibility !== "hidden"))
          throw Error("Attempt to suppress a visible guest");
        counts.bound++;
        if (inert) counts.inert++;
        if (collapsed) counts.collapsed++;
        if (skipped) counts.skipped++;
      }
      if (ids.size) throw Error("Missing guest element");
      return counts;
    })()`) as Pick<Check, "bound" | "inert" | "collapsed" | "skipped">;
    if (args.install && args.policy !== "control") {
      const rule = args.policy === "collapse" ? "display: none" : "content-visibility: hidden";
      await host.insertCSS("webview.bb-surface[data-qa-layout][inert]{" + rule + " !important}");
    }
    return counts;
  }, { hostId, ids, install, policy: trial.policy });
  const original = await shell(true);
  assert(original.inert && !original.collapsed && !original.skipped);
  const changed = (v: Viewport, i: number) => base[i]!.width !== v.width || base[i]!.height !== v.height;
  const lost = (v: Viewport, i: number) => docs[i]!.site && Math.abs(base[i]!.scroll - v.scroll) > 1;
  return {
    async check(phase: string) {
      const counts = await shell(false);
      const pages = await read(docs);
      trial.checks.push({ phase, ...counts, zeroViewport: pages.filter(v => !v.width || !v.height).length,
        resized: pages.filter(changed).length, scrollChanges: pages.filter(lost).length });
      assert.equal(counts.collapsed, trial.policy === "collapse" ? counts.inert : 0);
      assert.equal(counts.skipped, trial.policy === "skip" ? counts.inert : 0);
    },
    async verifyReturn(tab: Visit) {
      const i = tabs.indexOf(tab);
      if (i < 0) return;
      const view = (await read([docs[i]!]))[0]!;
      trial.returns++;
      if (docs[i]!.site) trial.sites++;
      if (view.hidden || !view.width || !view.height) trial.emptyReturns++;
      if (changed(view, i)) trial.resizedReturns++;
      if (lost(view, i)) trial.lostScroll++;
    },
  };
}
