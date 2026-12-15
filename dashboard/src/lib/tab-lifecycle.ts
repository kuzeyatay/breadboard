import { AUTH_CHANGED_EVENT } from "./auth-events.ts";
import { hasQueuedFollowUps } from "./chat-follow-up-queue.ts";
import { beginInteraction } from "./performance/client.ts";
import type { InteractionHandle, InteractionOutcome } from "./performance/interaction-trace.ts";
import { onPresentationChange, pageCanRestore, pagePresented, setPageSleeping } from "./presented-work.ts";

export type TabRecord = {
  version: 1;
  revision: string;
  panel?: string;
  thread?: string;
  anchor?: string;
  offset?: number;
  page?: number;
  zoom?: number;
  focus?: string;
};

const identifiers = new Set(["revision", "panel", "thread", "anchor", "focus"]);
export function validTabRecord(value: unknown): value is TabRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.revision !== "string") return false;
  return Object.entries(record).every(([key, field]) => {
    if (identifiers.has(key)) return typeof field === "string" && /^[A-Za-z0-9._:-]{1,192}$/.test(field);
    if (typeof field !== "number" || !Number.isFinite(field)) return false;
    if (key === "page") return Number.isInteger(field) && field >= 1 && field <= 10_000_000;
    if (key === "offset") return Math.abs(field) <= 100_000_000;
    if (key === "zoom") return field >= 0.1 && field <= 20;
    return key === "version";
  });
}

export interface TabOwner {
  // An empty Garden can be safe to unload even without a transcript anchor.
  // Other owners use their normal snapshot safety checks.
  canDiscard?: () => boolean;
  snapshot: () => TabRecord | null;
  // An optional read-only hint. A hint never authorizes a restore or a write.
  prepareRestore?: (state: TabRecord, signal: AbortSignal) => void;
  restore: (state: TabRecord) => boolean;
  sleep?: () => void;
  // Settings has many independently saving controls. Keep the whole page
  // resident once the person has changed one of them.
  protectControls?: boolean;
}

interface Lifecycle {
  canDiscard(): boolean;
  snapshot(): TabRecord | null;
  restore(record: unknown): boolean;
  setSleeping(value: boolean): boolean;
}

declare global {
  interface Window { __breadboardTabLifecycle?: Lifecycle }
}

function busy() {
  return document.pictureInPictureElement || document.fullscreenElement || document.pointerLockElement ||
    hasQueuedFollowUps() ||
    document.querySelector('[aria-busy="true"], [data-tab-keepalive="true"], [role="dialog"], dialog[open]') ||
    document.getSelection()?.isCollapsed === false ||
    [...document.querySelectorAll("video,audio")].some(node => node instanceof HTMLMediaElement && !node.paused && !node.ended) ||
    [...document.querySelectorAll("input[type=file]")].some(node => node instanceof HTMLInputElement && node.files?.length);
}

