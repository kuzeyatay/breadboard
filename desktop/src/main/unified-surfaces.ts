import { session, webContents, type BoundsOptions, type BrowserWindow, type Rectangle, type View, type WebContents, type WebPreferences } from "electron";
import { registerUnifiedShell, type ShellGuestLayer } from "./notification-visible-region";

/**
 * One renderer per window, the way VS Code and Codex draw theirs.
 *
 * Breadboard used to stack a native WebContentsView per tab, per website and
 * per piece of chrome. Each one paints on its own schedule, so a tab switch was
 * the tab strip, the page and the toolbar each changing in a different frame:
 * the strip marker and the page measured up to 82 ms apart. Here the window's
 * shell renderer owns the content area instead. Tab documents are `<webview>`
 * guests inside it — separate processes, but composited by Chromium into the
 * shell's own frame — so a switch is a style change in one document and the
 * strip, the toolbar and the page arrive together (surface synchronization).
 *
 * The tab manager keeps its whole model: it still asks for views, attaches,
 * raises, bounds and hides them. {@link UnifiedSurfaces} is a stand-in for the
 * window's native view tree that applies those operations to the shell's DOM.
 * Guests are pre-warmed in a small pool (Codex keeps one too) so a WebContents
 * is still available synchronously when a tab is created; if the pool is empty
 * the caller falls back to a native view, which keeps working beneath the shell.
 *
 * Guests are never re-parented or removed while their tab lives: either one
 * destroys the document (VS Code's OverlayWebview has the same rule). Hidden
 * guests use `visibility: hidden`, which stops their frame production entirely
 * while keeping the document, drafts and scroll position.
 */

export type SurfaceKind = "app" | "web";
type PoolMode = "normal" | "one-each" | "small" | "empty";
export const SURFACE_KINDS: readonly SurfaceKind[] = ["app", "web"];

/** The subset of WebContentsView that the tab manager uses. */
export interface VirtualView {
  readonly virtual: true;
  readonly slot: number;
  readonly webContents: WebContents;
  setBounds(bounds: Rectangle, options?: BoundsOptions): void;
  getBounds(): Rectangle;
  setBackgroundColor(color: string): void;
  setVisible(visible: boolean): void;
  getVisible(): boolean;
  setBorderRadius(radius: number): void;
}

type AnyView = View | Surface;

export interface SurfaceItemFrame {
  slot: number;
  plain: boolean;
  x: number; y: number; width: number; height: number;
  z: number;
  visible: boolean;
  /** Attached somewhere in the tree. Detached guests keep their last size. */
  attached: boolean;
  /** Hidden only by an opaque app guest. The resident view stays attached. */
  covered?: true;
  background: string;
  /** Milliseconds of a CSS transition for this bounds change, if animated. */
  animate?: number;
  /** Bumped when the guest's viewport missed a resize; the shell re-sends it. */
  resync?: number;
}

export interface SurfaceFrame {
  /** Counts frames, so the shell can say which one it has put on screen. */
  seq?: number;
  /** Removed unclaimed slots. Repeat until the embedder acknowledges this frame. */
  retiredSpares?: number[];
  /** The shell press this frame confirms. IPC replies can arrive before it. */
  selection?: number;
  /** The shell's native view covers the whole window. */
  full: boolean;
  chrome: { z: number; height: number; visible: boolean };
  pool: Record<SurfaceKind, number>;
  /** Spares are warmed at the size a claimed page will most likely get. */
  spareSize: { width: number; height: number };
  /**
   * Tabs the shell may bring forward on its own, the moment they are pressed,
   * before the main process has heard of it: their pages are resident guests
   * that have drawn. Slots in stacking order (browser chrome, then website).
   */
  instant?: Array<{ id: number; slots: number[]; chromeHeight: number }>;
  items: SurfaceItemFrame[];
}

abstract class Surface {
  readonly virtual = true as const;
  bounds: Rectangle = { x: 0, y: 0, width: 1, height: 1 };
  visible = true;
  attached = false;
  background = "#00000000";
  animate?: number;
  constructor(readonly slot: number, protected readonly owner: UnifiedSurfaces) {}
  setBounds(bounds: Rectangle, options?: BoundsOptions): void {
    this.bounds = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)) };
    const duration = options?.animate && typeof options.animate === "object" ? options.animate.duration : options?.animate ? 250 : 0;
    this.animate = duration && duration > 0 ? duration : undefined;
    this.owner.changed();
  }
  getBounds(): Rectangle { return { ...this.bounds }; }
  setBackgroundColor(color: string): void {
    if (this.background === color) return;
    this.background = color;
    this.owner.changed();
  }
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.owner.changed();
  }
  getVisible(): boolean { return this.visible; }
  setBorderRadius(): void { /* Content views are square. */ }
}

