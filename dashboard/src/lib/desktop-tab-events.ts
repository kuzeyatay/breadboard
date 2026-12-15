import type { DesktopTabsBridge, DesktopTabsState } from "./desktop-browser-tabs.ts";
import { measureTabEvents, shareTabEvents } from "./resource-experiments.ts";

type Source = Partial<Pick<DesktopTabsBridge, "onTabsState">>;
type Listener = (state: DesktopTabsState) => void;
type Channel = { listeners: Set<Listener>; stop?: () => void };
const channels = new WeakMap<Source, Channel>();
let share = shareTabEvents;
let measured = false;

// Every callback registered across the isolated preload bridge receives its
// own copy of the entire tab strip. Cross once per update, then notify the
// readers in this document synchronously. Never cache or replay state here.
export function listenToTabState(source: Source | undefined, listener: Listener): () => void {
  if (!source?.onTabsState) return () => {};
  if (measureTabEvents && !measured && typeof window !== "undefined") {
    share = window.localStorage.getItem("breadboard:qa-tab-events") !== "0";
    Object.defineProperty(window, "__breadboardQaSharedTabEvents", { value: share, configurable: true });
    measured = true;
  }
  if (!share) return source.onTabsState(listener);
  let current = channels.get(source);
  const receive: Listener = state => listener(state);
  if (!current) {
    const channel: Channel = { listeners: new Set([receive]) };
    channels.set(source, channel);
    try {
      channel.stop = source.onTabsState(state => {
        for (const notify of [...channel.listeners]) {
          if (!channel.listeners.has(notify)) continue;
          try { notify(state); }
          catch (error) { globalThis.reportError(error); }
        }
      });
    } catch (error) {
      channels.delete(source);
      channel.listeners.clear();
      throw error;
    }
    current = channel;
  } else current.listeners.add(receive);

  const channel = current;
  return () => {
    if (!channel.listeners.delete(receive) || channel.listeners.size) return;
    channels.delete(source);
    channel.stop?.();
  };
}
