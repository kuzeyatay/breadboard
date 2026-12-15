import type { ChatNotificationTarget } from './chat-notification-inbox';
import type { DesktopTabsState } from './desktop-browser-tabs';
import { listenToTabState } from './desktop-tab-events.ts';
import { isNotificationElementVisible, visibleNotificationMessageKeys, notificationHostWindows, setNotificationVisibleRects } from './chat-notification-visibility.ts';
import { acknowledgeVisibleChatMessages } from './chat-notification-receipts.ts';

// Only live viewing state is shared here. Read/dismissed notifications still
// belong to the account's server-side inbox. Abandoned leases expire quickly.
const STORAGE_PREFIX = 'breadboard:notification-view:v1:';
const HEARTBEAT_MS = 4_000;
const LEASE_MS = 15_000;
type ViewLease = { targets: ChatNotificationTarget[]; inlineSelectionIds?: string[]; expiresAt: number };
let targets: ChatNotificationTarget[] = [];
const inlineSelections = new Map<symbol, { id: string; element?: HTMLElement }>();
let desktopState: DesktopTabsState | undefined;
let pageHidden = false;
let storageKey: string | undefined;
let stop: (() => void) | undefined;
const listeners = new Set<() => void>();
let targetSnapshot: ChatNotificationTarget[] | undefined;

export function isNotificationPageActive(): boolean {
  if (typeof document === 'undefined' || pageHidden) return false;
  // Focus is not presence: a focused Breadboard on one monitor while the person
  // works on another must still notify. Older shells only report focus.
  const windowFocused = desktopState?.windowAttended ?? desktopState?.windowFocused;
  if (desktopState?.notificationVisibleRects !== undefined) {
    const presented = desktopState.notificationPageVisible ?? (desktopState.selfId != null &&
      (desktopState.visibleIds ?? [desktopState.visibleId !== undefined ? desktopState.visibleId : desktopState.activeId]).includes(desktopState.selfId));
    // Uncovered pixels prove the answer *can* be seen, not that anyone is
    // looking. A Breadboard window beside the app that has focus still gets
    // the OS alert and the chime; focusing it retires the notice.
    return presented && windowFocused !== false && desktopState.notificationVisibleRects.length > 0;
  }
  if (desktopState?.notificationPageVisible !== undefined) {
    return desktopState.notificationPageVisible && windowFocused === true;
  }
  // Focus can be in native browser content, the address bar, or the overlay;
  // document.hasFocus() alone misidentifies all of those desktop cases.
  if (desktopState?.selfId != null) {
    const visible = desktopState.visibleIds ?? [desktopState.visibleId !== undefined
      ? desktopState.visibleId : desktopState.activeId];
    return visible.includes(desktopState.selfId) &&
      windowFocused !== false;
  }
  return document.visibilityState === 'visible' && (notificationHostWindows().at(-1)?.document ?? document).hasFocus();
}

// On screen in an attended window is not proof anyone read it: the person may
// have sent a message and turned to their phone or another monitor while the
// answer finished. An answer (or a whole chat, or an Ask Here card) counts as
// seen only after input in this page while it was on screen. Until then the
// notice stays; the next scroll, key or mouse move over the page retires it.
let lastInputAt = 0;
let lastTrustedInput = 0;
let lastAttendancePost = 0;

// The trusted overlay can still show Windows alerts over a different app.
// In a browser require real input in a foreground page. Neither signal marks
// a message read or changes whether a Windows notification should appear.
function reportAttendance() {
  const now = Date.now();
  if (now - lastAttendancePost < 7_000 || pageHidden) return;
  if (!desktopState?.desktopNotificationsActive) {
    if (!isNotificationPageActive()) return;
    if (desktopState?.windowAttended !== true && (!lastTrustedInput || now - lastTrustedInput >= 90_000)) return;
  }
  lastAttendancePost = now;
  void fetch('/api/chat-notifications', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attended: true }), priority: 'low', signal: AbortSignal.timeout(4_000),
  }).catch(() => { /* An unreachable dashboard simply lets the lease expire. */ });
}