/** A tab document hosted as a `<webview>` guest of the window's shell. */
export class GuestSurface extends Surface implements VirtualView {
  playing = false;
  /** The page visibility last delivered to the guest's document. */
  reported?: DocumentVisibilityState;
  resync = 0;
  sizeChecks = 0;
  sizeCheckPending = false;
  /** Geometry last sent to the shell, to notice resizes. */
  sentKey = "";
  constructor(slot: number, owner: UnifiedSurfaces, readonly kind: SurfaceKind, readonly webContents: WebContents) {
    super(slot, owner);
  }
}

type DocumentVisibilityState = "visible" | "hidden";

/**
 * Electron pins a guest's `document.visibilityState` to its embedder window's
 * visibility "for backwards compatibility" (electron/electron#9178), even
 * though Chromium itself hides an unrendered guest and throttles its timers.
 * Seventy dashboard modules pause polls and streams on that property, so a
 * hidden tab has to say so. This is the same message Electron sends when the
 * window is shown or hidden; it updates the override and fires visibilitychange.
 */
function reportGuestVisibility(guest: WebContents, state: DocumentVisibilityState): boolean {
  const send = (guest as unknown as { _sendInternal?: (channel: string, ...args: unknown[]) => void })._sendInternal;
  if (typeof send !== "function" || guest.isDestroyed()) return false;
  try { send.call(guest, "GUEST_INSTANCE_VISIBILITY_CHANGE", state); return true; } catch { return false; }
}

/** A coloured rectangle, e.g. the divider between split panes. */
export class PlainSurface extends Surface {
  /** Shape-compatible with Electron's View for the tab manager's lists. */
  readonly children: View[] = [];
}

export function isVirtualView(view: unknown): view is Surface {
  return view instanceof Surface;
}

export interface UnifiedSurfacesOptions {
  window: BrowserWindow;
  shellView: View;
  shellContents: WebContents;
  /** The trusted preferences for a guest of this kind. */
  preferencesFor(kind: SurfaceKind): WebPreferences;
  /** Spare guests to keep ready per kind. */
  poolSize?: Partial<Record<SurfaceKind, number>>;
  /**
   * Neutral answers for synchronous IPC a preload sends while its guest is
   * still a spare. An unanswered `sendSync` blocks a renderer for good, and a
   * spare's about:blank document runs the preload like any other.
   */
  spareSyncAnswers?: Partial<Record<SurfaceKind, Record<string, unknown>>>;
  /**
   * The shell's renderer went away, and Electron destroys a webview's guests
   * with their embedder. Called once those guests are gone, so their tabs can
   * be put back as unloaded pages instead of blank ones.
   */
  onGuestsLost?(): void;
  /** See SurfaceFrame.instant. */
  instantTabs?(): SurfaceFrame["instant"];
  /** Selection and live-work eligibility, checked before geometry. */
  coveredApps?(): { cover: number; candidates: ReadonlySet<number>; holding: boolean } | undefined;
  log?(line: string): void;
}

const KIND_PARTITION_LABEL: Record<SurfaceKind, string> = { app: "bb-app", web: "bb-web" };

export class UnifiedSurfaces {
  /** What the tab manager believes window.contentView.children is. */
  private items: AnyView[] = [];
  private readonly nativeContent = new WeakSet<View>();
  private readonly spare: Record<SurfaceKind, GuestSurface[]> = { app: [], web: [] };
  private readonly bySlot = new Map<number, Surface>();
  private readonly pendingKinds: SurfaceKind[] = [];
  private readonly guestKinds = new WeakMap<WebContents, SurfaceKind>();
  private readonly unclaimedGuards = new WeakMap<WebContents, () => void>();
  private readonly poolSize: Record<SurfaceKind, number>;
  private readonly retiredSpares = new Map<number, number>();
  private poolMode: PoolMode = "normal";
  private shellBounds: Rectangle = { x: 0, y: 0, width: 1, height: 1 };
  private chromeVisible = true;
  private flushQueued = false;
  private publishChrome?: (frame?: SurfaceFrame) => void;
  private selection?: number;
  private lastFrame = "";
  private current?: SurfaceFrame;
  private seq = 0;
  private sentChrome = new Map<number, Rectangle>();
  private appliedChrome?: Rectangle;
  private nextPlainSlot = -1;
  private disposed = false;
  /** Shell natively sized to the whole window (vs. only the chrome). */
  private full = false;

