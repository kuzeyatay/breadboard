import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { Client } from "./client";
import { problem } from "./client";
import type { Home, Route, Tab, Tasks } from "../types";
import { useAppForeground } from "./appState";
import type { savedItems } from "./reading-list";

export type Session = {
  client: Client;
  status: "connecting" | "connected" | "offline";
  home?: Home;
  tasks?: Tasks;
  error: string;
  taskError: string;
  loading: boolean;
  saved: Awaited<ReturnType<typeof savedItems>>;
  refresh: () => Promise<void>;
  updateSaved: () => Promise<void>;
  open: (route: Route) => void;
  replace: (route: Route) => void;
  back: () => void;
  guardBack: (guard: (() => void) | null) => void;
  tab: (tab: Tab) => void;
  disconnect: () => void;
};
export const SessionContext = createContext<Session | null>(null);
// UIKit keeps the previous screen mounted for interactive back gestures.
// Other platforms suspend hidden pages with React Activity.
export const ScreenFocus = createContext(true);
export function useScreenFocus() {
  return useContext(ScreenFocus);
}
export function useSession() {
  const context = useContext(SessionContext);
  if (!context) throw new Error("Missing paired device.");
  return context;
}

// Keep the current view mounted during refresh. A slow response from a previous
// screen must never replace a new selection or reset the reader's scroll.
export function useResource<T>(path: string | null, interval = 0) {
  const { client } = useSession();
  const foreground = useAppForeground();
  const focused = useScreenFocus();
  const [seq, setSeq] = useState(0);
  const refresh = useCallback(() => setSeq(n => n + 1), []);
  const [result, setResult] = useState<{ path: string; data: T }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(!!path);
  useEffect(() => {
    if (!path || !foreground || !focused) { setLoading(false); return; }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (first: boolean) => {
      if (first) setLoading(true);
      try {
        const data = await client.get<T>(path, controller.signal, seq === 0);
        if (controller.signal.aborted) return;
        setResult(previous => previous?.path === path && previous.data === data ? previous : { path, data });
        setError("");
      } catch (e) {
        if (!controller.signal.aborted) setError(problem(e));
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          if (interval) timer = setTimeout(() => void read(false), interval);
        }
      }
    };
    setError("");
    void read(true);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [client, foreground, focused, path, seq, interval]);
  return { data: result?.path === path ? result?.data : undefined, loading, error, refresh };
}
