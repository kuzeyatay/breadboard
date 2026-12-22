"use client";

import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import {
  getDesktopTabsSnapshot,
  subscribeDesktopTabs,
  type DesktopTabsState,
} from "@/lib/desktop-browser-tabs";

function serverSnapshot(): DesktopTabsState | null {
  return null;
}

/**
 * The tabs of the desktop window this page is in, or null in a browser and
 * before the shell has answered. Every subscriber shares one subscription.
 */
export const DesktopTabIdentityContext = createContext<number | undefined>(undefined);

export function useDesktopTabs(): DesktopTabsState | null {
  const identity = useContext(DesktopTabIdentityContext);
  const state = useSyncExternalStore(subscribeDesktopTabs, getDesktopTabsSnapshot, serverSnapshot);
  return state && identity !== undefined ? { ...state, selfId: identity } : state;
}

// Returning a primitive keeps a cloned IPC snapshot from repainting every
// retained page. A null result still distinguishes a missing first snapshot.
export function useDesktopTabFlag(select: (tabs: DesktopTabsState, selfId: DesktopTabsState["selfId"]) => boolean) {
  const identity = useContext(DesktopTabIdentityContext);
  return useSyncExternalStore(subscribeDesktopTabs, () => {
    const state = getDesktopTabsSnapshot();
    return state && select(state, identity ?? state.selfId);
  }, () => null);
}

// Navigation needs the current generation and presentation revision only
// when input arrives. Read once before any asynchronous save or confirmation.
export function useDesktopTabsForAction() {
  const identity = useContext(DesktopTabIdentityContext);
  useDesktopTabsReady();
  return useCallback(() => {
    const state = getDesktopTabsSnapshot();
    return state && identity !== undefined ? { ...state, selfId: identity } : state;
  }, [identity]);
}

// Saved items only need to retry initialization when the bridge becomes
// available. A new clone of the tab list is not a new connection.
export function useDesktopTabsReady(): boolean {
  return useSyncExternalStore(subscribeDesktopTabs, () => getDesktopTabsSnapshot() !== null, () => false);
}

// A closed overlay still clears the native clip on mount and when ownership
// changes. Only an open one needs to remeasure on a presentation revision.
export function useDesktopToolbarTarget(open: boolean) {
  const identity = useContext(DesktopTabIdentityContext);
  const read = useMemo(() => {
    let target: { targetTabId?: number; generation?: number; presentationRevision?: number } | null = null;
    return () => {
      const state = getDesktopTabsSnapshot();
      if (!state) return null;
      const targetTabId = identity ?? state.selfId ?? state.activeId ?? undefined;
      const generation = state.tabs.find(tab => tab.id === targetTabId)?.generation;
      if (!target || target.targetTabId !== targetTabId || target.generation !== generation ||
          (open && target.presentationRevision !== state.presentationRevision)) {
        target = { targetTabId, generation, presentationRevision: state.presentationRevision };
      }
      return target;
    };
  }, [identity, open]);
  return useSyncExternalStore(subscribeDesktopTabs, read, () => null);
}

// A persistent window draws its own caption. The inert spacer in each page
// only needs to know when ownership moves between the shell and the page.
export function usePersistentDesktopShell(): boolean {
  return useSyncExternalStore(subscribeDesktopTabs, () => getDesktopTabsSnapshot()?.persistentShell === true, () => false);
}

const noProgress = {
  persistent: false, pending: false, id: undefined as number | undefined,
  generation: undefined as number | undefined, ticket: undefined as number | undefined,
};

/** Project only the fields used for page loading and the restore handshake.
 * The reader belongs to one identity. Keep no references to tab lists. */
export function useDesktopNavigationProgress() {
  const identity = useContext(DesktopTabIdentityContext);
  const read = useMemo(() => {
    let previous = noProgress;
    return () => {
      const state = getDesktopTabsSnapshot();
      const selfId = identity ?? state?.selfId;
      const page = state?.tabs.find(tab => tab.id === selfId);
      const persistent = state?.persistentShell === true;
      const pending = !persistent && state?.navigationPending === true;
      const ticket = state?.restoreTicket;
      if (previous.persistent !== persistent || previous.pending !== pending ||
          previous.id !== page?.id || previous.generation !== page?.generation || previous.ticket !== ticket) {
        previous = { persistent, pending, id: page?.id, generation: page?.generation, ticket };
      }
      return previous;
    };
  }, [identity]);
  return useSyncExternalStore(subscribeDesktopTabs, read, () => noProgress);
}

/** Whether "Open in new tab" can mean a tab of this window. */
export function useDesktopTabsEnabled(): boolean {
  return useSyncExternalStore(subscribeDesktopTabs, tabsEnabled, () => false);
}

function tabsEnabled(): boolean {
  return getDesktopTabsSnapshot()?.enabled === true;
}
