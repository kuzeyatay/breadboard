import { readGardenResponseData } from './hermes/garden-response-stream';

export interface PublishedPage { gardenId: string; pageSlug: string; pageTitle: string; graph?: unknown }

type PageIdentity = { sessionId: string | number; clientToken?: string | null };
const publicSessions = new Map<string, PageIdentity>();
const sessionKey = (page: PublishedPage, localId: number) => 'breadboard:public-page-turn:' + page.pageSlug + ':' + localId;
function rememberSession(key: string, identity: PageIdentity, temporary: boolean) {
  publicSessions.set(key, identity);
  if (!temporary) {
    try { sessionStorage.setItem(key, JSON.stringify(identity)); } catch { /* The tab still has the identity. */ }
  }
}

export async function restorePublishedChat(page: PublishedPage, chatId: string, clientToken?: string) {
  const params = new URLSearchParams({ gardenId: page.gardenId, pageSlug: page.pageSlug, sessionId: chatId });
  if (clientToken) params.set('clientToken', clientToken);
  const response = await fetch('/api/quartz-ai/sessions?' + params, { cache: 'no-store' });
  if (!response.ok) return null;
  type PageSession = { id: string | number; title: string; updatedAt: string; messages: Array<{
    role: 'user' | 'assistant'; content: string; id?: string; clientMessageId?: string;
  }> };
  const { sessions } = await response.json() as { sessions?: PageSession[] };
  const source = sessions?.find(session => String(session.id) === chatId);
  if (!source) return null;
  const localId = Date.now();
  rememberSession(sessionKey(page, localId), { sessionId: source.id, clientToken }, false);
  return { id: localId, publishedId: chatId, title: source.title, created_at: source.updatedAt, updated_at: source.updatedAt,
    messages: source.messages.filter(message => (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string') };
}

/** Anonymous page chats use the public, token-bound Quartz API for the entire turn. */
export async function* publicPageTurn(page: PublishedPage, localId: number, init: RequestInit, temporary: boolean) {
  const body = JSON.parse(String(init.body));
  const key = sessionKey(page, localId);
  let previous = publicSessions.get(key);
  if (!previous && !temporary) {
    try { previous = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch { /* Start a fresh page session. */ }
  }
  const reply = body.textSelection?.wholeMessage && body.textSelection.mode === 'chat' ? body.textSelection : undefined;
  const turn = { ...previous, text: body.messages.at(-1).content, clientMessageId: body.clientMessageId,
    model: body.model, reasoningEffort: body.reasoningEffort, temporary,
    textSelection: reply,
    context: { ...page, selectedText: reply ? undefined : body.selectedText } };
  const send = async (data: object) => {
    const response = await fetch('/api/quartz-ai/chat', { ...init, body: JSON.stringify(data) });
    const result = await response.json();
    if (!response.ok || result.accepted === false) throw new Error(result.error || 'The assistant could not accept this question.');
    return result;
  };
  const prepared = await send({ ...turn, prepareOnly: true });
  const identity = { sessionId: prepared.sessionId, clientToken: prepared.clientToken };
  rememberSession(key, identity, temporary);
  const stop = () => { void fetch('/api/quartz-ai/abort', { method: 'POST', headers: init.headers, body: JSON.stringify(identity) }).catch(() => {}); };
  init.signal?.addEventListener('abort', stop, { once: true });
  try {
    await send({ ...turn, ...identity });
    const query = new URLSearchParams({ sessionId: String(identity.sessionId) });
    if (identity.clientToken) query.set('clientToken', identity.clientToken);
    const events = await fetch('/api/quartz-ai/events?' + query, { signal: init.signal });
    if (!events.ok || !events.body) throw new Error('Could not open the assistant stream.');
    for await (const data of readGardenResponseData(events.body, init.signal ?? undefined)) {
      if (!data || data === '[DONE]') break;
      const { type, payload = {} } = JSON.parse(data);
      if (type === 'done') break;
      if (type === 'error') throw new Error(payload.message || 'The response could not finish.');
      if (type === 'assistant.delta') yield JSON.stringify({ type: 'delta', text: payload.text });
      if (type === 'assistant.segment') yield JSON.stringify({ type: 'segment', ...payload });
      if (type === 'assistant.completed') {
        const text = payload.replacementText ?? payload.text;
        if (typeof text === 'string') yield JSON.stringify({ type: 'replace', text });
        if (payload.usage) yield JSON.stringify({ type: 'usage', usage: payload.usage });
      }
      if (type === 'tool.started' || type === 'tool.completed') yield JSON.stringify({ ...payload, type: 'tool', status: type === 'tool.started' ? 'running' : 'completed' });
      if (type === 'reasoning.status' && payload.detail) yield JSON.stringify({ type: 'thinking', text: payload.detail, detailMode: payload.detailMode });
      if (type === 'verification.updated') yield JSON.stringify({ type: 'verification', verification: payload });
    }
  } finally { init.signal?.removeEventListener('abort', stop); }
}

