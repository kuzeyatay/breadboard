"use client";

import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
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