export function installTabLifecycle(owner: () => TabOwner | null) {
  let valid = true;
  let interacted = performance.getEntriesByType("first-input").length > 0;
  let edited = false;
  let composing = false;
  let restored = false;
  const path = location.pathname;
  // The host can retry while React hydrates. Measure a single operation from
  // the first probe that reaches this document, without retaining its payload.
  let restoreTrace: InteractionHandle | undefined;
  let deadline: number | undefined;
  let preparation: AbortController | undefined;
  const finishRestore = (outcome: InteractionOutcome) => {
    preparation?.abort();
    preparation = undefined;
    if (deadline !== undefined) window.clearTimeout(deadline);
    deadline = undefined;
    restoreTrace?.end(outcome);
  };
  const interact = (event: Event) => {
    if (!interacted && (restoreTrace?.open || preparation)) finishRestore("cancelled");
    interacted = true;
    if (event.type === "compositionstart" || event.type === "compositionend") composing = event.type === "compositionstart";
    if (event.type === "beforeinput" || event.type === "input" || event.type === "change" || event.type === "submit" ||
        (event.type === "click" && event.target instanceof Element && event.target.closest("button,[role=button]"))) {
      edited = true;
    }
  };
  const invalidate = () => { valid = false; finishRestore("cancelled"); wake(false); };
  const storage = (event: StorageEvent) => { if (event.key === "nextauth.message") invalidate(); };
  let wakeFailed = false;
  const wake = (measure = true) => {
    // A shell acknowledgement can arrive after the visibility signal.
    if (!document.documentElement.dataset.breadboardSleeping) return !wakeFailed;
    const trace = measure ? beginInteraction("document-wake") : null;
    try {
      delete document.documentElement.dataset.breadboardSleeping;
      setPageSleeping(false);
      trace?.mark("work-resumed");
      trace?.end("usable");
      wakeFailed = false;
      return true;
    } catch {
      wakeFailed = true;
      trace?.end("failed");
      return false;
    }
  };
  const unsubscribe = onPresentationChange(presented => {
    if (presented) wake();
    else {
      finishRestore("cancelled");
      restoreTrace = undefined;
    }
  });
  const events = ["pointerdown", "keydown", "touchstart", "wheel", "compositionstart", "compositionend",
    "beforeinput", "input", "change", "submit", "click"];
  for (const event of events) window.addEventListener(event, interact, { capture: true, passive: true });
  window.addEventListener(AUTH_CHANGED_EVENT, invalidate);
  window.addEventListener("storage", storage);
  function idleOwner() {
    const page = owner();
    if (!valid || !page || composing || location.pathname !== path || (page.protectControls && edited) || busy()) return null;
    return page;
  }
  function snapshotFor(page: TabOwner | null) {
    if (!page) return null;
    const record = page.snapshot();
    // A control whose focus the page cannot restore must stay mounted.
    if (!record?.focus && document.activeElement?.matches("input,textarea,select,[contenteditable=true]")) return null;
    return validTabRecord(record) ? record : null;
  }
  const lifecycle: Lifecycle = {
    canDiscard() {
      // The desktop asks even with state restoration disabled. Pending
      // writes and queued work are invisible to its generic DOM probe.
      const page = idleOwner();
      if (!page) return false;
      return page.canDiscard ? page.canDiscard() === true : snapshotFor(page) !== null;
    },
    snapshot() { return snapshotFor(idleOwner()); },
    restore(record) {
      if (restored || !pageCanRestore()) return false;
      restoreTrace ??= beginInteraction("document-restore");
      try {
        if (interacted || !valid || location.pathname !== path) {
          finishRestore("cancelled");
          return false;
        }
        if (!validTabRecord(record)) {
          finishRestore("failed");
          return false;
        }
        const page = idleOwner();
        const current = snapshotFor(page);
        if (!current && page?.prepareRestore && !preparation) {
          preparation = new AbortController();
          page.prepareRestore(record, preparation.signal);
        }
        if (current) {
          if (current.revision !== record.revision || current.thread !== record.thread) {
            finishRestore("failed");
            return false;
          }
          restoreTrace.mark("owner-ready");
          if (owner()?.restore(record) === true) {
            restored = true;
            restoreTrace.mark("state-applied");
            finishRestore("usable");
            return true;
          }
        }
        // The host's retries span ~4.35 s. End diagnostics and cancel any
        // pending read-only hint. This never schedules another restore.
        if ((restoreTrace.open || preparation) && deadline === undefined) {
          deadline = window.setTimeout(() => finishRestore("timeout"), 6_000);
        }
        return false;
      } catch {
        finishRestore("failed");
        return false;
      }
    },
    setSleeping(value) {
      if (!value) return wake();
      if (document.documentElement.dataset.breadboardSleeping) return !pagePresented() && snapshotFor(idleOwner()) !== null;
      const trace = beginInteraction("document-sleep", { background: true });
      try {
        if (pagePresented() || !snapshotFor(idleOwner())) {
          trace.end("cancelled");
          return false;
        }
        document.documentElement.dataset.breadboardSleeping = "true";
        setPageSleeping(true);
        trace.mark("work-suspended");
        owner()?.sleep?.();
        trace.end("usable");
        return true;
      } catch {
        wake(false);
        trace.end("failed");
        return false;
      }
    },
  };
  window.__breadboardTabLifecycle = lifecycle;
  return () => {
    valid = false;
    finishRestore("cancelled");
    unsubscribe();
    for (const event of events) window.removeEventListener(event, interact, true);
    window.removeEventListener(AUTH_CHANGED_EVENT, invalidate);
    window.removeEventListener("storage", storage);
    if (window.__breadboardTabLifecycle === lifecycle) {
      wake(false);
      delete window.__breadboardTabLifecycle;
    }
  };
}
