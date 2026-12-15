// Diagnostic for empty owner-only workspaces. This never registers a product
// tab backend. It compares normal guest selection against repeated client
// navigation or mounted same-owner frames in a single guest. All arms keep
// the same controller open. No real accounts or external frames participate.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { ElectronApplication, Page } from "playwright";
import { focusComposer, present, usable, type Destination, type Visit } from "./residency";

type Binding = "fresh" | "activity" | "mounted";
type Result = { target: number; ready: number; click: number; rebound?: boolean; views?: number };
export type WorkspaceRun = {
  route: boolean;
  frames?: boolean;
  recent?: boolean;
  history?: boolean;
  binding?: Binding;
  opens: Result[];
  revisits: Result[];
  alternating: Result[];
};

type Selection = {
  binding?: Binding;
  trackRetained?: boolean;
  navigate?: boolean;
  frameIndex?: number;
  prepare?: boolean;
  history?: "push" | "restore";
};

async function activate(app: ElectronApplication, tab: Visit, selection: Selection = {}) {
  // The staged Next bundle exposes its router for debugging. Use it only
  // inside the disposable fixture, on deliberate selection. Check the React
  // tree of the rendered textbox so stale content cannot satisfy the probe.
  const result = await app.evaluate(async ({ webContents }, { url, document, selection }) => {
    const guest = webContents.fromId(document.contents);
    if (!guest || guest.isDestroyed()) throw Error("Workspace was released");
    const target = new URL(url);
    const current = new URL(guest.getURL());
    if (target.origin !== current.origin || !/^\/gardens\/[^/]+$/.test(current.pathname) ||
        !/^\/gardens\/[^/]+$/.test(target.pathname)) throw Error("Unexpected Garden route");
    const args = JSON.stringify({ path: target.pathname, origin: document.origin, ...selection });
    return guest.executeJavaScript(`(async ({ path, origin, navigate, frameIndex, prepare, history: action, binding, trackRetained }) => {
      if (performance.timeOrigin !== origin) throw Error("Workspace document changed");
      let child = null;
      let allowed = null;
      if (frameIndex !== undefined || action) {
        // Check the current owner's private list before revealing a cached
        // workspace. No prefetch, speculative navigation or stored credentials.
        const response = await fetch("/api/clusters", {
          cache: "no-store", mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) throw Error("Workspace access unavailable");
        allowed = (await response.json()).clusters.find(c => c.slug === decodeURIComponent(path.slice(9)));
        if (!allowed?.isOwner || allowed.visibility !== "private") throw Error("Workspace access changed");
      }
      if (frameIndex !== undefined) {
        if (frameIndex > 0) {
          child = document.getElementById("qa-workspace-" + frameIndex);
          if (!child) {
            child = document.createElement("iframe");
            child.id = "qa-workspace-" + frameIndex;
            child.dataset.qaWorkspace = "1";
            child.style.cssText = "position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;border:0;visibility:hidden";
            child.src = path;
            document.body.appendChild(child);
          } else if (child.contentWindow.location.pathname !== path) throw Error("Wrong cached frame");
        }
        for (const frame of document.querySelectorAll("iframe[data-qa-workspace]")) {
          frame.inert = frame !== child;
          frame.style.visibility = frame === child ? "visible" : "hidden";
        }
      }
      if (binding) {
        if (typeof window.__qaSelectPrivateGarden !== "function" ||
            !await window.__qaSelectPrivateGarden(path, binding)) throw Error("Workspace binding failed");
      } else if (action === "push") {
        window.next.router.push(path);
      } else if (action === "restore") {
        // Only traverse previously selected, same-document private Gardens.
        // Never visit an arbitrary or cross-document entry on a cache miss.
        const url = new URL(path, location.origin).href;
        const entries = window.navigation.entries().filter(entry => entry.sameDocument && entry.url === url);
        if (entries.length !== 1) throw Error("Ambiguous workspace history");
        await window.navigation.traverseTo(entries[0].key).finished;
      } else if (navigate) {
        if (!window.next?.router?.replace) throw Error("Missing QA router");
        window.next.router.replace(path);
      }
      const end = performance.now() + 10000;
      let observed = "path";
      readiness: do {
        const view = child ? child.contentWindow : window;
        if (view.location.pathname === path && (prepare || !view.document.hidden)) {
          observed = "composer";
          const current = view.document.querySelector('[data-qa-workspace="current"]');
          const box = (current || view.document).querySelector('textarea[placeholder="Ask anything."]');
          if (box && !box.value && !box.readOnly && !box.disabled) {
            observed = "owner";
            const props = box[Object.keys(box).find(key => key.startsWith("__reactProps$"))];
            const fiber = box[Object.keys(box).find(key => key.startsWith("__reactFiber$"))];
            for (let node = fiber; node; node = node.return) {
              const p = node.memoizedProps;
              if (!p || p.clusterSlug !== decodeURIComponent(path.slice(9)) || !p.gardenId ||
                  p.isOwner !== true || p.clusterVisibility !== "private" || !p.viewerUserId) continue;
              if (typeof props?.onChange === "function" && typeof props?.onKeyDown === "function") {
                const rect = box.getBoundingClientRect();
                if (prepare || view.document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === box) {
                  if (allowed && (allowed.id !== p.gardenId || allowed.user_id !== p.viewerUserId)) {
                    throw Error("Owner or workspace changed");
                  }
                  const inactive = [...view.document.querySelectorAll('[data-qa-workspace="inactive"]')];
                  if (inactive.some(el => !el.inert || el.getClientRects().length)) {
                    throw Error("Inactive workspace remained visible or interactive");
                  }
                  // Chromium can clear focus after the style change that hides
                  // the outgoing composer. Charge that delay to the switch and
                  // recheck the full destination before allowing any input.
                  if (inactive.some(el => el.contains(view.document.activeElement))) {
                    observed = "focus leaving the inactive workspace";
                    await new Promise(resolve => setTimeout(resolve, 4));
                    continue readiness;
                  }
                  const views = inactive.length + view.document.querySelectorAll('[data-qa-workspace="current"]').length;
                  if (trackRetained) {
                    if (!current || current.inert) throw Error("Missing bound Garden");
                    // Weak references cannot keep a released view resident.
                    const seen = window.__qaRetainedViews ??= new Map();
                    const saved = seen.get(path);
                    if (saved && saved.deref() !== current) throw Error("Previously retained Garden was replaced");
                    if (!saved) seen.set(path, new WeakRef(current));
                    if (seen.size !== views || [...seen.values()].some(ref => !ref.deref()?.isConnected)) {
                      throw Error("A retained Garden left the document");
                    }
                  }
                  return { owner: p.viewerUserId, garden: p.gardenId, epoch: view.performance.timeOrigin, views };
                }
                observed = "hit target";
              }
            }
          }
        }
        await new Promise(resolve => setTimeout(resolve, 4));
      } while (performance.now() < end);
      throw Error("Garden switch timed out at " + observed);
    })(${args})`);
  }, { url: tab.url, document: tab.document, selection });
  assert(Number.isSafeInteger(result.owner) && result.owner > 0 && Number.isSafeInteger(result.garden) && result.garden > 0);
  return result as { owner: number; garden: number; epoch: number; views: number };
}