  constructor(private readonly options: UnifiedSurfacesOptions) {
    this.poolSize = { app: options.poolSize?.app ?? 2, web: options.poolSize?.web ?? 1 };
    const shell = options.shellContents;
    shell.on("will-attach-webview", (event, preferences, params) => {
      const kind = SURFACE_KINDS.find(candidate => KIND_PARTITION_LABEL[candidate] === params.partition);
      if (!kind || this.disposed) { event.preventDefault(); return; }
      // Nothing the shell's attributes ask for is trusted: the main process
      // decides the preload, session, sandbox and popup policy for a guest.
      for (const key of Object.keys(preferences) as Array<keyof WebPreferences>) delete preferences[key];
      Object.assign(preferences, options.preferencesFor(kind));
      // A guest's HTML fullscreen must never make Electron resize the window itself: its
      // window reference can be gone, and leaving fullscreen then crashed the whole app
      // (WebContents::SetHtmlApiFullscreen). TabManager makes the window fullscreen.
      (preferences as WebPreferences & { disableHtmlFullscreenWindowResize?: boolean }).disableHtmlFullscreenWindowResize = true;
      params.src = "about:blank";
      this.pendingKinds.push(kind);
    });
    shell.on("did-attach-webview", (_event, guest) => {
      const kind = this.pendingKinds.shift();
      if (!kind) { guest.close(); return; }
      this.guestKinds.set(guest, kind);
      // Until a tab claims it, a spare guest goes nowhere and opens nothing.
      const blockNavigation = (event: Electron.Event) => event.preventDefault();
      guest.on("will-navigate", blockNavigation);
      guest.setWindowOpenHandler(() => ({ action: "deny" }));
      const answers = Object.entries(options.spareSyncAnswers?.[kind] ?? {}).map(([channel, value]) => {
        const answer = (event: Electron.IpcMainEvent) => { event.returnValue = value; };
        guest.ipc.on(channel, answer);
        return () => guest.ipc.removeListener(channel, answer);
      });
      this.unclaimedGuards.set(guest, () => {
        guest.off("will-navigate", blockNavigation);
        for (const remove of answers) remove();
      });
    });
    shell.ipc.handle("breadboard:shell-surface-ready", (event, slot: unknown, id: unknown) => {
      if (event.senderFrame !== shell.mainFrame || typeof slot !== "number" || !Number.isInteger(slot) || slot <= 0 ||
          typeof id !== "number" || this.bySlot.has(slot)) return false;
      const guest = webContents.fromId(id);
      const kind = guest && this.guestKinds.get(guest);
      if (!guest || !kind || guest.isDestroyed() || guest.hostWebContents !== shell) return false;
      if (this.retiredSpares.has(slot) || this.spare[kind].length >= this.capacity(kind)) return false;
      if ([...this.spare.app, ...this.spare.web].some(surface => surface.webContents === guest)) return false;
      const surface = new GuestSurface(slot, this, kind, guest);
      this.bySlot.set(slot, surface);
      guest.once("destroyed", () => this.forget(surface));
      // Electron re-sends the window's visibility on every document load;
      // follow it with this guest's own.
      guest.on("dom-ready", () => { surface.reported = undefined; this.changed(); });
      this.spare[kind].push(surface);
      return true;
    });
    registerUnifiedShell(options.shellView, () => this.guestLayers());
    const window = options.window;
    const windowVisibility = () => {
      // After Electron's own broadcast to every guest of this window.
      setImmediate(() => {
        for (const surface of this.bySlot.values()) if (surface instanceof GuestSurface) surface.reported = undefined;
        this.changed();
      });
    };
    for (const event of ["show", "hide", "minimize", "restore"] as const) window.on(event as "show", windowVisibility);
    shell.on("dom-ready", () => { this.lastFrame = ""; this.appliedChrome = undefined; this.changed(); });
    shell.ipc.on("breadboard:shell-surfaces-applied", (event, seq: unknown) => {
      if (event.senderFrame !== shell.mainFrame || typeof seq !== "number") return;
      const chrome = this.sentChrome.get(seq);
      if (chrome) this.appliedChrome = chrome;
      if (seq <= this.seq) {
        for (const [slot, since] of this.retiredSpares) if (since <= seq) this.retiredSpares.delete(slot);
      }
    });
    shell.on("render-process-gone", () => {
      // Every guest dies with its embedder; the pool starts again on reload.
      for (const kind of SURFACE_KINDS) this.spare[kind].length = 0;
      this.pendingKinds.length = 0;
      this.retiredSpares.clear();
      this.lastFrame = "";
      setImmediate(() => { if (!this.disposed) options.onGuestsLost?.(); });
    });
  }

  get enabled(): boolean { return !this.disposed && !this.options.window.isDestroyed(); }

