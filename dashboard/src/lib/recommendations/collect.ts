import { cleanRecommendationText, type RecommendationEvidence } from './types.ts';
import { bookingMentionsEventDate, mentionsEvent, planningCalendarOrder } from './planning-context.ts';
import { evidenceConnections } from './connections.ts';

/** Independent bounded reads: one disconnected service cannot discard the rest. */
export async function collectRecommendationEvidence(readers: Array<() => Promise<RecommendationEvidence[]>>, timeoutMs = 10_000) {
  const results = await Promise.allSettled(readers.map(async read => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(read),
        new Promise<RecommendationEvidence[]>((_, reject) => { timer = setTimeout(() => reject(new Error('Source timed out')), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }));
  const seen = new Set<string>();
  const cleaned = results.flatMap(result => result.status === 'fulfilled' ? result.value : []).flatMap(item => {
    const title = cleanRecommendationText(item.title, 180);
    if (!title || !item.id || seen.has(item.id)) return [];
    // Login and account-recovery material has no place on a home-screen card.
    if (/\b(verification code|one[- ]time (?:code|password|passcode)|password reset|security code|sign[- ]in code)\b/i.test(title + ' ' + item.summary)) return [];
    seen.add(item.id);
    return [{ ...item, title, summary: cleanRecommendationText(item.summary, 800) }];
  });
  // A busy local history must not use the entire budget before mail, calendar
  // or Recall is considered. Preserve each source's order while mixing sources.
  const groups = new Map<string, RecommendationEvidence[]>();
  for (const item of cleaned) {
    const group = groups.get(item.source) ?? [];
    group.push(item); groups.set(item.source, group);
  }
  const calendar = groups.get('calendar');
  if (calendar) {
    const mail = [...(groups.get('gmail') ?? []), ...(groups.get('outlook') ?? [])];
    const ordered = planningCalendarOrder(calendar, mail);
    groups.set('calendar', ordered);
    const linked = new Set(mail.filter(message => ordered.some(event => mentionsEvent(message, event) || bookingMentionsEventDate(message, event))));
    for (const source of ['gmail', 'outlook']) {
      groups.get(source)?.sort((a, b) => Number(linked.has(b)) - Number(linked.has(a)));
    }
  }
  // Give the pieces of the same decision a chance to survive the cut together.
  // A record near the bottom of one feed can explain a change at the top of another.
  const priority = new Map<string, number>();
  for (const link of evidenceConnections([...groups.values()].flat())) {
    for (const id of link.sourceIds) if (!priority.has(id)) priority.set(id, link.weight);
  }
  for (const group of groups.values()) {
    const rank = (item: RecommendationEvidence) => item.calendar?.kind === 'overlap' ? 10 : priority.get(item.id) ?? 0;
    group.sort((a,b) => rank(b) - rank(a));
  }
  const mixed: RecommendationEvidence[] = [];
  for (let index = 0; mixed.length < 28; index++) {
    const row = [...groups.values()].flatMap(group => group[index] ? [group[index]] : []);
    if (!row.length) break;
    mixed.push(...row.slice(0, 28 - mixed.length));
  }
  return mixed;
}