let awaitingInput = false;
type VisibleSpan = { since: number; lastSeen: number };
const targetVisibleSince = new Map<string, VisibleSpan>();
const inlineVisibleSince = new Map<string, VisibleSpan>();
// A view re-registering on a re-render, or a frame of virtualizer layout,
// is not leaving the screen.
const VISIBLE_GAP_MS = 1_000;
// Opening a whole chat or panel is itself a click or key press. Individual
// answers get no such credit: one can start streaming a moment after Enter,
// while the person is already turning away.
const OPENED_BY_INPUT_MS = 1_000;

function seenWhileVisible(visibleSince: Map<string, VisibleSpan>, key: string, now: number, live: Set<string>, openedByInput = false): boolean {
  live.add(key);
  let span = visibleSince.get(key);
  if (!span) {
    const since = openedByInput && now - lastInputAt < OPENED_BY_INPUT_MS ? lastInputAt - 1 : now;
    visibleSince.set(key, span = { since, lastSeen: now });
  }
  span.lastSeen = now;
  if (lastInputAt > span.since) return true;
  awaitingInput = true;
  return false;
}

function prune(visibleSince: Map<string, VisibleSpan>, live: Set<string>, now: number): void {
  for (const [key, span] of visibleSince) if (!live.has(key) && now - span.lastSeen > VISIBLE_GAP_MS) visibleSince.delete(key);
}

function currentTargets(): ChatNotificationTarget[] {
  if (!isNotificationPageActive()) {
    targetVisibleSince.clear();
    return [];
  }
  if (targetSnapshot) return targetSnapshot;
  // One geometry read per JS turn, shared by toast, voice and unread consumers.
  queueMicrotask(() => { targetSnapshot = undefined; });
  const now = Date.now();
  const live = new Set<string>();
  const seen: ChatNotificationTarget[] = [];
  for (const target of targets) {
    const targetKey = JSON.stringify([target.surface, target.gardenSlug, target.chatId, target.conversationId]);
    if (!target.observeMessages) {
      if (seenWhileVisible(targetVisibleSince, targetKey, now, live, true)) seen.push(target);
      continue;
    }
    const visibleMessageKeys = visibleNotificationMessageKeys([
      target.surface === 'garden_chat' ? `garden_chat:${target.gardenSlug}:${target.chatId}` : `dashboard_terminal:${target.chatId}`,
      ...(target.conversationId ? [`dashboard_terminal:${target.conversationId}`] : []),
    ]).filter(key => seenWhileVisible(targetVisibleSince, `${targetKey}:${key}`, now, live));
    seen.push({ ...target, visibleMessageKeys });
  }
  prune(targetVisibleSince, live, now);
  return targetSnapshot = seen;
}

function currentInlineSelections(): string[] {
  if (!isNotificationPageActive()) {
    inlineVisibleSince.clear();
    return [];
  }
  const now = Date.now();
  const live = new Set<string>();
  const seen = [...inlineSelections.values()]
    .filter(view => !view.element || isNotificationElementVisible(view.element))
    .map(view => view.id)
    .filter(id => seenWhileVisible(inlineVisibleSince, id, now, live));
  prune(inlineVisibleSince, live, now);
  return seen;
}

function changed(): void {
  for (const listener of listeners) listener();
}

// Scroll/mutation frames publish ~60x/s. Writing the lease each time fired a
// `storage` event in every other open tab and re-ran every listener, so a
// scrolling chat taxed the whole app. Only an actual change (or the
// heartbeat, which renews the lease) writes and notifies.
let lastPublished: string | undefined;
let lastWrittenAt = 0;

function publish(): void {
  publishLease(false);
}