  /** Take a pre-warmed guest, or null when none is ready. */
  claim(kind: SurfaceKind): GuestSurface | null {
    if (!this.enabled) return null;
    const pool = this.spare[kind];
    while (pool.length) {
      const surface = pool.shift()!;
      if (surface.webContents.isDestroyed()) continue;
      this.unclaimedGuards.get(surface.webContents)?.();
      this.unclaimedGuards.delete(surface.webContents);
      surface.visible = true;
      // A native view is laid out at the window's size before it is shown;
      // so is a guest, so its first document does not lay out at 1x1.
      const [width = 1, height = 1] = this.options.window.getContentSize();
      surface.bounds = { x: 0, y: 0, width, height };
      // The spare's about:blank must not become a Back entry of the tab.
      const guest = surface.webContents;
      const forgetBlank = (_event: unknown, url: string) => {
        if (url === "about:blank") return;
        guest.off("did-navigate", forgetBlank);
        try { guest.navigationHistory.clear(); } catch { /* destroyed */ }
      };
      guest.on("did-navigate", forgetBlank);
      // Focus given to a page from the main process (Escape in the address bar,
      // selecting a tab) never reaches the shell's DOM as a blur: a native view
      // took OS focus away from it, a guest does not. Tell the shell, so the
      // chrome element that held focus lets go (and drops its draft) as before.
      const tookFocus = () => {
        const shell = this.options.shellContents;
        if (!shell.isDestroyed()) shell.send("breadboard:shell-event", "breadboard:guest-focus", null);
      };
      // Not "input-event": Electron converts every event for it, scrolling
      // included, and the browser process crashed (bad_optional_access) while
      // scrolling a site with it attached (2026-12-10). A real click on a guest
      // moves the shell's DOM focus to its element anyway.
      guest.on("focus", tookFocus);
      if (kind === "app" && this.options.coveredApps) {
        // A muted video can be playing even when the audio check is false.
        guest.on("media-started-playing", () => { surface.playing = true; this.changed(); });
        guest.on("media-paused", () => { surface.playing = false; this.changed(); });
        guest.on("devtools-opened", () => this.changed());
        guest.on("audio-state-changed", () => this.changed());
      }
      // A resize that lands while a guest swaps renderer processes (every
      // claim starts with one: about:blank to the tab's site) never reaches the
      // new renderer; the page keeps its old viewport until the next resize.
      // Check the real viewport after each committed document and re-send it.
      guest.on("did-navigate", () => {
        // Most navigations already have the right viewport. Only nudge its
        // size after a confirmed mismatch, never during a normal first paint.
        surface.sizeChecks = 0;
        this.checkGuestSize(surface);
      });
      // Refill in the background: a flush tells the shell how many spares it owes.
      this.changed();
      return surface;
    }
    this.changed();
    return null;
  }

  spareCount(kind: SurfaceKind): number { return this.spare[kind].length; }

  /** One local TCP connection, never an HTTP request or a guest navigation. */
  warmLoopback(origin: URL): boolean {
    const spare = this.spare.app[0]?.webContents;
    if (this.poolMode !== "normal" || !spare || spare.isDestroyed() || origin.protocol !== "http:" ||
        origin.username || origin.password || !["127.0.0.1", "[::1]"].includes(origin.hostname)) return false;
    try {
      spare.session.preconnect({ url: origin.origin, numSockets: 1 });
      return true;
    } catch { return false; }
  }

  private capacity(kind: SurfaceKind): number {
    if (this.poolMode === "normal") return this.poolSize[kind];
    if (this.poolMode === "one-each") return Math.min(1, this.poolSize[kind]);
    return this.poolMode === "small" && kind === "app" ? Math.min(1, this.poolSize.app) : 0;
  }

  setPoolMode(mode: PoolMode): void {
    if (this.poolMode === mode) return;
    this.poolMode = mode;
    for (const kind of SURFACE_KINDS) {
      // Only main can retire a slot. The shell's spare list can still contain
      // a just-claimed guest until the next layout arrives.
      for (const surface of this.spare[kind].splice(this.capacity(kind))) {
        this.bySlot.delete(surface.slot);
        this.retiredSpares.set(surface.slot, this.seq + 1);
      }
    }
    this.changed();
  }

  /**
   * Resolve once a spare of each kind is ready, or after `timeoutMs`. Startup
   * waits on this before restoring tabs, so the restored pages (and the shared
   * browser chrome) are guests from the start instead of native stand-ins.
   */
  whenReady(kinds: readonly SurfaceKind[], timeoutMs: number): Promise<boolean> {
    const ready = () => kinds.every(kind => this.capacity(kind) === 0 || this.spare[kind].length > 0);
    if (ready() || !this.enabled) return Promise.resolve(ready());
    this.changed();
    return new Promise(resolve => {
      const deadline = Date.now() + timeoutMs;
      const check = () => {
        if (ready()) { resolve(true); return; }
        if (!this.enabled || Date.now() >= deadline) { resolve(ready()); return; }
        setTimeout(check, 16);
      };
      check();
    });
  }

