'use client';

import { useCallback, useEffect, useState } from 'react';
import GardenAssistant from '../garden-assistant';
import { quartzAssistantSelectionRequest, type QuartzAssistantSelectionRequest } from '@/lib/quartz-assistant-selection';
import { quartzTopologyInvestigationRequest, type QuartzTopologyInvestigationRequest } from '@/lib/quartz-topology-investigation';
import { normalizeQuartzChatLink, type QuartzChatLink } from '@/lib/quartz-chat-link';

type Page = { slug: string; title: string; content: string; graph?: unknown };

export default function PublishedAssistant({ userId, quartzOrigin }: { userId: number | null; quartzOrigin: string }) {
  const [page, setPage] = useState<Page | null>(null);
  const [chatRequest, setChatRequest] = useState<{ link: QuartzChatLink; clientToken?: string } | null>(null);
  const [selection, setSelection] = useState<QuartzAssistantSelectionRequest | null>(null);
  const [investigation, setInvestigation] = useState<QuartzTopologyInvestigationRequest | null>(null);
  const post = useCallback((data: object) => window.parent.postMessage(data, quartzOrigin), [quartzOrigin]);
  const resize = useCallback((width: number) => post({ type: 'breadboard:drawer-width', width }), [post]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== quartzOrigin) return;
      const data = event.data;
      if (data?.type === 'breadboard:drawer-page' && typeof data.slug === 'string') {
        setPage({ slug: data.slug, graph: data.graph, title: String(data.title || 'Knowledge'), content: String(data.content || '').slice(0, 32000) });
      }
      if (data?.type === 'second-brain:assistant-open-chat') {
        const link = normalizeQuartzChatLink(data.chatLink);
        if (link) setChatRequest({ link, clientToken: typeof data.clientToken === 'string' ? data.clientToken : undefined });
      }
      const selected = quartzAssistantSelectionRequest(data);
      if (selected) setSelection(selected);
      const investigate = quartzTopologyInvestigationRequest(data);
      if (investigate) setInvestigation(investigate);
    };
    window.addEventListener('message', receive);
    post({ type: 'breadboard:drawer-ready' });
    return () => window.removeEventListener('message', receive);
  }, [quartzOrigin, post]);
  if (!page) return null;
  const [root, ...parts] = page.slug.split('/');
  const garden = root && !['index','tags','404','public-library','private-library','organization-library'].includes(root) ? root : null;
  const note = parts.join('/').replace(/(^|\/)index$/, '');
  const usePageSession = Boolean(garden && (!userId || chatRequest?.link.surface === 'page'));
  const scope = root === 'public-library' ? 'public' : root === 'organization-library' ? 'organizations' : root === 'private-library' ? 'mine' : 'all';
  return <div className="published-assistant-frame">
    <GardenAssistant publishedChatRequest={chatRequest} activeClusterSlug={usePageSession ? null : garden} activeClusterName={garden ?? undefined} initialOpen
      parentOrigin={quartzOrigin} pageKey={note} onPanelWidthChange={resize}
      onDismiss={() => post({ type: 'breadboard:drawer-close' })}
      activeMarkdown={garden && note ? { cluster: garden, slug: note, title: page.title, content: page.content } : null}
      knowledge={usePageSession && garden ? { userId: userId ?? 0, title: page.title, scope: 'public',
        publicPage: { gardenId: garden, pageSlug: page.slug, pageTitle: page.title, graph: page.graph } } : garden ? undefined : { userId: userId ?? 0, title: page.title, scope }}
      selectedTextRequest={selection} topologyInvestigationRequest={investigation}
      onInlineAnswerUpdate={update => post({ type: 'second-brain:assistant-inline-answer', ...update })} />
  </div>;
}
