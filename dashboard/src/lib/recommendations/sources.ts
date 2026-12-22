import { screenTimeRecommendationEvidence } from "../screen-time/recommendations.ts";
import 'server-only';
import db from '../db.ts';
import { listComposioConnections } from '../composio/service.ts';
import { composioClient } from '../composio/client.ts';
import { listStoredNangoConnections } from '../nango/service.ts';
import { findNangoIntegration } from '../nango/catalog.ts';
import { embeddedProviderRequest } from '../connected-apps/broker.ts';
import { getRecallSettings } from '../recall/settings.ts';
import { getRecallConfig } from '../recall/config.ts';
import { searchRecall } from '../recall/service.ts';
import { getCalendarStore } from '../calendar/instance.ts';
import { agenda } from '../calendar/agent-query.ts';
import { googleEventInput } from '../calendar/google-sync.ts';
import { collectRecommendationEvidence } from './collect.ts';
import { cleanRecommendationText as text, scopedRecommendationEvidence, type RecommendationContext, type RecommendationEvidence } from './types.ts';
import type { ConnectedAppProxyRequest } from '../connected-apps/types.ts';
import { calendarRecommendationEvidence } from './calendar-context.ts';
import { recallRecommendationEvidence, webRecallEvidence } from './recall-context.ts';
import { browserVisitFacts } from '../personal-context/browser.ts';
import { looksPrivatePage } from '../browser-annotations.ts';
import { dashboardDataDir } from '../runtime-paths.ts';
import { recommendationClock } from './clock.ts';
import { EXTRA_SOURCES, sourceEnabled, type InitiativeSettings } from '../initiative/gate.ts';
import { enabledTools } from '../initiative/connected-tools.ts';
import { gardenDrafts } from '../initiative/connected-context.ts';
import { readConnectedWork } from '../initiative/connected-work.ts';
import type { Reading } from '../initiative/connected-inbox.ts';
import { connectedActionEvidence, previewEvidence } from './connected-actions.ts';
import { chatEvidence, mailPreview, recallTopics, taskEvidence } from './source-context.ts';
import { activityRecommendationEvidence, connectedAppName, connectionRecommendationEvidence } from './activity-context.ts';

/** Apps whose actual items are read below; every other connection is offered by name. */
const DEEP_READ_APPS = new Set(['gmail', 'microsoft-outlook', 'google-calendar']);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Narrow connected-mail lookup for a personal reference in a chat. */
export async function connectedContextEvidence(userId: number, query: string): Promise<RecommendationEvidence[]> {
  const { slugs, read } = await connectionReader(userId, AbortSignal.timeout(950));
  const terms = query.match(/[\p{L}\p{N}]{3,}/gu)?.filter(term => !/^(get|the|for|from|what|with|this|that|prepare|next|meeting|email|mail|find|about|message)$/i.test(term)).slice(0,5).join(" ") || "";
  const out: RecommendationEvidence[] = [];
  if (!terms) return [];
  await Promise.allSettled([
    slugs.has("gmail") && (async () => {
      const list = record(await read("gmail",{method:"GET",endpoint:"/gmail/v1/users/me/messages",query:{q:terms,maxResults:4}}));
      await Promise.all(array(list.messages).slice(0,4).map(async hit => {
        const id = text(record(hit).id,100);
        if (!id) return;
        const msg = record(await read("gmail",{method:"GET",endpoint:"/gmail/v1/users/me/messages/"+encodeURIComponent(id),query:{format:"metadata",fields:"snippet,payload(headers),internalDate"}}));
        const headers = array(record(msg.payload).headers).map(record);
        out.push({source:"gmail",id:"gmail:"+id,title:text(headers.find(h=>h.name==="Subject")?.value,150),summary:text(msg.snippet,250),timestamp:new Date(Number(msg.internalDate)).toISOString()});
      }));
    })(),
    slugs.has("microsoft-outlook") && (async () => {
      const list=record(await read("microsoft-outlook",{method:"GET",endpoint:"/v1.0/me/messages",query:{$search:'"'+terms+'"',$top:4,$select:"id,subject,bodyPreview,receivedDateTime"}}));
      for(const row of array(list.value).map(record)) out.push({source:"outlook",id:"outlook:"+text(row.id),title:text(row.subject),summary:text(row.bodyPreview,250),timestamp:text(row.receivedDateTime)});
    })(),
  ]);
  return out;
}
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