  createPlain(): PlainSurface {
    const surface = new PlainSurface(this.nextPlainSlot--, this);
    this.bySlot.set(surface.slot, surface);
    return surface;
  }

  /** Native views that hold page content belong beneath the shell. */
  markNativeContent(view: View): void { this.nativeContent.add(view); }

  owns(view: unknown): boolean {
    return isVirtualView(view) && this.bySlot.get(view.slot) === view;
  }

  // ------------------------------------------------ the emulated view tree

  get children(): View[] {
    const native = this.native().children;
    // Natives removed behind our back (a popover closing itself) leave the tree.
    const present = new Set<unknown>(native);
    this.items = this.items.filter(view => isVirtualView(view) || view === this.options.shellView || present.has(view));
    const tracked = new Set<unknown>(this.items);
    const untracked = native.filter(view => !tracked.has(view) && view !== this.options.shellView);
    return [...this.items, ...untracked] as View[];
  }

  addChildView(view: AnyView, index?: number): void {
    const at = this.items.indexOf(view);
    if (at >= 0) this.items.splice(at, 1);
    if (index === undefined || index < 0 || index > this.items.length) this.items.push(view);
    else this.items.splice(index, 0, view);
    if (isVirtualView(view)) {
      view.attached = true;
    } else if (view === this.options.shellView) {
      this.placeShell();
    } else if (this.nativeContent.has(view)) {
      this.placeNativeContent(view);
    } else {
      // Popovers, the find bar and notifications float above everything.
      this.native().addChildView(view);
    }
    this.changed();
  }

  removeChildView(view: AnyView): void {
    const at = this.items.indexOf(view);
    if (at >= 0) this.items.splice(at, 1);
    if (isVirtualView(view)) {
      view.attached = false;
    } else if (view !== this.options.shellView) {
      try { this.native().removeChildView(view); } catch { /* already gone with the window */ }
    }
    this.changed();
  }

  /** The rectangle the shell's chrome occupies (what used to be its native bounds). */
  setShellBounds(bounds: Rectangle): void {
    if (this.shellBounds.x === bounds.x && this.shellBounds.y === bounds.y &&
        this.shellBounds.width === bounds.width && this.shellBounds.height === bounds.height) return;
    this.shellBounds = { ...bounds };
    this.changed();
  }

  get chromeBounds(): Rectangle { return { ...this.shellBounds }; }

  /** The chrome rectangle the shell has actually drawn (its last applied frame). */
  get drawnChromeBounds(): Rectangle { return { ...(this.appliedChrome ?? this.shellBounds) }; }

  setChromeVisible(visible: boolean): void {
    if (this.chromeVisible === visible) return;
    this.chromeVisible = visible;
    this.changed();
  }

