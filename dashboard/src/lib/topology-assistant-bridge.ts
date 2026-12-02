/** Messages between the Explore drawer and the visible Quartz map, in either frame order. */
export type MapAction =
  | { kind: "suggestions" | "clear" }
  | { kind: "begin"; turn: string; question: string }
  | { kind: "answer"; turn: string; text: string; sources: string[] }
  | { kind: "finish"; turn: string };

export interface MapReply {
  suggestions?: string[];
  context?: string;
  answer?: string;
}

export const MAP_REQUEST = "breadboard:map-assistant-request";
export const MAP_CHANGED = "breadboard:map-assistant-changed";
export type MapPeer = { window: Window; origin: string };

export function dispatchMapAction(action: MapAction): MapReply {
  const surfaces = Array.from(document.querySelectorAll<HTMLElement>("[data-assistant-map]"));
  const visible = surfaces.filter(surface => surface.isConnected && surface.clientWidth && surface.clientHeight && surface.checkVisibility?.() !== false);
  const graph = visible.find(surface => surface.classList.contains("global-graph-container")) ?? visible[0];
  const detail = { action, reply: {} as MapReply };
  graph?.dispatchEvent(new CustomEvent(MAP_REQUEST, { detail }));
  return detail.reply;
}

export function requestMap(action: MapAction, peer?: MapPeer | null): Promise<MapReply> {
  if (!peer) return Promise.resolve(dispatchMapAction(action));
  if (action.kind !== "suggestions" && action.kind !== "begin") {
    peer.window.postMessage({ type: MAP_REQUEST, action }, peer.origin);
    return Promise.resolve({});
  }
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = (reply: MapReply) => { clearTimeout(timer); channel.port1.close(); resolve(reply); };
    const timer = setTimeout(() => finish({}), 600);
    channel.port1.onmessage = event => finish(event.data ?? {});
    peer.window.postMessage({ type: MAP_REQUEST, action }, peer.origin, [channel.port2]);
  });
}

/** Coalesce provider chunks, but always deliver the last text before ending the pulse. */
export function beginMapTurn(question: string, peer?: MapPeer | null) {
  const turn = crypto.randomUUID();
  const evidence = requestMap({ kind: "begin", turn, question }, peer);
  let latest: Extract<MapAction, { kind: "answer" }> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (latest) void requestMap(latest, peer);
    latest = undefined;
  };
  return {
    evidence,
    update(text: string, sources: string[] = []) {
      latest = { kind: "answer", turn, text, sources };
      timer ??= setTimeout(flush, 150);
    },
    finish() { flush(); void requestMap({ kind: "finish", turn }, peer); },
  };
}
