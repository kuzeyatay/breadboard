import assert from "node:assert/strict";
import type { ElectronApplication } from "playwright";
import { shellForGuests, type Visit } from "./residency";

// Run last. Style an existing fixture only after the memory, return and input
// samples. Read the actual shell, since the guest can paint ahead of it.
export async function probeScrollPixels(app: ElectronApplication, tab: Visit, origin: string) {
  const url = new URL(tab.url);
  assert(tab.role === "site" && url.origin === origin && url.hostname === "127.0.0.1" &&
    /^\/site\/\d+$/.test(url.pathname));
  const hostId = await shellForGuests(app, [tab.document.contents]);
  return app.evaluate(async ({ webContents }, { hostId, tab }) => {
    const guest = webContents.fromId(tab.document.contents);
    const host = webContents.fromId(hostId);
    if (!host || !guest || guest.getURL() !== tab.url) throw Error("Missing scroll fixture");
    const rect = await host.executeJavaScript(`(() => {
      for (const el of document.querySelectorAll("webview.bb-surface")) {
        try {
          if (el.getWebContentsId() !== ${guest.id}) continue;
          const r = el.getBoundingClientRect();
          if (r.width && r.height) return {
            x: Math.floor(r.x + r.width * 0.75), y: Math.floor(r.y + r.height / 2), width: 1, height: 1
          };
        } catch {}
      }
    })()`);
    if (!rect) throw Error("Missing scroll fixture bounds");
    const colors = [[26, 120, 61], [110, 37, 137]];
    await guest.executeJavaScript(`(() => {
      const paragraphs = document.querySelectorAll("article p");
      if (paragraphs.length !== 128 || performance.timeOrigin !== ${tab.document.origin} ||
          document.hidden || innerHeight > 1600 || innerWidth < 500) throw Error("Invalid scroll fixture");
      document.body.style.margin = "0";
      document.querySelector("article button").style.position = "absolute";
      const colors = ${JSON.stringify(colors)};
      paragraphs.forEach((p, i) => {
        p.style.cssText = "height:200px;margin:0;background:rgb(" + colors[Math.floor(i/8) % 2].join(",") + ")";
      });
    })()`);
    const rows = [];
    // Each jump changes color. Two distances in both directions, 24 each.
    const path = [1, 4, 5, 8, 9, 12, 11, 8, 7, 4, 3, 0];
    let previous = 0;
    for (const band of [0, ...path, ...path, ...path, ...path]) {
      const top = band * 1600;
      const start = performance.now();
      const landed = await guest.executeJavaScript(`(() => {
        window.scrollTo({ top: ${top}, behavior: "instant" });
        return window.scrollY;
      })()`);
      if (landed !== top) throw Error("Scroll destination was clamped");
      let outgoing = 0, other = 0;
      for (;;) {
        const buffer = (await host.capturePage(rect)).toBitmap();
        const ms = performance.now() - start;
        if (ms > 2000) throw Error("Scroll marker timeout");
        const match = (color: number[]) => buffer.length >= 4 &&
          color.every((c, i) => Math.abs(buffer[2 - i]! - c) <= 16);
        if (match(colors[band % 2]!)) {
          if (band !== previous) rows.push({ delta: (band - previous) * 1600, outgoing, other,
            pixelMs: Math.round(ms * 10) / 10 });
          break;
        }
        if (match(colors[previous % 2]!)) outgoing++;
        else other++;
      }
      previous = band;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return rows;
  }, { hostId, tab });
}