  /** Coalesce every change made in one main-process turn into one frame. */
  changed(): void {
    if (this.flushQueued || this.disposed) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      this.flush();
    });
  }

  /** Send chrome and layout in one IPC task. Separate messages let Chromium
   * paint the new strip with the previous page, even on keyboard switches. */
  withLayout(publish: (frame?: SurfaceFrame) => void): void {
    this.publishChrome = publish;
    this.changed();
  }

  confirmSelection(selection: number): void {
    this.selection = selection;
    this.changed();
  }

  private flush(): void {
    const publish = this.publishChrome;
    this.publishChrome = undefined;
    if (!this.enabled) return;
    const shell = this.options.shellContents;
    if (shell.isDestroyed()) return;
    const frame = this.frame();
    this.current = frame;
    this.applyNativeShellBounds(frame.full);
    const serialized = JSON.stringify(frame);
    if (serialized !== this.lastFrame || this.selection !== undefined) {
      this.lastFrame = serialized;
      frame.seq = ++this.seq;
      frame.selection = this.selection;
      this.selection = undefined;
      this.sentChrome.set(frame.seq, { x: 0, y: 0, width: this.shellBounds.width, height: frame.chrome.height });
      if (this.sentChrome.size > 32) this.sentChrome.delete(this.sentChrome.keys().next().value!);
      if (process.env.BREADBOARD_UNIFIED_DEBUG === "1") {
        console.log(`[unified] ${JSON.stringify({ full: frame.full, chrome: frame.chrome, items: frame.items.map(item => ({ slot: item.slot, id: (this.bySlot.get(item.slot) as GuestSurface | undefined)?.webContents?.id, z: item.z, visible: item.visible, attached: item.attached, at: [item.x, item.y, item.width, item.height] })) })}`);
      }
      if (publish) publish(frame);
      else shell.send("breadboard:shell-surfaces", frame);
      for (const surface of this.bySlot.values()) surface.animate = undefined;
    } else publish?.();
    this.reportVisibility(frame);
    for (const item of frame.items) {
      const surface = this.bySlot.get(item.slot);
      if (!(surface instanceof GuestSurface)) continue;
      if (item.covered) continue; // Same geometry, no new resize on reveal.
      // Recheck a reattached guest, but not every time an already attached
      // cached page changes stacking order.
      const key = item.visible ? `${item.width}x${item.height}` : "";
      if (surface.sentKey === key) continue;
      surface.sentKey = key;
      if (item.visible) { surface.sizeChecks = 0; this.checkGuestSize(surface); }
    }
  }

  private checkGuestSize(surface: GuestSurface): void {
    if (surface.sizeCheckPending || surface.sizeChecks >= 3) return;
    surface.sizeCheckPending = true;
    // Let the shell apply the frame and the guest settle its viewport.
    setTimeout(() => {
      surface.sizeCheckPending = false;
      const guest = surface.webContents;
      if (guest.isDestroyed() || !this.enabled || !surface.attached || !surface.visible) return;
      let frame: Electron.WebFrameMain | null = null;
      try { frame = guest.mainFrame; } catch { return; }
      if (!frame) return;
      // WebFrameMain runs in the current document even while it is loading.
      void frame.executeJavaScript("[innerWidth, innerHeight]").then((size: unknown) => {
        if (!Array.isArray(size) || guest.isDestroyed() || !surface.attached || !surface.visible) return;
        const zoom = guest.getZoomFactor() || 1;
        const [width, height] = size as number[];
        const expectedWidth = surface.bounds.width / zoom, expectedHeight = surface.bounds.height / zoom;
        if (process.env.BREADBOARD_UNIFIED_DEBUG === "1") {
          void this.options.shellContents.executeJavaScript(`(()=>{const e=document.querySelector('[data-slot="${surface.slot}"]');if(!e)return 'missing';const r=e.getBoundingClientRect();return r.width+'x'+r.height+' '+getComputedStyle(e).visibility+' raf?'+document.visibilityState})()`)
            .then(shell => console.log(`[unified] size check slot ${surface.slot} guest ${width}x${height} expected ${expectedWidth}x${expectedHeight} attempt ${surface.sizeChecks} shell ${shell}`), () => undefined);
        }
        if (Math.abs(width! - expectedWidth) <= 2 && Math.abs(height! - expectedHeight) <= 2) return;
        surface.sizeChecks += 1;
        surface.resync += 1;
        this.changed();
        this.checkGuestSize(surface);
      }, () => undefined);
    }, 120);
  }

  /** The guests on screen, for notification visibility (one layer each). */
  private guestLayers(): { chromeZ: number; guests: ShellGuestLayer[] } {
    const frame = this.current ?? this.frame();
    const guests: ShellGuestLayer[] = [];
    for (const item of frame.items) {
      const surface = this.bySlot.get(item.slot);
      if (!item.visible || !(surface instanceof GuestSurface) || surface.webContents.isDestroyed()) continue;
      guests.push({ contents: surface.webContents, bounds: { x: item.x, y: item.y, width: item.width, height: item.height }, z: item.z });
    }
    return { chromeZ: frame.chrome.visible ? frame.chrome.z : Number.POSITIVE_INFINITY, guests };
  }

  /** Visible to the person: shown in the frame, in a window that is shown. */
  private reportVisibility(frame: SurfaceFrame): void {
    const window = this.options.window;
    const windowShown = !window.isDestroyed() && window.isVisible() && !window.isMinimized();
    // The surface cache keeps resident pages attached behind the selected
    // one. They can keep their last compositor frame without running timers,
    // canvas animation and polling as if every tab were in the foreground.
    // Exclude parked and split panes from the cover, and keep the outgoing
    // page awake beneath a transparent guest until its first frame arrives.
    let cover: SurfaceItemFrame | undefined;
    for (const item of frame.items) {
      if (!item.visible || item.plain || item.x !== 0 || item.y < 0 ||
          item.width < frame.spareSize.width || item.height < frame.spareSize.height ||
          item.background === "#00000000" || (cover && item.z < cover.z)) continue;
      const surface = this.bySlot.get(item.slot);
      if (surface instanceof GuestSurface && surface.kind === "app") cover = item;
    }
    const shown = new Set<number>();
    for (const item of frame.items) {
      if (!item.visible || item.plain) continue;
      if (cover && item.z < cover.z && covers(cover, item, 1)) continue;
      shown.add(item.slot);
    }
    for (const surface of this.bySlot.values()) {
      if (!(surface instanceof GuestSurface) || this.spare[surface.kind].includes(surface)) continue;
      const state: DocumentVisibilityState = windowShown && shown.has(surface.slot) ? "visible" : "hidden";
      if (surface.reported === state) continue;
      if (reportGuestVisibility(surface.webContents, state)) surface.reported = state;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.items = [];
    this.bySlot.clear();
    for (const kind of SURFACE_KINDS) this.spare[kind].length = 0;
    try { this.options.shellContents.ipc.removeHandler("breadboard:shell-surface-ready"); } catch { /* destroyed */ }
  }

  // ------------------------------------------------------------ internals

  private native(): View { return this.options.window.contentView; }

  private forget(surface: Surface): void {
    if (this.bySlot.get(surface.slot) !== surface) return;
    this.bySlot.delete(surface.slot);
    const at = this.items.indexOf(surface);
    if (at >= 0) this.items.splice(at, 1);
    if (surface instanceof GuestSurface) {
      const pool = this.spare[surface.kind];
      const spare = pool.indexOf(surface);
      if (spare >= 0) pool.splice(spare, 1);
    }
    this.changed();
  }

  private frame(): SurfaceFrame {
    const [width = 1, height = 1] = this.options.window.isDestroyed() ? [] : this.options.window.getContentSize();
    const order = this.items;
    const occluders = order
      .map((view, z) => ({ view, z }))
      .filter((entry): entry is { view: View; z: number } =>
        !isVirtualView(entry.view) && this.nativeContent.has(entry.view as View) && this.nativeShows(entry.view as View, width, height));
    // A native page that is the whole show needs the input over it, so the
    // shell shrinks back to just its chrome. As soon as any guest is on screen
    // (a selected tab, a split pane beside a native one) the shell spans the
    // window again: a guest can only draw inside its embedder's bounds.
    const exposedNative = occluders.some(entry => !order.slice(entry.z + 1).some(view =>
      isVirtualView(view) && view.attached && view.visible && covers(view.bounds, entry.view.getBounds())));
    const guestOnScreen = [...this.bySlot.values()].some(surface => {
      if (!(surface instanceof GuestSurface) || !surface.attached || !surface.visible) return false;
      const z = order.indexOf(surface);
      if (z < 0 || !onScreen(surface.bounds, width, height)) return false;
      return !occluders.some(entry => entry.z > z && covers(entry.view.getBounds(), surface.bounds, OCCLUDES));
    });
    const full = !exposedNative || guestOnScreen;
    const chromeHeight = Math.max(1, this.shellBounds.height);
    const items: SurfaceItemFrame[] = [];
    for (const surface of this.bySlot.values()) {
      if (surface instanceof GuestSurface && this.spare[surface.kind].includes(surface)) continue;
      const z = order.indexOf(surface);
      const attached = surface.attached && z >= 0;
      // A native page drawn above this one, beneath the shell, would be hidden
      // by the shell; treat it as covering the guest instead.
      const occluded = attached && occluders.some(entry => entry.z > z && covers(entry.view.getBounds(), surface.bounds, OCCLUDES));
      const visible = attached && surface.visible && !occluded;
      let bounds = surface.bounds;
      if (!full && visible && !onScreen(bounds, width, height)) {
        // Parked to render its first frame: native parking leaves a pixel just
        // under the chrome. While the shell is only the chrome, keep that pixel
        // inside it, under the chrome, so the guest still draws.
        bounds = { ...bounds, y: chromeHeight - bounds.height };
      }
      items.push({
        slot: surface.slot,
        plain: surface instanceof PlainSurface,
        ...bounds,
        z: (z >= 0 ? z : 0) * 2 + 2,
        visible,
        attached,
        background: surface.background,
        ...(surface.animate ? { animate: surface.animate } : {}),
        ...(surface instanceof GuestSurface && surface.resync ? { resync: surface.resync } : {}),
      });
    }
    // The native base page can remain behind the guests until its LRU eviction.
    // A native page exposed above them already owns the visibility decision.
    if (full && this.chromeVisible && !exposedNative && this.options.coveredApps) {
      const state = this.options.coveredApps();
      const cover = state && items.find(item => item.slot === state.cover);
      // The cover and candidate must both fill the exact same content area.
      // Leave native content, parked probes, splits and animations alone.
      const fullApp = (item: SurfaceItemFrame) => {
        const surface = this.bySlot.get(item.slot);
        return surface instanceof GuestSurface && surface.kind === "app" &&
          item.attached && item.visible && !item.animate && item.x === 0 && item.y === chromeHeight &&
          item.width === width && item.height === height - chromeHeight;
      };
      if (state && cover && fullApp(cover) && /^#[0-9a-f]{6}$/i.test(cover.background)) {
        for (const item of items) {
          if (item.z >= cover.z || !state.candidates.has(item.slot) || !fullApp(item)) continue;
          if (state.holding && !this.current?.items.some(old => old.slot === item.slot && old.covered)) continue;
          const guest = this.bySlot.get(item.slot);
          if (!(guest instanceof GuestSurface) || guest.playing) continue;
          item.visible = false;
          item.covered = true;
        }
      }
    }
    const shellZ = order.indexOf(this.options.shellView);
    return {
      full,
      chrome: { z: (shellZ >= 0 ? shellZ : order.length) * 2 + 3, height: Math.max(0, this.shellBounds.height), visible: this.chromeVisible },
      pool: { app: this.capacity("app"), web: this.capacity("web") },
      ...(this.retiredSpares.size ? { retiredSpares: [...this.retiredSpares.keys()] } : {}),
      spareSize: { width: Math.max(1, width), height: Math.max(1, height - Math.max(0, this.shellBounds.height)) },
      instant: full ? this.options.instantTabs?.() ?? [] : [],
      items,
    };
  }

  private nativeShows(view: View, width: number, height: number): boolean {
    try { return view.getVisible() && onScreen(view.getBounds(), width, height); } catch { return false; }
  }

  private applyNativeShellBounds(full: boolean): void {
    const window = this.options.window;
    if (window.isDestroyed()) return;
    const [width = 1, height = 1] = window.getContentSize();
    const target = full ? { x: 0, y: 0, width, height } : this.shellBounds;
    const current = this.options.shellView.getBounds();
    this.full = full;
    if (current.x !== target.x || current.y !== target.y || current.width !== target.width || current.height !== target.height) {
      this.options.shellView.setBounds(target);
    }
  }

  /** The shell sits above native page content and below native overlays. */
  private placeShell(): void {
    const native = this.native();
    const children = native.children;
    const shell = this.options.shellView;
    let content = 0;
    for (const child of children) if (child !== shell && this.nativeContent.has(child)) content++;
    const current = children.indexOf(shell);
    // Every native content view must be below the shell, every other view above.
    const ordered = current >= 0 && children.slice(0, current).every(child => this.nativeContent.has(child)) &&
      children.slice(current + 1).every(child => !this.nativeContent.has(child));
    if (ordered) return;
    native.addChildView(shell, Math.min(content, current >= 0 ? children.length - 1 : children.length));
  }

  private placeNativeContent(view: View): void {
    const native = this.native();
    const shell = this.options.shellView;
    const children = native.children;
    const shellAt = children.indexOf(shell);
    if (shellAt < 0) { native.addChildView(view); return; }
    const already = children.indexOf(view);
    // Beneath the shell, above the other native content (i.e. "raised").
    const target = already >= 0 && already < shellAt ? shellAt - 1 : shellAt;
    if (already !== target) native.addChildView(view, target);
  }
}

