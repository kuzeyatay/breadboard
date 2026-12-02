'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { beginMapTurn, MAP_CHANGED, requestMap, type MapPeer } from '@/lib/topology-assistant-bridge';

export function useAssistantMap(open: boolean, frame?: RefObject<HTMLIFrameElement | null>, origin?: string, parentOrigin?: string) {
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const turn = useRef<ReturnType<typeof beginMapTurn> | null>(null);
  const peer = useCallback((): MapPeer | undefined => {
    if (parentOrigin && window.parent !== window) return { window: window.parent, origin: parentOrigin };
    if (origin && frame?.current?.contentWindow) return { window: frame.current.contentWindow, origin };
  }, [frame, origin, parentOrigin]);
  useEffect(() => {
    if (!open) return;
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      const result = await requestMap({ kind: 'suggestions' }, peer());
      if (current === revision) setSuggestions(result.suggestions ?? []);
    };
    const changed = (event: MessageEvent) => {
      const target = peer();
      if (target && event.source === target.window && event.origin === target.origin && event.data?.type === MAP_CHANGED) void refresh();
    };
    void refresh();
    window.addEventListener(MAP_CHANGED, refresh);
    window.addEventListener('message', changed);
    return () => { revision++; window.removeEventListener(MAP_CHANGED, refresh); window.removeEventListener('message', changed); };
  }, [open, peer]);
  useEffect(() => () => { turn.current?.finish(); }, [peer]);
  return { suggestions, begin(question: string) {
    turn.current?.finish();
    return turn.current = beginMapTurn(question, peer());
  }, clear() { turn.current?.finish(); void requestMap({ kind: 'clear' }, peer()); } };
}