type ConnectedRead = (slug: string, request: ConnectedAppProxyRequest) => Promise<unknown>;

function mailParts(payload: Record<string, unknown>): Record<string, unknown>[] {
  return [payload, ...array(payload.parts).flatMap(part => mailParts(record(part)))];
}

export async function connectionReader(userId: number, signal: AbortSignal) {
  const [remote, local] = await Promise.allSettled([
    listComposioConnections(userId, signal), Promise.resolve().then(() => listStoredNangoConnections(userId)),
  ]);
  const composio = remote.status === 'fulfilled' ? remote.value : [];
  const embedded = local.status === 'fulfilled' ? local.value : [];
  const slugs = new Set([...composio, ...embedded].filter(item => item.enabled).map(item => item.slug));
  const apps = [...slugs].map(slug => ({ slug, name: findNangoIntegration(slug)?.name || connectedAppName(slug) }));
  const read: ConnectedRead = async (slug, request) => {
    signal.throwIfAborted();
    if (request.method !== 'GET') throw new Error('Recommendations only read connected apps.');
    const connection = composio.find(item => item.slug === slug && item.enabled);
    if (connection) {
      const result = await composioClient().tools.proxyExecute({
        connectedAccountId: connection.connectionId,
        endpoint: slug === 'google-calendar' || slug === 'googledrive' ? `https://www.googleapis.com${request.endpoint}`
          : slug === 'googletasks' || slug === 'google-tasks' ? `https://tasks.googleapis.com${request.endpoint}`
          : slug === 'todoist' ? `https://api.todoist.com${request.endpoint}` : request.endpoint,
        method: 'GET',
        parameters: Object.entries(request.query ?? {}).filter(([, value]) => value !== undefined)
          .map(([name, value]) => ({ in: 'query' as const, name, value: String(value) })),
      }, { signal });
      if (result.status < 200 || result.status >= 300) throw new Error('Connection unavailable');
      return result.data;
    }
    const local = embedded.find(item => item.slug === slug && item.enabled);
    const integration = local && findNangoIntegration(local.integrationId);
    if (!integration) throw new Error('Connection unavailable');
    return embeddedProviderRequest({ userId, integration, request, signal });
  };
  return { slugs, apps, read };
}