function onScreen(bounds: Rectangle, width: number, height: number): boolean {
  const x = Math.max(0, bounds.x), y = Math.max(0, bounds.y);
  const right = Math.min(width, bounds.x + bounds.width), bottom = Math.min(height, bounds.y + bounds.height);
  const area = Math.max(0, right - x) * Math.max(0, bottom - y);
  // Parked views keep a pixel or two inside the window; that is not "showing".
  return area >= Math.max(1, width * height) * 0.25;
}

/**
 * A native page over most of a guest hides it. The guest could only be drawn
 * over the native page (the shell is above all native content), so rather than
 * cover a website with the browser chrome beneath it, the chrome steps aside.
 */
const OCCLUDES = 0.6;

function covers(outer: Rectangle, inner: Rectangle, fraction = 0.9): boolean {
  const x = Math.max(outer.x, inner.x), y = Math.max(outer.y, inner.y);
  const right = Math.min(outer.x + outer.width, inner.x + inner.width);
  const bottom = Math.min(outer.y + outer.height, inner.y + inner.height);
  const overlap = Math.max(0, right - x) * Math.max(0, bottom - y);
  return overlap >= inner.width * inner.height * fraction;
}

/** The default session for app guests, the browser profile for website guests. */
export function surfaceSession(kind: SurfaceKind, browserPartition: string): Electron.Session {
  return kind === "web" ? session.fromPartition(browserPartition) : session.defaultSession;
}