// Measure the seven explicitly protected Gardens alongside every other
// destination. Only these seven share a guest in the experiment. No pinned
// view may be dropped, even while a different one is selected.
export function protectedWorkspaces(app: ElectronApplication, strategy: "resident" | "activity" | "mounted") {
  const known = new Map<string, number>();
  let owner: number | undefined;
  return async (tab: Visit, operation: "open" | "select" | "prepare" | "shown") => {
    const url = new URL(tab.url);
    assert(tab.kept && tab.role === "garden" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      /^\/gardens\/reading-room-[2-8]$/.test(url.pathname));
    const opening = operation === "open";
    const bind = operation !== "shown" && (!opening || known.size > 0);
    const identity = await activate(app, tab, { binding: bind && strategy !== "resident" ? strategy : undefined,
      prepare: operation === "prepare", trackRetained: true });
    owner ??= identity.owner;
    assert.equal(identity.owner, owner);
    if (opening) {
      assert(!known.has(tab.url) && ![...known.values()].includes(identity.garden));
      known.set(tab.url, identity.garden);
    } else {
      assert.equal(known.size, 7);
      assert.equal(known.get(tab.url), identity.garden);
    }
    assert.equal(identity.views, strategy === "resident" ? 1 : known.size);
    return identity.views;
  };
}