async function gmail(read: ConnectedRead): Promise<RecommendationEvidence[]> {
  // Keep a busy inbox or a stream of invitations from crowding out an
  // archived booking or a personal request. Share the same ten detail reads.
  const searches = [
    'newer_than:60d {category:reservations subject:itinerary subject:booking subject:reservation subject:boarding}',
    'in:inbox category:primary newer_than:14d',
    'newer_than:60d {filename:ics subject:deadline subject:registration subject:interview subject:invitation subject:appointment subject:agenda subject:rescheduled (has:attachment (register OR deadline OR submit OR feedback OR requirements OR revision))}',
    'in:inbox newer_than:14d',
  ];
  const lists = await Promise.allSettled(searches.map(q => read('gmail', { method: 'GET', endpoint: '/gmail/v1/users/me/messages',
    query: { q: `${q} -category:promotions -category:social -in:sent`, maxResults: 5, fields: 'messages(id,threadId)' } })));
  const groups = lists.map(list => list.status === 'fulfilled' ? array(record(list.value).messages).slice(0, 5).map(record) : []);
  const threads = new Set<string>();
  const ids: string[] = [];
  for (let i = 0; i < 5 && ids.length < 10; i++) {
    for (const group of groups) {
      const entry = group[i];
      const id = text(entry?.id, 200), thread = text(entry?.threadId, 200) || id;
      if (id && !threads.has(thread)) { threads.add(thread); ids.push(id); }
      if (ids.length === 10) break;
    }
  }
  const rows = await Promise.allSettled(ids.map(async id => {
    const message = record(await read('gmail', { method: 'GET', endpoint: `/gmail/v1/users/me/messages/${encodeURIComponent(id)}`,
      query: { format: 'full', fields: 'snippet,internalDate,payload(headers,mimeType,filename,parts(mimeType,filename,parts(mimeType,filename)))' } }));
    const payload = record(message.payload);
    const headers = array(payload.headers).map(record);
    const header = (name: string) => text(headers.find(item => String(item.name).toLowerCase() === name)?.value, 180);
    const parts = mailParts(payload);
    const preview = mailPreview(message.snippet, parts.map(part => part.filename));
    if (!preview) return null;
    const received = Number(message.internalDate);
    return { id: `gmail:${id}`, source: 'gmail' as const, title: header('subject') || preview.attachmentNames?.[0] || '',
      sender: header('from'), ...preview, timestamp: Number.isFinite(received) && received > 0 ? new Date(received).toISOString() : header('date'),
      calendarAttachment: parts.some(part => /^(?:text\/calendar|application\/ics)(?:;|$)/i.test(text(part.mimeType)) || /\.ics$/i.test(text(part.filename))) || undefined };
  }));
  return rows.flatMap(row => row.status === 'fulfilled' && row.value ? [row.value] : []);
}

async function outlook(read: ConnectedRead): Promise<RecommendationEvidence[]> {
  const data = record(await read('microsoft-outlook', { method: 'GET', endpoint: '/v1.0/me/mailFolders/inbox/messages', query: {
    $top: 5, $orderby: 'receivedDateTime desc',
    $filter: `receivedDateTime ge ${new Date(Date.now() - 7 * 86400_000).toISOString()}`,
    $select: 'id,subject,from,bodyPreview,receivedDateTime,hasAttachments',
  } }));
  return array(data.value).slice(0, 5).map(record).flatMap((item): RecommendationEvidence[] => {
    const preview = mailPreview(item.bodyPreview, [], item.hasAttachments === true);
    if (!preview || !text(item.id)) return [];
    return [{ id: `outlook:${text(item.id)}`, source: 'outlook', title: text(item.subject),
      sender: text(record(record(item.from).emailAddress).address || record(record(item.from).emailAddress).name, 180),
      ...preview, timestamp: text(item.receivedDateTime) }];
  });
}

const CALENDAR_DAYS = 21;

