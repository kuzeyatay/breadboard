import { MONTH_ABBREVIATIONS } from '../calendar/format.ts';
import { eventsConflict, topicWords } from './planning-context.ts';
import { isMail, messageReference, registration } from './connections.ts';
import type { RecommendationContext, RecommendationEvidence as Evidence } from './types.ts';

const unsafe = /[\p{Cc}<>]|(?:https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.)|\b(?:verification code|one[- ]time (?:code|password|passcode)|password reset|security code|sign[- ]in code|api[_ -]?key|access[_ -]?token|bearer\s+\S+)\b/iu;

export function safeCardText(value: string) {
  return !unsafe.test(value);
}

/** Never expose the diagnostic voice reason on a card. Prefer a reader-facing
 * explanation which names something from the cited records. */
export function cardReason(value: unknown, sources: readonly Evidence[]): string | undefined {
  if (typeof value !== 'string' || value.length > 600 || !safeCardText(value)) return;
  const text = value.replace(/\s+/g,' ').trim();
  if (text.length < 24) return;
  const facts = sources.map(item => [item.title,item.summary,item.attachmentNames?.join(' '),
    item.timestamp,item.calendar?.start,item.calendar?.end,item.calendar?.location].join(' ')).join(' ');
  const known = new Set(topicWords(facts));
  const words = topicWords(text);
  if (!words.some(word => word.length >= 4 && known.has(word))) return;
  if (words.some(word => /^(?=.*\d)(?=.*\p{L})[\p{L}\d]{4,}$/u.test(word) &&
      !/^\d+(?:st|nd|rd|th|am|pm)$/i.test(word) && !known.has(word))) return;
  // A fabricated year, amount or course code should not survive a valid ID.
  const numbers = new Set(facts.match(/\d+/g)?.map(Number));
  if ((text.match(/\d{2,}/g) ?? []).some(n => !numbers.has(Number(n)))) return;
  return text;
}

function date(stamp?: string) {
  const match = stamp?.match(/^(\d{4})-(\d\d)-(\d\d)/);
  if (!match || !MONTH_ABBREVIATIONS[Number(match[2]) - 1]) return '';
  return MONTH_ABBREVIATIONS[Number(match[2]) - 1] + ' ' + Number(match[3]);
}

function mailDate(item: Evidence, context: RecommendationContext) {
  if (!item.timestamp || !Number.isFinite(Date.parse(item.timestamp))) return '';
  const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: context.timeZone })
    .format(new Date(item.timestamp));
  return day + ' ';
}

function when(item: Evidence) {
  const event = item.calendar!;
  const day = date(event.start);
  const end = date(event.end);
  if (day !== end && end) {
    // All-day providers may use an exclusive midnight for the end of a range.
    return event.end.endsWith('T00:00') ? 'starting ' + day : day + '–' + end;
  }
  return event.allDay ? day : day + ' at ' + event.start.slice(11, 16);
}

function name(value: string) {
  return '“' + (value.length > 90 ? value.slice(0,87).trimEnd() + '…' : value) + '”';
}

/** Reconstruct a compact explanation when offline or using an older model.
 * Do not paste raw mail bodies, chat messages, OCR or failure logs into a tooltip. */
export function evidenceReason(sources: readonly Evidence[], context: RecommendationContext): string | undefined {
  const mail = sources.find(isMail);
  const events = sources.filter(item => item.calendar?.kind === 'event');
  const task = sources.find(item => item.source === 'task');
  const reading = sources.find(item => item.source === 'recall');
  const lines: string[] = [];
  if (mail) {
    const { file:attachment, section } = messageReference(mail,events);
    const source = mail.source === 'gmail' ? 'Gmail' : 'Outlook';
    const action = registration.test(mail.title + ' ' + mail.summary);
    const reference = 'The ' + mailDate(mail, context) + 'email in ' + source;
    const topic = action ? 'registration' : /\b(?:feedback|revise|revision)\b/i.test(mail.summary) ? 'feedback' :
      /\bdeadline\b/i.test(mail.summary) ? 'a deadline' : '';
    if (attachment) lines.push(reference + ' included ' + name(attachment) +
      (section ? ' and points to ' + section : topic ? ' and mentions ' + topic : '') + '.');
    else if (topic) lines.push(reference + ' about ' + name(mail.title) + ' mentions ' + topic + '.');
    else lines.push(reference + ' was about ' + name(mail.title) + '.');
  }
  const [a,b] = events;
  if (a && b && eventsConflict(a,b)) {
    lines.push(name(a.title) + ' (' + when(a) + ') overlaps with ' + name(b.title) + ' (' + when(b) + ').');
  } else if (a) {
    lines.push('Your calendar lists ' + name(a.title) + ' (' + when(a) + ').');
  }
  if (task) {
    const due = date(task.summary.match(/\bDue\s+(\d{4}-\d\d-\d\d)/i)?.[1]);
    lines.push(name(task.title) + (due ? ' is due ' + due : ' is still on your task list') + '.');
  }
  if (reading) lines.push('You recently viewed ' + name(reading.title) + '.');
  const decision = sources.find(item => item.source === 'memory' && /remembered decision/i.test(item.summary));
  if (decision && task) lines.push('The decision was ' + name(decision.title.replace(/[.!?]+$/, '')) + '.');
  const chat = sources.find(item => item.source === 'chat');
  if (chat && task) lines.push('The same topic came up in your chat ' + name(chat.title) + '.');
  const failure = sources.find(item => item.source === 'schedule' || item.source === 'hook');
  if (failure) lines.push(name(failure.title) + ' failed the last time it ran.');
  const overlap = sources.find(item => item.calendar?.kind === 'overlap');
  if (overlap) lines.push('Your calendar shows both commitments at ' + when(overlap) + '.');
  const result = lines.join(' ');
  return result && result.length <= 600 && safeCardText(result) ? result : undefined;
}