export async function workspaceResidency(app: ElectronApplication, page: Page, destinations: Destination[],
  run: WorkspaceRun, sample: (phase: string, start?: number) => Promise<number>, save: () => void) {
  const targets = destinations.slice(1);
  assert([2, 8].includes(targets.length) && targets.every(t => t.role === "garden"));
  const slots: Visit[] = [];
  const identities = new Map<number, number>(), epochs = new Map<number, number>();
  const shared = run.route || run.frames || run.history || !!run.binding;
  const recent = new Map<number, number>();
  let owner: number | undefined;
  const round = (ms: number) => Math.round(ms * 10) / 10;
  async function visit(index: number, phase: "opens" | "revisits" | "alternating") {
    const destination = targets[index]!;
    const start = performance.now();
    const hit = recent.get(index);
    let slot = shared ? 0 : index;
    if (run.recent) {
      if (hit !== undefined) {
        slot = hit;
        recent.delete(index);
      } else if (recent.size < 2) slot = recent.size;
      else {
        const [old, oldest] = recent.entries().next().value!;
        recent.delete(old);
        slot = oldest;
      }
      recent.set(index, slot);
    }
    const existing = slots[slot];
    const rebound = !!existing && hit === undefined && !!run.recent;
    if (!existing) {
      const { id } = await present(page, { type: "open", url: destination.url }, slots.length + 2);
      const document = await usable(app, destination);
      assert(!slots.some(v => v.id === id || v.document.contents === document.contents));
      slots[slot] = { ...destination, id, kept: false, document };
    } else if (!shared) {
      if (rebound) {
        // Keep the outgoing tab selected while routing the older slot.
        // Verify the live destination again after the shell reveals it.
        const prepared = await activate(app, { ...existing, url: destination.url }, { navigate: true, prepare: true });
        assert.equal(prepared.owner, owner);
        if (phase !== "opens") assert.equal(prepared.garden, identities.get(index));
      }
      await present(page, { type: "activate", id: existing.id }, slots.length + 1);
    }
    const tab = { ...slots[slot]!, url: destination.url };
    const identity = await activate(app, tab, {
      binding: existing ? run.binding : undefined,
      trackRetained: run.binding === "activity" || run.binding === "mounted",
      navigate: !!existing && run.route,
      frameIndex: run.frames ? index : undefined,
      history: run.history && existing ? (phase === "opens" ? "push" : "restore") : undefined,
    });
    owner ??= identity.owner;
    assert.equal(identity.owner, owner);
    if (run.binding) assert.equal(identity.views, run.binding === "fresh" ? 1 :
      phase === "opens" ? index + 1 : targets.length, "Unexpected workspace retention");
    if (phase === "opens") {
      assert(![...identities.values()].includes(identity.garden));
      identities.set(index, identity.garden);
      epochs.set(index, identity.epoch);
    } else {
      assert.equal(identities.get(index), identity.garden);
      if (!rebound) assert.equal(epochs.get(index), identity.epoch, "A retained workspace reloaded");
      epochs.set(index, identity.epoch);
    }
    const ready = round(performance.now() - start);
    const frame = run.frames && index > 0 ? { index, epoch: identity.epoch, hostUrl: slots[0]!.url } : undefined;
    assert(await focusComposer(app, tab, frame), "Workspace missed its first click");
    run[phase].push({ target: index, ready, click: round(performance.now() - start),
      ...(run.binding ? { views: identity.views } : {}),
      ...(run.recent ? { rebound } : {}) });
    save();
    await wait(125);
  }
  for (const phase of ["opens", "revisits"] as const) {
    for (let index = 0; index < targets.length; index++) await visit(index, phase);
    await sample(phase);
    const start = await sample(phase + "-settle-start");
    await wait(15000);
    await sample(phase + "-settled", start);
  }
  for (let index = 0; index < 50; index++) await visit(index % 2, "alternating");
  await sample("switched");
  const start = await sample("settle-start");
  await wait(60000);
  await sample("settled", start);
}