function publishLease(heartbeat: boolean): void {
  if (!storageKey) return;
  if (heartbeat) reportAttendance();
  targetSnapshot = undefined;
  awaitingInput = false;
  const visibleTargets = currentTargets();
  acknowledgeVisibleChatMessages(visibleTargets);
  const active = (targets.length > 0 || inlineSelections.size > 0) && isNotificationPageActive();
  const inlineSelectionIds = active ? currentInlineSelections() : [];
  const signature = active ? JSON.stringify([visibleTargets, inlineSelectionIds]) : '';
  const unchanged = signature === lastPublished;
  if (unchanged && !heartbeat && (!active || Date.now() - lastWrittenAt < HEARTBEAT_MS)) return;
  lastPublished = signature;
  lastWrittenAt = Date.now();
  try {
    if (active) {
      window.localStorage.setItem(storageKey, JSON.stringify({
        targets: visibleTargets, inlineSelectionIds, expiresAt: Date.now() + LEASE_MS,
      } satisfies ViewLease));
    } else if (!unchanged || heartbeat) {
      window.localStorage.removeItem(storageKey);
    }
  } catch { /* Local suppression still works when storage is unavailable. */ }
  changed();
}

function start(): void {
  if (stop || typeof window === 'undefined') return;
  const id = window.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  storageKey = `${STORAGE_PREFIX}${id}`;
  const onHide = () => { pageHidden = true; publish(); };
  const onShow = () => { pageHidden = false; publish(); };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(STORAGE_PREFIX)) changed();
  };
  window.addEventListener('focus', publish);
  window.addEventListener('blur', publish);
  window.addEventListener('pagehide', onHide);
  window.addEventListener('pageshow', onShow);
  window.addEventListener('storage', onStorage);
  document.addEventListener('visibilitychange', publish);
  // Scrolls, virtualization, drawers and modal covers can change what is seen
  // without changing the selected chat. Coalesce geometry work into one frame.
  let frame = 0;
  const schedule = () => { if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; publish(); }); };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'inert', 'open', 'data-notification-chat', 'data-notification-message'] });
  document.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  document.addEventListener('transitionend', schedule, true);
  document.addEventListener('animationend', schedule, true);
  const timer = window.setInterval(() => publishLease(true), HEARTBEAT_MS);
  const hosts = notificationHostWindows();
  // Input over this page is the proof that someone is looking at it. Only
  // republish when something on screen is waiting for that proof.
  const inputEvents = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;
  const onInput = (event: Event) => {
    lastInputAt = Date.now();
    if (event.isTrusted) {
      lastTrustedInput = lastInputAt;
      reportAttendance();
    }
    if (awaitingInput) schedule();
  };
  for (const host of hosts) for (const type of inputEvents) host.addEventListener(type, onInput, { capture: true, passive: true });
  for (const host of hosts.slice(1)) {
    host.addEventListener('focus', publish);
    host.addEventListener('blur', publish);
    host.addEventListener('scroll', schedule, true);
    host.addEventListener('resize', schedule);
    host.document.addEventListener('visibilitychange', publish);
  }
  type VisibilityHost = Window & {
    breadboardNotificationVisibility?: {
      getState: () => Promise<DesktopTabsState>;
      onState: (callback: (state: DesktopTabsState) => void) => () => void;
    };
    breadboardDesktop?: {
      getTabsState?: () => Promise<DesktopTabsState>;
      onTabsState?: (callback: (state: DesktopTabsState) => void) => () => void;
    };
  };
  const desktopHost = hosts.find(host => (host as VisibilityHost).breadboardNotificationVisibility || (host as VisibilityHost).breadboardDesktop);
  const standalone = (desktopHost as VisibilityHost | undefined)?.breadboardNotificationVisibility;
  const desktop = standalone ? { getTabsState: standalone.getState, onTabsState: standalone.onState }
    : (desktopHost as VisibilityHost | undefined)?.breadboardDesktop;
  let disposed = false;
  let receivedState = false;
  const unsubscribe = listenToTabState(desktop, (state) => {
    receivedState = true;
    desktopState = state;
    if (state.windowAttended || state.desktopNotificationsActive) reportAttendance();
    if (desktopHost) setNotificationVisibleRects(desktopHost, state.notificationVisibleRects);
    publish();
  });
  void desktop?.getTabsState?.().then((state) => {
    if (disposed || receivedState) return;
    desktopState = state;
    if (state.windowAttended || state.desktopNotificationsActive) reportAttendance();
    if (desktopHost) setNotificationVisibleRects(desktopHost, state.notificationVisibleRects);
    publish();
  }).catch(() => undefined);
  stop = () => {
    disposed = true;
    unsubscribe?.();
    window.clearInterval(timer);
    window.cancelAnimationFrame(frame);
    observer.disconnect();
    for (const host of hosts) for (const type of inputEvents) host.removeEventListener(type, onInput, { capture: true });
    targetVisibleSince.clear();
    inlineVisibleSince.clear();
    for (const host of hosts.slice(1)) {
      host.removeEventListener('focus', publish);
      host.removeEventListener('blur', publish);
      host.removeEventListener('scroll', schedule, true);
      host.removeEventListener('resize', schedule);
      host.document.removeEventListener('visibilitychange', publish);
    }
    document.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule);
    document.removeEventListener('transitionend', schedule, true);
    document.removeEventListener('animationend', schedule, true);
    window.removeEventListener('focus', publish);
    window.removeEventListener('blur', publish);
    window.removeEventListener('pagehide', onHide);
    window.removeEventListener('pageshow', onShow);
    window.removeEventListener('storage', onStorage);
    document.removeEventListener('visibilitychange', publish);
    try { window.localStorage.removeItem(storageKey!); } catch { /* optional storage */ }
    desktopState = undefined;
    lastTrustedInput = lastAttendancePost = 0;
    if (desktopHost) setNotificationVisibleRects(desktopHost, undefined);
    storageKey = undefined;
    lastPublished = undefined;
    pageHidden = false;
    stop = undefined;
  };
  publish();
}

