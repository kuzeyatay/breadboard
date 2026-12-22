import { bookingMentionsEventDate, calendarConflicts, mentionsEvent, mentionsEventDate, topicWords } from './planning-context.ts';
import type { RecommendationEvidence as Evidence } from './types.ts';

export const isMail = (item: Evidence) => item.source === 'gmail' || item.source === 'outlook';

/** Match the document itself. A subject match on the parent message says
 * nothing about which of its attachments is relevant. */
export function messageReference(message: Evidence, events: readonly Evidence[]) {
  const excerpt = message.summary.split('Attachment names only:')[0];
  const files = message.attachmentNames ?? [];
  const file = events.length ? files.find(title => events.some(event =>
    mentionsEvent({ ...message, title, summary:'', attachmentNames:[] },event)))
    : files.length === 1 ? files[0] : undefined;
  const section = (file || !files.length) && excerpt.match(/\b(?:section|chapter|paragraph)\s+\d+(?:\.\d+){0,3}\b/i)?.[0];
  return {file, excerpt, section};
}

export const registration = /\b(?:regist(?:er|ration)|sign[ -]?up|enrol(?:l|ment)?|book (?:a |your )?(?:time)?slot|inschrijv\w*|aanmeld\w*)\b/i;
const changed = /\b(?:changed?|moved|rescheduled|revised?|revision|correction|cancelled|canceled|postponed|instead|updated|verplaatst|gewijzigd)\b/i;
const actionable = /\b(?:due|deadline|before|feedback|revise|failed|blocked|missing|requires?|needed|must|requested|approval|submit|bring|decide|choose|please|could you|can you)\b/i;

function material(item: Evidence) {
  const text = item.title + ' ' + item.summary;
  return registration.test(text) || changed.test(text) || actionable.test(text);
}

// Topic matches are search hints. Never use a broad field, a calendar label,
// a common file extension or a shared date as the reason two items belong together.
const generic = new Set((
  'about after also before been being have help into just last more only other over please recent recently same should their there these they using what when where which will would your ' +
  'activity agenda application assignment attachments attached booking calendar changes chat check class client code course daily data deadline decision design details document draft email engineering event exam failed feedback file final first from group information issue invitation invoice lecture message monthly next notice online open plan planning presentation project proposal questions registration reminder reply report request research results schedule scheduled screen software study submission task team test tickets time trip tutorial university update updated weekly workshop ' +
  'docx jpeg json microsoft page pages pdf png pptx summary xlsx zoom'
).split(' '));
const words = (value: string) => topicWords(value.normalize('NFKC')).filter(word => !generic.has(word) && !/^\d+$/.test(word));
const identifier = (word: string) => word.length >= 4 && /\p{L}/u.test(word) && /\d/.test(word) && !/^\d+(?:st|nd|rd|th|am|pm|[kmg]b)$/i.test(word);

function index<T extends Pick<Evidence, 'title' | 'summary' | 'attachmentNames'>>(item: T) {
  const title = words([item.title, ...item.attachmentNames ?? []].join(' '));
  const terms = new Set([...title, ...words(item.summary)]);
  return { item, title, terms, codes: [...terms].filter(identifier) };
}

export function sharesWorkTopic(a: Pick<Evidence, 'title' | 'summary' | 'attachmentNames'>, b: Pick<Evidence, 'title' | 'summary'>) {
  return sharedSubject(index(a), index(b));
}

function sharedSubject(a: ReturnType<typeof index>, b: ReturnType<typeof index>): boolean {
  if (a.codes.some(code => b.terms.has(code))) return true;
  if (a.codes.length && b.codes.length) return false;
  const shared = a.title.filter(word => b.terms.has(word));
  // An uncommon name in both headings, or multiple matching terms anchored
  // in a heading. A passage of OCR or a boilerplate signature alone isn't enough.
  return shared.some(word => word.length >= 5 && b.title.includes(word)) ||
    new Set([...shared, ...b.title.filter(word => a.terms.has(word))]).size >= 2;
}

/** When writing a specific card, examine the whole subject. The smaller
 * cross-subject sample sent to the model may omit the most useful detail. */
export function relatedWork(item: Evidence, evidence: readonly Evidence[]) {
  const subject = index(item);
  return evidence.filter(other => other.id !== item.id &&
    (isMail(other) || ['memory','chat','recall'].includes(other.source)) &&
    (item.calendar && isMail(other) ? mentionsEvent(other,item) : sharedSubject(subject,index(other))));
}

export type ConnectionKind = 'overlap' | 'booking-date' | 'same-subject' | 'subject-and-overlap';
export interface EvidenceConnection {
  sourceIds: string[];
  relation: ConnectionKind;
  weight: number;
}

/** Find connections before sampling sources. Keep only a few of the strongest
 * hypotheses for synthesis. The model still sees the underlying records. */
export function evidenceConnections(evidence: readonly Evidence[], limit = 12): EvidenceConnection[] {
  const links: EvidenceConnection[] = [];
  const usable = evidence.filter(row => !['garden','connection','screen-time'].includes(row.source) &&
    (!row.calendar || (row.calendar.kind === 'event' && row.calendar.status !== 'recently-ended')));
  const events = usable.filter(row => row.calendar).map(index);
  const work = usable.filter(row => !row.calendar).map(index);
  const conflicts = new Map<string, Evidence>();
  for (const [a,b] of calendarConflicts(events.map(row => row.item))) {
    if (conflicts.has(a.id) && conflicts.has(b.id)) continue;
    if (!conflicts.has(a.id)) conflicts.set(a.id,b);
    if (!conflicts.has(b.id)) conflicts.set(b.id,a);
    links.push({ sourceIds: [a.id,b.id], relation: 'overlap', weight: 6 });
  }
  for (let i = 0; i < work.length; i++) {
    const current = work[i];
    const a = current.item;
    const important = material(a);
    for (const event of events) {
      const b = event.item;
      const matches = isMail(a) ? mentionsEvent(a,b) : a.relatedIds?.includes(b.id) || sharedSubject(current,event);
      const booking = isMail(a) && bookingMentionsEventDate(a,b);
      if (!matches && !booking) continue;
      const other = conflicts.get(b.id);
      if (matches && other) {
        links.push({ sourceIds: [a.id,b.id,other.id], relation: 'subject-and-overlap', weight: important ? 12 : 9 });
      }
      links.push({ sourceIds: [a.id,b.id], relation: matches ? 'same-subject' : 'booking-date',
        weight: (important ? 6 : 3) + (booking || mentionsEventDate(a,b) ? 2 : 0) });
    }
    for (const next of work.slice(i+1)) {
      const b = next.item;
      if (a.source === b.source || (isMail(a) && isMail(b)) || !sharedSubject(current,next)) continue;
      links.push({ sourceIds: [a.id,b.id], relation: 'same-subject',
        weight: 3 + Number(important) * 2 + Number(material(b)) * 2 + Number(a.source === 'task' || b.source === 'task') });
    }
  }
  const uses = new Map<string,number>();
  const best: EvidenceConnection[] = [];
  for (const link of links.sort((a,b) => b.weight - a.weight)) {
    if (link.sourceIds.some(id => (uses.get(id) ?? 0) >= 2)) continue;
    best.push(link);
    for (const id of link.sourceIds) uses.set(id, (uses.get(id) ?? 0) + 1);
    if (best.length >= limit) break;
  }
  return best;
}