async function googleCalendar(read: ConnectedRead, context: RecommendationContext, calendarId = 'primary'): Promise<RecommendationEvidence[]> {
  const timeZone = context.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = `${context.localDate}T${context.localTime}`;
  const data = record(await read('google-calendar', { method: 'GET', endpoint: `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, query: {
    timeMin: new Date().toISOString(), timeMax: new Date(Date.now() + CALENDAR_DAYS * 86400_000).toISOString(),
    maxResults: 100, singleEvents: true, orderBy: 'startTime', timeZone,
    fields: 'items(id,status,summary,description,location,start,end,eventType,transparency,recurringEventId)',
  } }));
  return array(data.items).slice(0, 100).flatMap((raw): RecommendationEvidence[] => {
    const item = record(raw);
    if (!text(item.summary) || item.eventType === 'workingLocation') return [];
    try {
      const event = googleEventInput(item, 0, timeZone);
      if (!event || event.endsAt <= now) return [];
      return [{ id: `google-calendar:${calendarId === 'primary' ? '' : encodeURIComponent(calendarId) + ':'}${item.id}`, source: 'calendar', title: event.title, timestamp: event.startsAt,
        summary: text(event.description, 600),
        calendar: { kind: 'event', start: event.startsAt, end: event.endsAt, allDay: event.allDay,
          location: text(event.location, 180) || undefined,
          blocksTime: item.transparency === 'transparent' || item.eventType === 'birthday' ? false :
            item.transparency === 'opaque' || item.eventType === 'outOfOffice' || item.eventType === 'focusTime' ? true : undefined,
          seriesId: item.recurringEventId ? `google:${calendarId}:${item.recurringEventId}` : undefined,
          status: event.startsAt <= now ? 'ongoing' : 'upcoming' } }];
    } catch { return []; } // One malformed instance must not discard the rest of the agenda.
  });
}

interface EvidenceOptions {
  initiative?: boolean;
  recall?: boolean;
  sources?: InitiativeSettings['sources'];
  connectedCards?: boolean;
}

function localEvidence(userId: number, context: RecommendationContext, { initiative, sources = {} }: EvidenceOptions): RecommendationEvidence[] {
  const result: RecommendationEvidence[] = [];
  const safeRead = (read: () => RecommendationEvidence[]) => { try { result.push(...read()); } catch { /* Optional store not initialized. */ } };
  if (sources.chats !== false) safeRead(() => chatEvidence(db, userId, context.gardenSlug, sources.projects !== false));
  if (!context.gardenSlug && sources.tasks !== false) safeRead(() => taskEvidence(db, userId, context.localDate!, initiative));
  if (context.gardenSlug && sources.projects !== false) safeRead(() => {
    const row = db.prepare('SELECT id,name,slug FROM clusters WHERE user_id=? AND slug=?')
      .get(userId, context.gardenSlug) as {id:number;name:string;slug:string} | undefined;
    return row ? [{ id:`garden:${row.id}`,source:'garden',title:row.name,summary:'Selected garden.',gardenSlug:row.slug }] : [];
  });
  if (!context.gardenSlug) safeRead(() => activityRecommendationEvidence(db, userId, !initiative, sources));
  return result;
}

export async function readRecommendationEvidence(userId: number, context: RecommendationContext, options: EvidenceOptions = {}): Promise<RecommendationEvidence[]> {
  context = recommendationClock(context);
  const sources = options.sources ?? {};
  const recallEnabled = options.recall !== false && sources.recall !== false;
  // These account-wide providers have no explicit garden membership. Do not
  // query them in a garden, including unscoped OCR captures and calendar gaps.
  if (context.gardenSlug) return collectRecommendationEvidence([
    async () => scopedRecommendationEvidence(localEvidence(userId, context, options), context),
  ]);
  if (context.surface === 'web-search') return collectRecommendationEvidence([async () => {
    if (!recallEnabled) return [];
    const settings = getRecallSettings(userId);
    const config = getRecallConfig();
    if (!config.enabled || !settings.captureEnabled || !settings.agentAccess) return [];
    const [visits, recent] = await Promise.all([
      browserVisitFacts(dashboardDataDir(), userId, url => !looksPrivatePage(url), 100),
      searchRecall(userId, { contentType: 'screen', limit: 40 }, { forAgent: true, config: { ...config, requestTimeoutMs: 3000 } }),
    ]);
    return webRecallEvidence(recent.hits, visits.map(visit => visit.title));
  }]);
  let calendar: RecommendationEvidence[] = [];
  if (sources.calendar !== false) try {
    const schedule = agenda(getCalendarStore(), userId, { from: context.localDate, days: CALENDAR_DAYS, limit: 200, includeDescriptions:true });
    calendar = calendarRecommendationEvidence(schedule.occurrences, context, schedule.returned === schedule.total);
  } catch { /* Calendar setup or sync must not prevent other suggestions. */ }
  // Filter before querying so disabled sources cannot influence another
  // source's search terms or displace permitted evidence in the shared budget.
  const local = localEvidence(userId, context, options);
  const cards = Boolean(options.connectedCards && !options.initiative && !context.pageTitle && !context.documentConversationId);
  const privateWork = cards && EXTRA_SOURCES.some(key=>key!=="outlookWeb" && sourceEnabled(sources,key));
  const fullMail = privateWork && sourceEnabled(sources,"mailFiles");
  let readings: Reading[] = [];
  let tools = new Set<string>();
  let connections: ReturnType<typeof connectionReader> | undefined;
  const getConnections = () => connections ??= connectionReader(userId, AbortSignal.timeout(8_000));
  const connected = (slug: 'google-calendar' | 'gmail' | 'microsoft-outlook', load: (read: ConnectedRead) => Promise<RecommendationEvidence[]>) => async () => {
    if (sources[slug === 'google-calendar' ? 'calendar' : 'mail'] === false) return [];
    if (slug !== 'google-calendar' && fullMail) return [];
    const { slugs, read } = await getConnections();
    return slugs.has(slug) ? load(read) : [];
  };
  const evidence = await collectRecommendationEvidence([
    async () => [...calendar, ...local],
    async () => {
      if (!privateWork) return [];
      const access = await getConnections();
      const hint = [...calendar,...local].filter(item=>item.source==="task" || item.source==="calendar")
        .slice(0,12).map(item=>item.title).join(" ");
      // Reuse the same inbox read for both surfaces. A head already answered
      // by the owner must not return as an old preview on the home screen.
      readings = await readConnectedWork(access,sources,Date.now(),hint);
      return previewEvidence(readings);
    },
    async () => recallEnabled ? screenTimeRecommendationEvidence(userId) : [],
    async () => {
      if (!recallEnabled) return [];
      const settings = getRecallSettings(userId);
      const config = getRecallConfig();
      if (!config.enabled || !settings.captureEnabled || !settings.agentAccess) return [];
      const topics = recallTopics(context.pageTitle, calendar, local);
      const reads = await Promise.allSettled([undefined, ...topics].map(query => searchRecall(userId,
        { limit: query ? 4 : 15, contentType:'screen', ...(query ? {query} : {}) },
        { forAgent:true, config:{...config,requestTimeoutMs:3_000} })));
      // Retain a match for each topic even when eight newer windows would
      // otherwise push the targeted hits out of the Recall sample.
      const groups = reads.map(read => read.status === 'fulfilled' ? recallRecommendationEvidence(read.value.hits, calendar) : []);
      const matched = groups.slice(1).flatMap(group => group.slice(0, 1));
      const seen = new Set<string>();
      return [...matched, ...groups.flat()].filter(item => !seen.has(item.id) && seen.add(item.id)).slice(0, 8);
    },
    async () => {
      if (sources.projects === false) return [];
      const { apps, slugs } = await getConnections();
      if (!sourceEnabled(sources,"appIdeas")) return [];
      if (cards) tools = enabledTools(db,userId,slugs);
      let mcp: Array<{ slug: string; name: string }> = [];
      try {
        mcp = (db.prepare('SELECT slug, display_name FROM hermes_mcp_connections WHERE user_id = ? AND enabled = 1').all(userId) as Array<{ slug: string; display_name: string | null }>)
          .map(row => ({ slug: row.slug, name: row.display_name || connectedAppName(row.slug) }));
      } catch { /* MCP store optional. */ }
      return connectionRecommendationEvidence([...apps, ...mcp], DEEP_READ_APPS);
    },
    connected('gmail', gmail),
    connected('microsoft-outlook', outlook),
    connected('google-calendar', read => googleCalendar(read, context)),
    connected('google-calendar', async read => {
      const list = record(await read('google-calendar', { method: 'GET', endpoint: '/calendar/v3/users/me/calendarList',
        query: { minAccessRole: 'reader', fields: 'items(id,primary,selected,hidden,deleted)' } }));
      const selected = array(list.items).map(record).filter(item =>
        text(item.id) && item.selected === true && !item.primary && !item.hidden && !item.deleted).slice(0, 3);
      const calendars = await Promise.allSettled(selected.map(item => googleCalendar(read, context, String(item.id))));
      return calendars.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    }),
  ]);
  if (!cards) return evidence;
  const now = new Date();
  const drafts = sources.projects !== false && readings.length ? gardenDrafts(db,userId,now) : [];
  return [...evidence,...connectedActionEvidence(readings,evidence,drafts,tools,now)];
}