function stopIfUnused(): void {
  if (!targets.length && !inlineSelections.size && !listeners.size) stop?.();
}

/** A visible Ask Here answer may belong to a conversation outside the main chat. */
export function registerInlineSelectionNotificationView(selectionId: string, element?: HTMLElement): () => void {
  const owner = Symbol(selectionId);
  inlineSelections.set(owner, { id: selectionId, element });
  start();
  publish();
  return () => { inlineSelections.delete(owner); publish(); stopIfUnused(); };
}

export function setNotificationViewTargets(next: ChatNotificationTarget[]): void {
  targets = next;
  start();
  publish();
  stopIfUnused();
}

export function subscribeNotificationViews(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); stopIfUnused(); };
}

// Read the other windows once per synchronous inbox pass. Never append their
// targets to currentTargets(): its array is shared by local readers this turn.
function readOtherViews() {
  const viewed: unknown[] = [];
  const selections = new Set<string>();
  if (typeof window === 'undefined') return { viewed, selections };
  try {
    const storage = window.localStorage;
    const now = Date.now();
    for (let index = 0, length = storage.length; index < length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(STORAGE_PREFIX) || key === storageKey) continue;
      try {
        const lease = JSON.parse(storage.getItem(key) ?? 'null') as ViewLease | null;
        if (!lease || !Number.isFinite(lease.expiresAt) ||
            lease.expiresAt <= now || lease.expiresAt > now + LEASE_MS) continue;
        if (Array.isArray(lease.targets)) viewed.push(...lease.targets);
        if (Array.isArray(lease.inlineSelectionIds)) {
          for (const id of lease.inlineSelectionIds) if (typeof id === 'string') selections.add(id);
        }
      } catch { /* Ignore incomplete or stale leases from another renderer. */ }
    }
  } catch { /* Local suppression still works without storage. */ }
  return { viewed, selections };
}

/** Read synchronously before displaying an inbox response, including in a
 * newly created overlay that missed the page's original opened event. */
export function readNotificationViews() {
  const local = currentTargets();
  const { viewed, selections } = readOtherViews();
  let localSelections: string[] | undefined;
  return {
    targets: [...local, ...viewed],
    includesSelection(id: string) {
      localSelections ??= currentInlineSelections();
      return localSelections.includes(id) || selections.has(id);
    },
  };
}

export function readNotificationViewTargets(): unknown[] {
  return readNotificationViews().targets;
}

/** Includes visible answers in other renderers, such as the native toast overlay. */
export function isInlineSelectionNotificationViewed(selectionId: string): boolean {
  return currentInlineSelections().includes(selectionId) || readOtherViews().selections.has(selectionId);
}
