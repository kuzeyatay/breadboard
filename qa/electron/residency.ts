import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ElectronApplication, Page } from "playwright";
import { setTimeout as wait } from "node:timers/promises";
import type { TabsCommand, TabsState } from "../../desktop/src/shared/ipc-contract";

type Bridge = {
  tabs(command: TabsCommand): Promise<boolean>;
  getTabsState(): Promise<TabsState>;
  onTabsState(listener: (state: TabsState) => void): () => void;
  setBrowserNavigation(enabled: boolean): Promise<boolean>;
};
type Host = typeof globalThis & { breadboardDesktop: Bridge };
export type Destination = { role: "garden" | "pdf" | "terminal" | "plan" | "settings" | "site"; url: string };
export type Visit = Destination & { id: number; kept: boolean; document: { contents: number; origin: number } };

// The only web origin is an ephemeral loopback server. Do not mix in real
// browsing history, remote response times, third-party scripts or logins.
export async function localSites() {
  let requests = 0;
  const server = createServer((request, response) => {
    const index = /^\/site\/(\d{1,2})$/.exec(request.url ?? "")?.[1];
    if (!index) return response.writeHead(404).end();
    requests++;
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    response.end(`<!doctype html><title>Local page ${index}</title><article>
      <button onclick="this.textContent=this.textContent==='Select'?'Selected':'Select'">Select</button>
      ${"<p>Sample text for the reading workload.</p>".repeat(128)}</article>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return { origin: "http://127.0.0.1:" + address.port, requests: () => requests, close() {
    server.close();
    server.closeAllConnections();
  } };
}

// Only the generated local sites have this button. A selector match in
// usable() does not prove that the selected document can accept input.
export async function clickLocalSite(app: ElectronApplication, tab: Visit, origin: string) {
  const expected = new URL(tab.url);
  assert(tab.role === "site" && expected.origin === origin && expected.hostname === "127.0.0.1" &&
    expected.protocol === "http:" && !expected.username && !expected.password &&
    /^\/site\/\d{1,2}$/.test(expected.pathname) && !expected.search && !expected.hash);
  return app.evaluate(async ({ webContents }, { url, document: identity }) => {
    const page = webContents.fromId(identity.contents);
    if (!page || page.isDestroyed() || page.getURL() !== url || page.isLoadingMainFrame()) {
      throw Error("The generated website was replaced before input");
    }
    const hit = await page.executeJavaScript(`(() => {
      const button = document.querySelector("article button");
      if (document.hidden || !button || button.disabled) return null;
      // Back can restore a previously clicked document from the browser cache.
      // Verify a fresh transition in either direction, never just the end state.
      const before = button.textContent;
      if (before !== "Select" && before !== "Selected") return null;
      const expected = before === "Select" ? "Selected" : "Select";
      const box = button.getBoundingClientRect();
      const x = Math.round(box.left + box.width / 2), y = Math.round(box.top + box.height / 2);
      if (document.elementFromPoint(x, y) !== button) return null;
      window.__qaLocalClick = new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), 1500);
        button.addEventListener("click", event => {
          clearTimeout(timer);
          resolve(event.isTrusted && document.activeElement === button && button.textContent === expected);
        }, { once: true });
      });
      return { x, y, origin: performance.timeOrigin };
    })()`);
    if (!hit || hit.origin !== identity.origin || page.getURL() !== url) {
      throw Error("The expected site button was unavailable on first input");
    }
    for (const type of ["mouseDown", "mouseUp"]) {
      page.sendInputEvent({ type, x: hit.x, y: hit.y, button: "left", clickCount: 1 });
    }
    const clicked = await page.executeJavaScript(`(async () => {
      const result = await window.__qaLocalClick;
      delete window.__qaLocalClick;
      return result === true;
    })()`);
    return clicked === true && page.getURL() === url;
  }, { url: tab.url, document: tab.document });
}

export async function attachPdf(page: Page, index: number, bytes: Buffer) {
  return page.evaluate(async ({ index, data }) => {
    const response = await fetch("/api/chat-attachments/documents", {
      method: "POST",
      body: Uint8Array.from(atob(data), c => c.charCodeAt(0)),
      headers: { "content-type": "application/pdf", "x-document-filename": "local-" + index + ".pdf",
        "x-document-store-only": "true" },
    });
    if (!response.ok) throw Error("Local PDF fixture upload failed with HTTP " + response.status);
    const { blobId } = await response.json();
    if (typeof blobId !== "string" || !blobId) throw Error("Missing QA attachment");
    return location.origin + "/attachments/" + encodeURIComponent(blobId) + "/pdf?name=local-" + index + ".pdf";
  }, { index, data: bytes.toString("base64") });
}

export async function initialTab(page: Page) {
  return page.evaluate(async () => {
    const api = (globalThis as Host).breadboardDesktop;
    if (!(await api.getTabsState()).enabled) await api.setBrowserNavigation(true);
    const state = await api.getTabsState();
    if (!state.enabled || state.tabs.length !== 1 || !state.selfId || state.selfId !== state.activeId) {
      throw Error("Expected one active QA home tab");
    }
    return state.selfId;
  });
}

// Drive the real tab-menu callback and read the resulting checkbox twice.
// The native popup is intercepted only in this isolated Playwright process.
export async function keepLoaded(app: ElectronApplication, page: Page, id: number) {
  for (const expected of [false, true]) {
    const result = await app.evaluateHandle(({ Menu }) => {
      const original = Menu.prototype.popup;
      const probe = { checked: null as boolean | null, restore: () => { Menu.prototype.popup = original; } };
      Menu.prototype.popup = function (options?: { callback?: () => void }) {
        const item = this.getMenuItemById("keep-loaded");
        if (!item) return original.call(this, options);
        probe.checked = item.checked;
        if (!item.checked) item.click();
        options?.callback?.();
      };
      return probe;
    });
    try {
      assert(await page.evaluate(id => (globalThis as Host).breadboardDesktop.tabs(
        { type: "tab-menu", id, x: 1, y: 1 }), id));
      assert.equal(await result.evaluate(probe => probe.checked), expected);
    } finally {
      await result.evaluate(probe => probe.restore());
      await result.dispose();
    }
  }
}

// Presentation is the shell's acknowledgement. Measure DOM usability and
// real input separately. This metric cannot substitute for display pixels.
export async function present(page: Page, command: TabsCommand, count: number) {
  return page.evaluate(async ({ command, count }) => {
    const api = (globalThis as Host).breadboardDesktop;
    const began = performance.now();
    let unsubscribe = () => {};
    let deadline: number | undefined;
    try {
      return await new Promise<{ id: number; ms: number }>((resolve, reject) => {
        deadline = window.setTimeout(() => reject(Error("Tab presentation timed out")), 45_000);
        let sent = false;
        let accepted = false;
        let presented: { id: number; ms: number } | undefined;
        const check = (state: TabsState) => {
          // onTabsState can synchronously replay the pre-command state. An
          // unchanged count alone cannot identify a split or an ungroup.
          if (!sent) return;
          const id = state.activeId;
          if (!id || state.tabs.length !== count || (command.type === "activate" && id !== command.id)) return;
          if (state.presentationStatus === "failed") return reject(Error("Tab presentation failed"));
          if (command.type === "split-tabs") {
            const group = state.tabs.find(tab => tab.id === command.id)?.groupId;
            if (!group || !state.groups?.some(item => item.id === group && item.split) ||
                !state.tabs.some(tab => tab.id === command.targetId && tab.groupId === group)) return;
          }
          if (command.type === "group-action" && command.action === "ungroup" &&
              (state.groups?.some(item => item.id === command.groupId) ||
               state.tabs.some(tab => tab.groupId === command.groupId))) return;
          if (id === state.presentedId && !state.navigationPending && state.presentationStatus !== "pending") {
            presented ??= { id, ms: Math.round((performance.now() - began) * 10) / 10 };
            if (accepted) resolve(presented);
          }
        };
        unsubscribe = api.onTabsState(check);
        sent = true;
        api.tabs(command).then(ok => {
          if (!ok) throw Error("Tab command rejected");
          accepted = true;
          if (presented) resolve(presented);
          else return api.getTabsState().then(check);
        }).catch(reject);
      });
    } finally {
      window.clearTimeout(deadline);
      unsubscribe();
    }
  }, { command, count });
}

export async function usable(app: ElectronApplication, target: Destination) {
  for (const end = Date.now() + 45_000; Date.now() < end; await wait(50)) {
    const id = await app.evaluate(async ({ webContents }, { url, role }) => {
      const expected = new URL(url);
      for (const contents of webContents.getAllWebContents()) {
        if (contents.isDestroyed() || contents.isLoadingMainFrame()) continue;
        const actual = URL.parse(contents.getURL());
        if (!actual || actual.origin !== expected.origin || actual.pathname !== expected.pathname) continue;
        if (role === "terminal" && actual.searchParams.get("fixture") !== expected.searchParams.get("fixture")) continue;
        const selector = {
          garden: 'textarea[aria-label="Ask anything."],textarea[placeholder="Ask anything."]', pdf: '.page[data-page-number="1"] canvas',
          site: "article button", terminal: "canvas", settings: "button", plan: "button",
        }[role];
        const origin = await contents.executeJavaScript(`(() => {
          const current = document.querySelector('[data-qa-workspace="current"]') || document;
          const element = current.querySelector(${JSON.stringify(selector)});
          if (!element || (element instanceof HTMLCanvasElement && !element.width) ||
              document.querySelector("nextjs-portal[data-error]")) return 0;
          if (element instanceof HTMLTextAreaElement) {
            const props = element[Object.keys(element).find(key => key.startsWith("__reactProps$"))];
            if (document.hidden || element.disabled || element.readOnly ||
                typeof props?.onChange !== "function" || typeof props?.onKeyDown !== "function") return 0;
          }
          return performance.timeOrigin;
        })()`).catch(() => false);
        if (Number.isFinite(origin) && origin > 0) return { contents: contents.id, origin: Number(origin) };
      }
      return 0;
    }, { role: target.role, url: target.url });
    if (id) return id;
  }
  throw Error("Usable content timed out for " + target.role);
}

// Collect only synthetic document state, after the deadline. Never change
// focus, navigate, unhide a guest or expose a URL, title or document body.
export async function inspectFailedReturn(app: ElectronApplication, controller: Page, tab: Visit) {
  const shell = await controller.evaluate(async id => {
    const state = await (globalThis as Host).breadboardDesktop.getTabsState();
    return { selected: state.activeId === id, presented: state.presentedId === id,
      visible: state.visibleId === id || !!state.visibleIds?.includes(id),
      pending: !!state.navigationPending, focused: !!state.windowFocused };
  }, tab.id).catch(() => null);
  const guests = await app.evaluate(async ({ webContents, BrowserWindow }, { url, original }) => {
    const expected = new URL(url);
    const matches = [];
    for (const guest of webContents.getAllWebContents()) {
      if (guest.isDestroyed()) continue;
      const current = URL.parse(guest.getURL());
      if (!current || current.origin !== expected.origin || current.pathname !== expected.pathname) continue;
      const status = { sameContents: guest.id === original, loading: guest.isLoadingMainFrame(),
        crashed: guest.isCrashed(), focused: guest.isFocused() };
      const dom = status.crashed ? null : await Promise.race([
        guest.executeJavaScript(`(() => {
          const el = document.querySelector('textarea[aria-label="Ask anything."],textarea[placeholder="Ask anything."]');
          const props = el && el[Object.keys(el).find(k => k.startsWith("__reactProps$"))];
          return { hidden: document.hidden, complete: document.readyState === 'complete',
            error: !!document.querySelector("nextjs-portal[data-error]"), composer: !!el,
            disabled: !!el?.disabled, readOnly: !!el?.readOnly, onChange: typeof props?.onChange === "function",
            onKeyDown: typeof props?.onKeyDown === "function" };
        })()`).catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), 1500)),
      ]);
      matches.push({ ...status, dom });
    }
    return { matches, windows: BrowserWindow.getAllWindows().map((w: {
      isVisible(): boolean; isMinimized(): boolean; isFocused(): boolean;
    }) => ({
      visible: w.isVisible(), minimized: w.isMinimized(), focused: w.isFocused(),
    })) };
  }, { url: tab.url, original: tab.document.contents }).catch(() => null);
  return { shell, guests };
}

// Inspect the actual compositor host, without reading any guest content.
// The first native tab and warm spares are deliberately excluded.
export async function inspectGardenSurfaces(app: ElectronApplication, visits: Visit[]) {
  const ids = visits.filter(tab => tab.role === "garden").map(tab => tab.document.contents);
  return app.evaluate(async ({ webContents }, ids) => {
    for (const host of webContents.getAllWebContents()) {
      if (host.isDestroyed()) continue;
      const location = URL.parse(host.getURL());
      if (location?.protocol !== "file:" || !location.pathname.endsWith("/window-shell/index.html")) continue;
      const result = await host.executeJavaScript(`(() => {
        const ids = new Set(${JSON.stringify(ids)});
        const counts = { bound: 0, hidden: 0, inert: 0, shown: 0, targetable: 0 };
        for (const el of document.querySelectorAll("webview.bb-surface")) {
          let id;
          try { id = el.getWebContentsId(); } catch { continue; }
          if (!ids.has(id)) continue;
          counts.bound++;
          if (el.style.visibility === "hidden") counts.hidden++;
          if (el.hasAttribute("inert")) counts.inert++;
          if (el.style.visibility === "visible") counts.shown++;
          if (el.style.pointerEvents === "auto") counts.targetable++;
        }
        return counts;
      })()`);
      if (result.bound) return result;
    }
    throw Error("No Garden guest in the unified shell");
  }, ids) as Promise<{ bound: number; hidden: number; inert: number; shown: number; targetable: number }>;
}

export function shellForGuests(app: ElectronApplication, ids: number[]) {
  return app.evaluate(async ({ webContents }, ids) => {
    for (const host of webContents.getAllWebContents()) {
      const url = !host.isDestroyed() && URL.parse(host.getURL());
      if (!url || url.protocol !== "file:" || !url.pathname.endsWith("/window-shell/index.html")) continue;
      const found = await host.executeJavaScript(`(() => {
        const ids = new Set(${JSON.stringify(ids)});
        for (const el of document.querySelectorAll("webview.bb-surface")) {
          try { ids.delete(el.getWebContentsId()); } catch {}
        }
        return ids.size === 0;
      })()`);
      if (found) return host.id;
    }
    throw Error("Missing pixel probe shell");
  }, ids);
}

// Run after the final memory sample. Readback itself allocates GPU resources.
// Only touch two disposable, local QA Gardens. A guest's capture alone can
// succeed while the shell still displays the old guest.
export async function probeGardenPixels(app: ElectronApplication, page: Page, tabs: Visit[], count: number,
  selectWorkspace?: (tab: Visit) => Promise<unknown>) {
  assert(tabs.length === 2 && tabs[0]!.url !== tabs[1]!.url &&
    (selectWorkspace || tabs[0]!.document.contents !== tabs[1]!.document.contents));
  const ids = tabs.map(tab => {
    const url = new URL(tab.url);
    assert(tab.role === "garden" && url.origin === new URL(page.url()).origin &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    return tab.document.contents;
  });
  const colors = [[248, 28, 132], [12, 222, 84]];
  for (const [i, tab] of tabs.entries()) {
    if (selectWorkspace) await selectWorkspace(tab);
    await app.evaluate(async ({ webContents }, { id, color, url, bound, epoch }) => {
      const guest = webContents.fromId(id);
      const current = guest && URL.parse(guest.getURL());
      const expected = new URL(url);
      // Selecting the seeded chat updates history in place. Permit only
      // that numeric parameter, on the very same local Garden document.
      if (current && !bound && !expected.searchParams.has("chat") &&
          current.searchParams.getAll("chat").length === 1 && /^\d+$/.test(current.searchParams.get("chat")!)) {
        current.searchParams.delete("chat");
      }
      if (!guest || !current || current.href !== expected.href) throw Error("Unexpected Garden in pixel probe");
      await guest.executeJavaScript(`(() => {
        if (!${bound} && performance.timeOrigin !== ${epoch}) throw Error("Garden reloaded during pixel probe");
        const container = ${bound} ? document.querySelector('[data-qa-workspace="current"]') : document.body;
        if (!container || container.inert || container.querySelector("[data-qa-color]")) throw Error("Unexpected pixel target");
        const marker = document.createElement('div');
        marker.setAttribute("aria-hidden", "true");
        marker.dataset.qaColor = "1";
        marker.style.cssText = "position:fixed;left:36%;top:36%;width:28%;height:28%;z-index:2147483647;pointer-events:none;background:rgb(${color.join(",")})!important";
        container.append(marker);
      })()`);
    }, { id: ids[i]!, color: colors[i]!, url: tab.url, bound: !!selectWorkspace, epoch: tab.document.origin });
  }
  const hostId = await shellForGuests(app, ids);
  const rows = [];
  for (let i = 0; i <= 20; i++) {
    const index = i % 2, tab = tabs[index]!;
    const start = performance.now();
    if (selectWorkspace) await selectWorkspace(tab);
    else await present(page, { type: "activate", id: tab.id }, count);
    const result = await app.evaluate(async ({ webContents }, { hostId, colors, index, id }) => {
      const host = webContents.fromId(hostId);
      if (!host) throw Error("Shell closed");
      const rect = await host.executeJavaScript(`(() => {
        for (const el of document.querySelectorAll("webview.bb-surface")) {
          try {
            if (el.getWebContentsId() !== ${id}) continue;
            const r = el.getBoundingClientRect();
            if (r.width && r.height) return { x: Math.floor(r.x + r.width / 2), y: Math.floor(r.y + r.height / 2), width: 1, height: 1 };
          } catch {}
        }
      })()`);
      if (!rect) throw Error("Missing Garden bounds");
      let outgoing = 0, other = 0;
      let lastPixel: Buffer | undefined;
      for (const end = Date.now() + 2000; Date.now() < end;) {
        const buffer = (await host.capturePage(rect)).toBitmap();
        lastPixel = buffer;
        const match = (color: number[]) => buffer.length >= 4 &&
          color.every((c, channel) => Math.abs(buffer[2 - channel]! - c) <= 16);
        if (match(colors[index]!)) return { outgoing, other };
        if (match(colors[1 - index]!)) outgoing++;
        else other++;
      }
      // Diagnose only after the deadline. A stale outgoing frame, a hidden
      // guest and an unexpected color are different presentation failures.
      const state = await webContents.fromId(id)?.executeJavaScript(`(() => {
        const marker = document.querySelector("[data-qa-color]");
        const style = marker && getComputedStyle(marker);
        const box = marker?.getBoundingClientRect();
        return { hidden: document.hidden, color: style?.backgroundColor, opacity: style?.opacity,
          visibility: style?.visibility, size: box && [box.width, box.height] };
      })()`).catch(() => undefined);
      throw Error("No matching composited marker in 2 seconds " + JSON.stringify({
        index, outgoing, other, lastBGRA: lastPixel && [...lastPixel.subarray(0, 4)], state,
      }));
    }, { hostId, colors, index, id: ids[index] });
    const pixelMs = Math.round((performance.now() - start) * 10) / 10;
    assert(await focusComposer(app, tab), "First click after composited frame failed");
    if (i) rows.push({ ...result, pixelMs, clickMs: Math.round((performance.now() - start) * 10) / 10 });
    await wait(250);
  }
  return rows;
}

export async function processRoles(app: ElectronApplication, origin: string, sites: string, inspectPartitions = false, inspectSpares = false) {
  return app.evaluate(({ app, webContents, session }, { origin, sites, inspectPartitions, inspectSpares }) => {
    const roles = [];
    // The test launches only local websites in the ordinary browser
    // partition. Its unclaimed webview is not an application renderer.
    const browser = inspectPartitions ? session.fromPartition("persist:breadboard-browser") : null;
    for (const contents of webContents.getAllWebContents()) {
      if (contents.isDestroyed()) continue;
      const url = URL.parse(contents.getURL());
      const route = url?.pathname.split("/")[1];
      const inBrowser = !!browser && contents.session === browser;
      if (inspectPartitions && ((url?.origin === sites && !inBrowser) || (url?.origin === origin && inBrowser))) {
        throw Error("A destination used the wrong partition");
      }
      const owner = (inBrowser || inspectSpares) && url?.href === "about:blank" && contents.getType() === "webview"
        ? contents.hostWebContents : null;
      const host = owner && !owner.isDestroyed() && owner.session !== browser ? URL.parse(owner.getURL()) : null;
      const spare = host?.protocol === "file:" && host.pathname.endsWith("/window-shell/index.html");
      const role = spare ? (inBrowser ? "browser-blank" : "app-blank") : url?.origin === sites ? "site" : url?.origin !== origin ? "shell-or-spare"
        : route === "attachments" ? "pdf" : route === "gardens" ? "garden"
        : route === "new-tab" || route === "terminal" ? (url.searchParams.has("fixture") ? "terminal" : "prepared-home")
        : route && ["plan", "settings", "browser", "voice", "dictation", "notification-overlay"].includes(route)
          ? route : "helper";
      roles.push({ pid: contents.getOSProcessId(), role });
    }
    const rendererPids: number[] = [], gpuPids: number[] = [];
    const creation: Record<number, number> = {};
    for (const metric of app.getAppMetrics()) {
      creation[metric.pid] = metric.creationTime;
      if (metric.type === "Tab" || metric.type === "Renderer") rendererPids.push(metric.pid);
      if (metric.type === "GPU") gpuPids.push(metric.pid);
      if (!roles.some(r => r.pid === metric.pid)) {
        roles.push({ pid: metric.pid, role: metric.type === "GPU" ? "gpu" : "electron-" + metric.type });
      }
    }
    return { roles, creation, rendererPids: rendererPids.sort((a, b) => a - b), gpuPids: gpuPids.sort((a, b) => a - b) };
  }, { origin, sites, inspectPartitions, inspectSpares });
}

// Only the synthetic Garden composers are eligible. Targeting the guest
// directly checks real event handling without moving the system pointer.
// The physical strip and compositor still have their own separate tests.
export type ComposerTiming = { locateMs: number; inputMs: number };
export async function focusComposer(app: ElectronApplication, tab: Visit,
  frame?: { index: number; epoch: number; hostUrl: string }, timing?: ComposerTiming[]) {
  assert.equal(tab.role, "garden");
  if (frame) assert(Number.isInteger(frame.index) && frame.index > 0 && frame.index < 8 &&
    Number.isFinite(frame.epoch) && new URL(frame.hostUrl).origin === new URL(tab.url).origin);
  const result = await app.evaluate(async ({ webContents }, { url, document: identity, frame, timed }) => {
    const started = timed ? performance.now() : 0;
    const page = webContents.fromId(identity.contents);
    const expected = new URL(frame?.hostUrl ?? url);
    const actual = page && URL.parse(page.getURL());
    // The workspace can select its local chat using history.replaceState.
    // A changed document, owner origin or Garden slug is never accepted.
    if (!page || !actual || actual.origin !== expected.origin || actual.pathname !== expected.pathname) {
      throw Error("The expected Garden was replaced");
    }
    const child = frame ? { index: frame.index, epoch: frame.epoch, path: new URL(url).pathname } : null;
    const point = await page.executeJavaScript(`(child => {
      const frame = child && document.getElementById("qa-workspace-" + child.index);
      if (child && (!frame || frame.inert || frame.contentWindow.location.pathname !== child.path ||
          frame.contentWindow.performance.timeOrigin !== child.epoch)) return null;
      const target = frame ? frame.contentDocument : document;
      const active = target.querySelector('[data-qa-workspace="current"]') || target;
      const box = active.querySelector('textarea[aria-label="Ask anything."],textarea[placeholder="Ask anything."]');
      if (document.hidden || target.hidden || !box || box.disabled || box.readOnly) return null;
      const rect = box.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      if (target.elementFromPoint(x, y) !== box || (frame && document.elementFromPoint(x, y) !== frame)) return null;
      window.__qaClick = false;
      box.addEventListener("click", event => {
        window.__qaClick = event.isTrusted && target.activeElement === box && (!frame || document.activeElement === frame);
      }, { once: true });
      return { x, y, origin: performance.timeOrigin };
    })(${JSON.stringify(child)})`);
    if (!point || point.origin !== identity.origin) throw Error("Garden composer unavailable on first input");
    const located = timed ? performance.now() : 0;
    for (const type of ["mouseDown", "mouseUp"]) {
      page.sendInputEvent({ type, x: point.x, y: point.y, button: "left", clickCount: 1 });
    }
    const focused = page.executeJavaScript(`new Promise(resolve => {
      const stop = performance.now() + 1500;
      function check() {
        if (window.__qaClick || performance.now() > stop) return resolve(window.__qaClick);
        setTimeout(check, 4);
      }
      check();
    })`);
    if (!timed) return focused;
    const ok = await focused;
    return { ok, locateMs: located - started, inputMs: performance.now() - located };
  }, { url: tab.url, document: tab.document, frame, timed: !!timing });
  if (!timing) return result === true;
  timing.push({ locateMs: result.locateMs, inputMs: result.inputMs });
  return result.ok === true;
}

// Exercise the real composer with a trusted character, without sending a
// message. The idle-return drill leaves one "x" as an unsent draft. Verify
// the exact value before and after each press, including the paired erase.
export async function checkComposerKey(app: ElectronApplication, tab: Visit, erase: boolean, draft: "" | "x" = "") {
  assert.equal(tab.role, "garden");
  return app.evaluate(async ({ webContents }, { url, document: identity, erase, draft }) => {
    const target = webContents.fromId(identity.contents);
    const expected = new URL(url);
    const actual = target && URL.parse(target.getURL());
    if (!target || !actual || actual.origin !== expected.origin || actual.pathname !== expected.pathname) {
      throw Error("Unexpected Garden before key input");
    }
    const armed = await target.executeJavaScript(`(() => {
      const box = document.querySelector('textarea[aria-label="Ask anything."],textarea[placeholder="Ask anything."]');
      if (document.hidden || document.activeElement !== box || box.disabled || box.readOnly ||
          box.value !== ${JSON.stringify(erase ? draft + "x" : draft)}) return 0;
      window.__qaInput = false;
      box.addEventListener("input", event => {
        window.__qaInput = event.isTrusted && event.target === box;
      }, { once: true });
      return performance.timeOrigin;
    })()`);
    if (armed !== identity.origin) throw Error("Garden composer changed during rapid switch");
    const keyCode = erase ? "Backspace" : "x";
    target.sendInputEvent({ type: "keyDown", keyCode });
    if (!erase) target.sendInputEvent({ type: "char", keyCode });
    target.sendInputEvent({ type: "keyUp", keyCode });
    return target.executeJavaScript(`new Promise(resolve => {
      const stop = performance.now() + 1500;
      function check() {
        const box = document.querySelector('textarea[aria-label="Ask anything."],textarea[placeholder="Ask anything."]');
        if (document.hidden || !box || document.activeElement !== box) return resolve(false);
        if (window.__qaInput && box.value === ${JSON.stringify(erase ? draft : draft + "x")}) return resolve(true);
        if (performance.now() > stop) return resolve(false);
        setTimeout(check, 4);
      }
      check();
    })`);
  }, { url: tab.url, document: tab.document, erase, draft });
}

export async function rapidReturn(app: ElectronApplication, page: Page, a: Visit, b: Visit, count: number) {
  assert(a.id !== b.id && a.role === "garden" && b.role === "garden");
  await present(page, { type: "activate", id: a.id }, count);
  const pending = await page.evaluate(async id => {
    const api = (globalThis as Host).breadboardDesktop;
    if (!await api.tabs({ type: "activate", id })) throw Error("Intermediate selection rejected");
    const state = await api.getTabsState();
    if (state.activeId !== id) throw Error("Intermediate tab was never selected");
    return state.presentedId !== id || !!state.navigationPending || state.presentationStatus === "pending";
  }, b.id);
  const start = performance.now();
  await present(page, { type: "activate", id: a.id }, count);
  assert(await focusComposer(app, a), "First click failed on rapid return");
  assert(await checkComposerKey(app, a, false), "First character lost on rapid return");
  const inputMs = Math.round((performance.now() - start) * 10) / 10;
  await wait(250);
  const selected = await page.evaluate(async () => {
    const s = await (globalThis as Host).breadboardDesktop.getTabsState();
    return s.activeId === s.presentedId && !s.navigationPending ? s.activeId : null;
  });
  assert.equal(selected, a.id, "Stale activation superseded the selected Garden");
  assert(await checkComposerKey(app, a, true), "Typed character lost or failed to clear");
  return { pending, inputMs };
}

// Only report potential eligibility blockers on a synthetic, inactive Garden.
// The manager remains the sole authority on whether a tab can be unloaded.
export async function inspectIdleGarden(app: ElectronApplication, page: Page, tab: Visit) {
  assert.equal(tab.role, "garden");
  const strip = await page.evaluate(async id => {
    const state = await (globalThis as Host).breadboardDesktop.getTabsState();
    const match = state.tabs.find(t => t.id === id);
    if (!match || state.activeId === id) throw Error("Expected an inactive Garden");
    return { loading: match.loading, pageLoading: !!match.pageLoading, learning: !!match.learnActive };
  }, tab.id);
  const guest = await app.evaluate(async ({ webContents }, identity) => {
    const contents = webContents.fromId(identity.contents);
    if (!contents) return { unloaded: true };
    const flags = await contents.executeJavaScript(`(() => {
      const inputs = Array.from(document.querySelectorAll("input,textarea"));
      return {
        hidden: document.hidden,
        keepalive: !!document.querySelector('dialog[open],[data-tab-keepalive="true"]'),
        textChange: inputs.some(el => !["hidden","submit","button","image","reset","file","radio","checkbox","range","color"].includes(el.type) && el.value !== el.defaultValue),
        checkboxChange: inputs.some(el => ["checkbox","radio"].includes(el.type) && el.checked !== el.defaultChecked),
        richText: Array.from(document.querySelectorAll("[contenteditable]")).some(el =>
          el.isContentEditable && !!el.textContent.trim()),
        selectChange: Array.from(document.querySelectorAll("select")).some(el => {
          const options = Array.from(el.options);
          if (!el.multiple && !options.some(o => o.defaultSelected))
            return el.selectedIndex !== options.findIndex(o => !o.disabled);
          return options.some(o => o.defaultSelected !== o.selected);
        })
      };
    })()`);
    return { ...flags, captured: contents.isBeingCaptured(), devtools: contents.isDevToolsOpened(),
      audible: contents.isCurrentlyAudible(), mainFrameLoading: contents.isLoadingMainFrame() };
  }, tab.document);
  return { ...strip, ...guest };
}

// Playwright's Electron launcher enables synthetic focus on every page.
// Chromium counts this as a capture until the *same* protocol session stops
// emulation. A new CDP session cannot release a different session's handle.
// The tab event comparison also releases synthetic focus on protected local
// fixtures so their background rendering follows ordinary window visibility.
// Do not change Electron's capture state or the manager's protection checks.
export async function releaseFixtureFocus(app: ElectronApplication, controller: Page, tab: Visit,
  scope: "idle" | "all-background" | "inactive-controller" = "idle") {
  assert(scope === "all-background" || (!tab.kept && tab.role !== "terminal"));
  if (scope === "inactive-controller") assert.equal(tab.role, "garden");
  const url = new URL(tab.url);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Local fixtures only");
  if (tab.role === "terminal") {
    assert(url.pathname === "/terminal" && ["1", "2"].includes(url.searchParams.get("fixture") ?? ""));
  }
  const inspect = async () => {
    if (tab.role === "garden") return inspectIdleGarden(app, controller, tab);
    return app.evaluate(({ webContents }, { url, id, terminal }) => {
      const contents = webContents.fromId(id);
      const expected = new URL(url);
      const actual = contents && URL.parse(contents.getURL());
      if (!contents || !actual || actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
          (terminal && actual.searchParams.get("fixture") !== expected.searchParams.get("fixture")))
        throw Error("Unexpected background document");
      return { captured: contents.isBeingCaptured() };
    }, { id: tab.document.contents, url: tab.url, terminal: tab.role === "terminal" });
  };
  const before = await inspect();
  assert.equal(typeof before.captured, "boolean");
  if (!before.captured) return { before, after: before, changed: false };
  const matches = app.context().pages().filter(p => {
    const current = URL.parse(p.url());
    return current?.origin === url.origin && current.pathname === url.pathname &&
      (tab.role !== "terminal" || current.searchParams.get("fixture") === url.searchParams.get("fixture"));
  });
  assert.equal(matches.length, 1, "Expected one Playwright session for the background document");
  const candidate = matches[0]!;
  assert((candidate === controller) === (scope === "inactive-controller") && !candidate.isClosed());
  assert.equal(await candidate.evaluate(() => performance.timeOrigin), tab.document.origin);
  type Driver = {
    _connection?: { toImpl?: (p: Page) => {
      delegate?: { _mainFrameSession?: { _client?: {
        send(command: "Emulation.setFocusEmulationEnabled", params: { enabled: false }): Promise<unknown>;
      } } };
    } };
  };
  const client = (candidate as Page & Driver)._connection?.toImpl?.(candidate)?.delegate?._mainFrameSession?._client;
  assert(client?.send, "Unsupported Playwright focus adapter");
  await client.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  const after = await inspect();
  assert.equal(after.captured, false, "A capture is still active, leave the document protected");
  return { before, after, changed: true };
}
