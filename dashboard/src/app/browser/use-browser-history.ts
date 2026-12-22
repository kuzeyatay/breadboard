"use client";

import { useReducer, useSyncExternalStore } from "react";
import { browserHistoryStore } from "./browser-history-store";

const inactive = () => () => {};

export function useBrowserHistory(scope?: "suggestions", enabled = true) {
  const store = browserHistoryStore(scope);
  const state = useSyncExternalStore(
    enabled ? store.subscribe : inactive,
    enabled ? store.getSnapshot : store.getServerSnapshot,
    store.getServerSnapshot,
  );
  const [, reconnect] = useReducer(value => value + 1, 0);
  const retry = () => {
    if (browserHistoryStore(scope) !== store) reconnect();
    else void store.retry();
  };
  return { ...state, command: store.command, retry };
}
