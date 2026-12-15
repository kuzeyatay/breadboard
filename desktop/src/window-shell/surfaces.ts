// The shell's half of the single window renderer (see main/unified-surfaces).
// Tab documents are <webview> guests positioned under, or occasionally over,
// the chrome. The main process decides everything about them; this file only
// mirrors its coalesced layout in the same task as the tab strip update.
import type { SurfaceFrame, SurfaceItemFrame, SurfaceKind } from "../main/unified-surfaces";

interface SurfaceBridge {
  onFrame(listener: (frame: SurfaceFrame) => void): () => void;
  onSelect(listener: (id: number | null) => boolean): void;
  ready(slot: number, webContentsId: number): Promise<boolean>;
  applied?(seq: number): void;
}

const PARTITION_LABEL: Record<SurfaceKind, string> = { app: "bb-app", web: "bb-web" };

interface Slot {
  element: HTMLElement;
  kind?: SurfaceKind;
  claimed: boolean;
  /** Last applied geometry; hidden guests keep it (no relayout on return). */
  key?: string;
  resync?: number;
  shown?: boolean;
  covered?: true;
}

function geometry(item: SurfaceItemFrame): string {
  return `${item.x},${item.y},${item.width},${item.height}`;
}

export function installSurfaces(chrome: HTMLElement): boolean {
  const bridge = (window as unknown as { breadboardDesktop?: { surfaces?: SurfaceBridge } }).breadboardDesktop?.surfaces;
  if (!bridge) return false;
  const root = document.documentElement;
  const slots = new Map<number, Slot>();
  const spares: Record<SurfaceKind, number[]> = { app: [], web: [] };
  const warming: Record<SurfaceKind, number> = { app: 0, web: 0 };
  let nextSlot = 1;
  let applied: SurfaceFrame | null = null;
  let previewing = false;
  let installed = false;

  const install = () => {
    if (installed) return;
    installed = true;
    root.dataset.unifiedShell = "true";
    // The chrome behaves like the native view it used to be: a rectangle at the
    // top of the window that clips and takes input over its whole area. As a
    // containing block, fixed-position descendants stay inside it.
    Object.assign(chrome.style, {
      position: "fixed", left: "0", top: "0", width: "100%",
      overflow: "hidden", contain: "layout paint", isolation: "isolate",
    } satisfies Partial<CSSStyleDeclaration>);
  };

  let spareSize = { width: 1, height: 1 };
  const warm = (kind: SurfaceKind) => {
    const requestedFrame = applied;
    const slot = nextSlot++;
    const element = document.createElement("webview");
    element.setAttribute("partition", PARTITION_LABEL[kind]);
    element.setAttribute("src", "about:blank");
    element.className = "bb-surface";
    element.dataset.slot = String(slot);
    // A spare is laid out, so it attaches and loads, but never seen or hit.
    // Warm at a page's likely size: a guest whose first resize lands while it
    // swaps renderer processes (every claim navigates) can keep its old size.
    Object.assign(element.style, { position: "fixed", left: "0", top: "0", width: `${spareSize.width}px`, height: `${spareSize.height}px`, visibility: "hidden", pointerEvents: "none", zIndex: "0" });
    element.setAttribute("tabindex", "-1");
    const entry: Slot = { element, kind, claimed: false };
    slots.set(slot, entry);
    warming[kind] += 1;
    let reported = false;
    element.addEventListener("dom-ready", () => {
      if (reported) return;
      reported = true;
      const id = (element as unknown as { getWebContentsId(): number }).getWebContentsId();
      void bridge.ready(slot, id).then(accepted => {
        // A layout can arrive between registration and its IPC reply. Count
        // the guest exactly once and never put a claimed page back in the pool.
        warming[kind] -= 1;
        if (!accepted || !slots.has(slot)) {
          slots.delete(slot);
          element.remove();
          // A newer budget may have counted this still-in-flight slot. Retry
          // only across a frame change, never loop against a rejected budget.
          if (applied && (accepted || applied !== requestedFrame)) warmPool(applied);
        }
        else if (!entry.claimed) spares[kind].push(slot);
        else if (applied) warmPool(applied);
      }, () => {
        warming[kind] -= 1;
        slots.delete(slot);
        element.remove();
        if (applied && applied !== requestedFrame) warmPool(applied);
      });
    });
    document.body.append(element);
  };

  const plain = (slot: number): Slot => {
    const element = document.createElement("div");
    element.className = "bb-surface bb-surface-plain";
    element.dataset.slot = String(slot);
    Object.assign(element.style, { position: "fixed", pointerEvents: "none" });
    document.body.append(element);
    const entry = { element, claimed: true };
    slots.set(slot, entry);
    return entry;
  };

  const apply = (frame: SurfaceFrame) => {
    install();
    chrome.style.zIndex = String(frame.chrome.z);
    chrome.style.height = `${frame.chrome.height}px`;
    chrome.style.visibility = frame.chrome.visible ? "visible" : "hidden";
    root.dataset.unifiedFull = frame.full ? "true" : "false";
    const live = new Set<number>();
    for (const slot of frame.retiredSpares ?? []) {
      const entry = slots.get(slot);
      if (!entry?.kind || entry.claimed) continue;
      const list = spares[entry.kind];
      const index = list.indexOf(slot);
      if (index >= 0) list.splice(index, 1);
      slots.delete(slot);
      entry.element.remove();
    }
    for (const item of frame.items) {
      live.add(item.slot);
      let entry = slots.get(item.slot);
      if (!entry && item.plain) entry = plain(item.slot);
      if (!entry) continue;
      if (!entry.claimed && entry.kind) {
        entry.claimed = true;
        const list = spares[entry.kind];
        const index = list.indexOf(item.slot);
        if (index >= 0) list.splice(index, 1);
      }
      const style = entry.element.style;
      // Chromium can discard a resize sent while hidden. Keep the old DOM
      // bounds until the reveal, then move and show the guest in one layout.
      // Taking it out of layout for even one paint exposes the bare window.
      const key = geometry(item);
      if (entry.key !== key && (!entry.key || item.visible || item.plain)) {
        style.transition = item.animate && entry.shown ? `left ${item.animate}ms ease-out, top ${item.animate}ms ease-out, width ${item.animate}ms ease-out, height ${item.animate}ms ease-out` : "";
        style.left = `${item.x}px`;
        style.top = `${item.y}px`;
        style.width = `${item.width}px`;
        style.height = `${item.height}px`;
        entry.key = key;
      }
      if (item.visible && item.resync && entry.resync !== item.resync) {
        // Only a measured viewport mismatch warrants a second resize. Leave
        // the page in place and never restore a superseded width.
        entry.resync = item.resync;
        style.transition = "";
        style.width = `${item.width + 1}px`;
        const target = entry;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (target.key === key && target.resync === item.resync) style.width = `${item.width}px`;
        }));
      }
      entry.covered = item.covered;
      if (!item.visible && entry.shown === false && !previewing) continue;
      entry.shown = item.visible;
      if (!item.visible) style.transition = "";
      style.zIndex = String(item.z);
      style.background = item.background;
      style.visibility = item.visible ? "visible" : "hidden";
      style.pointerEvents = item.visible && !item.plain ? "auto" : "none";
      entry.element.toggleAttribute("inert", !item.visible);
    }
    for (const [slot, entry] of slots) {
      if (!entry.claimed || live.has(slot)) continue;
      // The tab is gone (its guest already destroyed by the main process).
      slots.delete(slot);
      entry.element.remove();
    }
    previewing = false;
    if (frame.seq && frame.seq !== applied?.seq) bridge.applied?.(frame.seq);
    applied = frame;
  };

  // A pressed tab whose pages are resident guests comes forward in this very
  // frame, with the strip (the preload updates both in the same task). The
  // main process's next frame then states the same order; were the selection
  // refused, the last frame it sent is put back.
  bridge.onSelect(id => {
    const frame = applied;
    if (!frame) return false;
    // Reset any previous preview in this same task. Otherwise a rapid second
    // click leaves two guests tied at the same z-index, ordered by DOM age.
    if (previewing) apply(frame);
    if (id === null) return false;
    const entry = frame.instant?.find(tab => tab.id === id);
    if (!entry || entry.slots.some(slot => {
      const item = frame.items.find(candidate => candidate.slot === slot);
      return !item || slots.get(slot)?.key !== geometry(item);
    })) return false;
    previewing = true;
    chrome.style.height = `${entry.chromeHeight}px`;
    entry.slots.forEach((slot, index) => {
      const target = slots.get(slot)!;
      const element = target.element;
      target.shown = true;
      // A CSS-hidden guest can have lost its compositor frame. Preserve the
      // outgoing page beneath it until main confirms the normal handoff.
      if (target.covered) element.style.background = "transparent";
      element.style.zIndex = String(frame.chrome.z - entry.slots.length + index);
      element.style.visibility = "visible";
      element.style.pointerEvents = "auto";
      element.toggleAttribute("inert", false);
    });
    return true;
  });
  // A page took focus (see the guest "focus" handler in the main process).
  window.addEventListener("breadboard:guest-focus", () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && chrome.contains(active)) active.blur();
  });

  const warmPool = (frame: SurfaceFrame) => {
    spareSize = frame.spareSize;
    for (const kind of Object.keys(frame.pool) as SurfaceKind[]) {
      for (let missing = frame.pool[kind] - spares[kind].length - warming[kind]; missing > 0; missing--) warm(kind);
    }
  };

  bridge.onFrame(frame => {
    apply(frame);
    warmPool(frame);
  });
  return true;
}
