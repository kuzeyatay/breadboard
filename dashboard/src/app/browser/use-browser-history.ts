"use client";

import { useReducer, useSyncExternalStore } from "react";
import { browserHistoryStore } from "./browser-history-store";

export function useBrowserHistory() {
  const store = browserHistoryStore();
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  const [, reconnect] = useReducer(value => value + 1, 0);
  const retry = () => {
    if (browserHistoryStore() !== store) reconnect();
    else void store.retry();
  };
  return { ...state, command: store.command, retry };
}
