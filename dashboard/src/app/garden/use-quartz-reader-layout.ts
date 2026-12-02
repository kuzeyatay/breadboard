'use client';

import { useEffect, useState, type CSSProperties, type RefObject } from 'react';

import { MAP_CHANGED, requestMap } from '@/lib/topology-assistant-bridge';

// Reader mode is owned by Quartz's book button. Reserve the assistant's space
// in the host so the iframe gets a real viewport resize and its text reflows.
export function useQuartzReaderLayout(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  quartzOrigin: string,
) {
  const [readerMode, setReaderMode] = useState(false);
  const [mapVisible, setMapVisible] = useState(false);
  const [assistantWidth, setAssistantWidth] = useState(0);

  useEffect(() => {
    if (!quartzOrigin) return;

    let revision = 0;
    async function refreshMap() {
      const current = ++revision;
      const frame = iframeRef.current?.contentWindow;
      if (!frame) return;
      const result = await requestMap({ kind: 'suggestions' }, { window: frame, origin: quartzOrigin });
      if (current === revision) setMapVisible(Boolean(result.suggestions?.length));
    }
    function receiveReaderMode(event: MessageEvent) {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== quartzOrigin) return;
      if (event.data?.type === MAP_CHANGED) void refreshMap();
      if (event.data?.type !== 'second-brain:reader-mode') return;
      if (typeof event.data.enabled === 'boolean') setReaderMode(event.data.enabled);
    }

    function requestReaderMode() {
      void refreshMap();
      iframeRef.current?.contentWindow?.postMessage({ type: 'second-brain:reader-mode-request' }, quartzOrigin);
    }

    function handleFrameLoad(event: Event) {
      if (event.target === iframeRef.current) requestReaderMode();
    }

    window.addEventListener('message', receiveReaderMode);
    // Capture also covers LibraryGardenClient replacing its keyed iframe.
    document.addEventListener('load', handleFrameLoad, true);
    requestReaderMode();
    return () => {
      revision++;
      window.removeEventListener('message', receiveReaderMode);
      document.removeEventListener('load', handleFrameLoad, true);
    };
  }, [iframeRef, quartzOrigin]);

  return {
    // Include the 8px resize handle. Mobile keeps the existing full-screen panel.
    readerLayoutStyle: {
      '--garden-assistant-space': `${(readerMode || mapVisible) && assistantWidth > 0 ? assistantWidth + 8 : 0}px`,
    } as CSSProperties,
    setAssistantWidth,
  };
}
