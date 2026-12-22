import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { ElectronApplication, Page } from "playwright";
import { present, probeGardenPixels, shellForGuests, type Visit } from "./residency";

// Separate from resource measurements. A component fixture or guest-only
// screenshot omits the native caption, split bounds and composited surfaces.
// Only read the launched QA window, never a desktop or monitor capture.
export async function captureSessionViews(
  app: ElectronApplication, page: Page, visits: Visit[], folder: string,
  select: (tab: Visit) => Promise<unknown>, jumpPdf: (app: ElectronApplication, tab: Visit) => Promise<void>,
  development = false,
) {
  const gardens = visits.filter(tab => tab.role === "garden").slice(0, 2);
  assert.equal(gardens.length, 2);
  const [first, second] = gardens as [Visit, Visit];
  const terminal = visits.find(tab => tab.role === "terminal")!;
  const pdf = visits.find(tab => tab.role === "pdf")!;
  const sites = visits.filter(tab => tab.role === "site");
  const frames: Array<{ file: string; size: { width: number; height: number }; scale: number; contentSize: number[]; sha256: string }> = [];
  await select(first);
  const hostId = await shellForGuests(app, gardens.map(tab => tab.document.contents));
  async function frame(name: string, ...visible: Visit[]) {
    const expected = visible.map(tab => tab.document.contents);
    const { image, size, scale, contentSize } = await app.evaluate(async ({ app, screen, webContents }, { id, expected, development }) => {
      const host = webContents.fromId(id);
      const win = host?.getOwnerBrowserWindow();
      const correctMode = development ? process.argv.includes("--breadboard-dev") && process.argv.includes("--breadboard-qa") &&
        process.env.BREADBOARD_QA_MODE === "1" : app.isPackaged && !process.argv.includes("--breadboard-dev");
      if (!correctMode || !host || !win?.isVisible() || win.isMinimized() ||
          !new URL(host.getURL()).pathname.endsWith("/window-shell/index.html")) {
        throw Error("The isolated Breadboard shell must be visible");
      }
      // The BrowserWindow's base page and the full-size WindowShell are
      // separate WebContents. Only the latter composites the visible guests.
      const shown = await host.executeJavaScript(`(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const ids = new Set(${JSON.stringify(expected)});
        for (const el of document.querySelectorAll("webview.bb-surface")) {
          if (getComputedStyle(el).visibility !== "visible") continue;
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.right <= 0 ||
              r.left >= innerWidth || r.top >= innerHeight) continue;
          try { ids.delete(el.getWebContentsId()); } catch {}
        }
        return ids.size === 0;
      })()`);
      if (!shown) throw Error("Requested content is outside the visible Breadboard shell");
      const capture = await host.capturePage();
      if (capture.isEmpty()) throw Error("Empty window capture");
      return { image: capture.toPNG().toString("base64"), size: capture.getSize(), contentSize: win.getContentSize(),
        scale: screen.getDisplayMatching(win.getBounds()).scaleFactor };
    }, { id: hostId, expected, development });
    const bytes = Buffer.from(image, "base64");
    const file = name + ".png";
    writeFileSync(join(folder, file), bytes, { flag: "wx" });
    frames.push({ file, size, scale, contentSize, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  await frame("garden", first);
  await select(terminal);
  const home = await app.evaluate(async ({ webContents }, { id, url }) => {
    const guest = webContents.fromId(id);
    if (!guest || guest.getURL() !== url || new URL(url).pathname !== "/terminal") throw Error("Wrong Terminal");
    return guest.executeJavaScript(`new Promise((resolve, reject) => {
      const stop = performance.now() + 20000;
      async function ready() {
        const surface = document.querySelector('[data-dashboard-page][data-combined-home="true"][data-wallpaper-ready="true"]');
        const search = surface?.querySelector('input[aria-label="Search all of Breadboard"]');
        const dock = document.querySelector('[data-terminal-dock]');
        if (surface && search?.getClientRects().length && dock?.getClientRects().length && !document.hidden &&
            !surface.querySelector('h1[data-animating="true"]') && document.styleSheets.length) {
          await document.fonts.ready;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          return resolve({ theme: document.documentElement.dataset.theme, fonts: document.fonts.size,
            reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, width: innerWidth, height: innerHeight });
        }
        if (performance.now() > stop) return reject(Error("Combined home did not become visible"));
        setTimeout(ready, 50);
      }
      ready();
    })`);
  }, { id: terminal.document.contents, url: terminal.url });
  await frame("terminal", terminal);
  await wait(300);
  await frame("terminal-motion", terminal);
  await select(pdf);
  await jumpPdf(app, pdf);
  await frame("pdf", pdf);
  await select(sites[0]!);
  await present(page, { type: "split-tabs", id: sites[1]!.id, targetId: sites[0]!.id, side: "right" }, visits.length);
  const groupId = await page.evaluate(async () => {
    const bridge = (globalThis as typeof globalThis & {
      breadboardDesktop: { getTabsState(): Promise<{ groups?: Array<{ split?: boolean; id: string }> }> };
    }).breadboardDesktop;
    return (await bridge.getTabsState()).groups?.find(group => group.split)?.id;
  });
  assert(groupId, "No split view");
  await wait(350);
  await frame("split-sites", sites[0]!, sites[1]!);
  await present(page, { type: "group-action", groupId, action: "ungroup" }, visits.length);
  await select(terminal);
  await frame("terminal-return", terminal);
  // The pixel probe adds temporary markers only after every clean capture.
  await select(first);
  await select(second);
  const pixels = await probeGardenPixels(app, page, gardens, visits.length);
  return { home, frames, pixels, purpose: "Live QA window references. Compare motion and time-dependent content separately." };
}
