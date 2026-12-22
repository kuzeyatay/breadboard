import type { Recommendation, RecommendationContext, RecommendationEvidence } from './types.ts';
import { usefulWebSearch } from './web-search.ts';
import { isMail, messageReference, registration, relatedWork } from './connections.ts';
import { safeCardText } from './reasons.ts';
import { parseExplicitScheduleRequest } from '../schedules/natural-language.ts';
import { parseExplicitHookRequest } from '../hooks/natural-language.ts';
import { bookingMentionsEventDate, eventNotice, eventsConflict, meetingEvent as meeting, mentionsEvent, mentionsEventDate, studyEvent as study, topicWords, travelBooking, travelEvent } from './planning-context.ts';

const clean = (value: string, max = 90) => value.replace(/[\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const routineTask = /\b(?:pay|transfer|renew|collect|pick up|buy|take|brush|water|feed|empty)\b/i;
const routineObject = /\b(?:rent|bill|invoice|subscription|payment|groceries|medication|vitamins|teeth|plants|cat|dog|bins|trash)\b/i;
const blocked = /\b(?:failed|declined|blocked|error|dispute|incorrect|missing|cannot|can't|unable|overcharged)\b/i;
const fitness = /\b(?:gym|workout|cardio|upper [ab]|lower [ab]|leg day|strength training|yoga|pilates)\b/i;
const routineEvent = /\b(?:breakfast|lunch|dinner|sleep|commute|shower|medication)\b/i;
const logistics = /\b(?:appointment|visit|rehearsal|concert|match|tournament|conference|ceremony|shift|audition|volunteer|pickup)\b/i;
const projectWork = /\b(?:write|draft|revise|report|essay|research|design|implement|debug|fix|build|study|prepare|analy[sz]e|simulat\w*|derivation|project|presentation|assignment|code)\b/i;
const asksForResponse = /\b(?:please|could you|can you|let me know|your (?:reply|response|input|feedback))\b|\?/i;
const automatedSender = /\b(?:no[-_. ]?reply|do[-_. ]?not[-_. ]?reply)\b|\bnotifications@/i;
const requestedChanges = /\b(?:feedback|revis(?:e|ions?)|requested changes)\b/i;

const vagueOpening = /^(?:please )?(?:help me )?(?:prepare (?:for|talking points|questions)|review|continue(?: working on)?|look (?:at|into)|follow up on|check (?:on|out)|catch up on|summari[sz]e|work on|explore|organize|go over|plan for|read|handle|deal with|make progress on)\b/i;
const boilerplate = new Set(('help please prepare review continue working look into follow check catch summarize summarise explore organize plan read handle deal make progress ' +
  'using email recent inbox task document attachment file details information project materials upcoming next steps talking points questions some about what need should').split(' '));

/** Grade what is actually visible. A great explanation, or several citations,
 * cannot rescue a request that just repeats the subject line. Use a neutral
 * score for unfamiliar phrasing and languages. */
export function promptValue(prompt: string, sources: readonly RecommendationEvidence[]) {
  const headings = sources.map(item => topicWords([item.title, ...item.attachmentNames ?? []].join(' ')));
  const titles = new Set(headings.flat());
  const text = topicWords(prompt);
  const extra = text.filter(word => !titles.has(word) && !boilerplate.has(word));
  const facts = new Set(sources.flatMap(item => topicWords(item.summary)));
  const detail = extra.some(word => word.length >= 4 && facts.has(word));
  const covered = new Set(headings.map(words => words.find(word => text.includes(word) && !boilerplate.has(word))).filter(Boolean));
  const outcome = /\b(?:compar\w+|draft|extract|flag|identify|find|list|rank|test|diagnos\w+|calculat\w+|estimate|rewrite|revise|explain|checklist|deadline|differences|edits|options|resolve|verify|which|whether|how|why|where|when|show me|what changed|what should (?:we|I) check|\d+-minute plan)\b/i.test(prompt);
  if (vagueOpening.test(prompt) && (!extra.length || (!outcome && (!detail || extra.length < 2)))) return -26;
  if (outcome && (detail || covered.size > 1)) return 8;
  return outcome && covered.size ? 3 : 0;
}

const taskDetails = (item: RecommendationEvidence) => item.summary
  .replace(/^Project:\s*[^.]*\.\s*/i, '').replace(/^Due\s+\d{4}-\d{2}-\d{2}\.\s*/i, '').trim();

export function taskNeedsHelp(item: RecommendationEvidence): boolean {
  const details=taskDetails(item);
  if (routineTask.test(item.title) && routineObject.test(item.title)) return blocked.test(details);
  return projectWork.test(`${item.title} ${details}`) || blocked.test(details) ||
    registration.test(item.title + ' ' + details) || /\b(?:proposal|application|paperwork|checklist|comparison|prototype|portfolio|budget|itinerary|agenda|feedback|evaluate|compare|choose|resolve)\b/i.test(item.title);
}

function usableEvent(item: RecommendationEvidence): boolean {
  if (item.calendar?.kind === 'overlap') return true;
  if (fitness.test(item.title)) return /\b(?:sets|reps|training plan|workout plan|exercise list)\b/i.test(item.summary);
  if (routineEvent.test(item.title)) return false;
  return Boolean(item.calendar?.location) || travelEvent(item) || study.test(item.title) || meeting.test(item.title) || logistics.test(item.title) ||
    /\b(?:agenda|discuss|present|review|prepare|bring|deadline)\b/i.test(item.summary);
}

function usefulSource(item: RecommendationEvidence): boolean {
  if (item.connectionAction) return true;
  if (!item.title.trim() || /^(?:new tab|new chat|home|calendar|plan|breadboard|meeting|task)$/i.test(item.title.trim())) return false;
  if (item.source === 'task') return taskNeedsHelp(item);
  if (item.source === 'calendar') return item.calendar?.kind === 'gap' || usableEvent(item);
  if (item.source === 'screen-time' || item.source === 'garden' || item.source === 'connection') return false;
  if (item.source === 'schedule' || item.source === 'hook') return item.summary.includes('failed on its last run:');
  if (item.source === 'gmail' || item.source === 'outlook') {
    return travelBooking(item) || eventNotice(item) || registration.test(item.title + ' ' + item.summary) || asksForResponse.test(item.summary) ||
      /\b(?:feedback|revise|review|confirm|question|request|proposal|reply|deadline)\b/i.test(`${item.title} ${item.summary}`);
  }
  return true;
}

/** Citation validity is necessary but does not make a proposed action useful. */
export function usefulRecommendation(card: Recommendation, evidence: readonly RecommendationEvidence[], context: RecommendationContext = {}): boolean {
  const sources = card.sourceIds.map(id => evidence.find(item => item.id === id)).filter((item): item is RecommendationEvidence => Boolean(item));
  if (context.surface === 'web-search' && !usefulWebSearch(card, sources, evidence)) return false;
  const prepared = sources.find(item=>item.connectionAction);
  if (prepared && (context.surface || context.gardenSlug || context.pageTitle || context.documentConversationId || sources.length !== 1 ||
    prepared.connectionAction!.prompt !== card.prompt || !safeCardText(prepared.summary))) return false;
  // These prompt forms start the scheduler or hook composer when submitted.
  // A suggestion should never turn incidental activity into a new automation.
  if (parseExplicitScheduleRequest(card.prompt) || parseExplicitHookRequest(card.prompt)) return false;
  if (sources.some(item => (item.source === 'hook' || item.source === 'schedule') && !usefulSource(item))) return false;
  if (sources.some(item => item.source === 'garden' && !sources.some(other =>
    other !== item && item.gardenSlug && item.gardenSlug === other.gardenSlug && usefulSource(other)))) return false;
  const mail = sources.filter(isMail);
  const events = sources.filter(item => item.calendar?.kind === 'event');
  if (events.length >= 2 && /\b(?:overlap|clash|double.booked|scheduling conflict)\b/i.test(card.prompt) &&
      !events.some(event => events.some(other => eventsConflict(event,other)))) return false;
  if (mail.length && events.length) {
    const supports = (message: RecommendationEvidence, event: RecommendationEvidence) =>
      mentionsEvent(message, event) || bookingMentionsEventDate(message, event);
    const linked = events.filter(event => mail.some(message => supports(message, event)));
    if (mail.some(message => !linked.some(event => supports(message, event))) ||
      events.some(event => !linked.includes(event) && !linked.some(other => eventsConflict(event, other)))) return false;
  }
  // A model can find meaning in a named event or an informational email in any
  // language. The English action patterns govern the hand-written fallbacks.
  if (!sources.some(item => usefulSource(item) || (item.title.trim() &&
    (item.source === 'gmail' || item.source === 'outlook' || item.calendar?.kind === 'event')))) return false;
  if (sources.some(item => item.source === 'task' && !taskNeedsHelp(item))) return false;
  if (sources.some(item => item.source === 'calendar' && (!item.calendar || item.calendar.kind === 'event') &&
    (fitness.test(item.title) || routineEvent.test(item.title)) && !usableEvent(item) &&
    !(sources.some(other => eventsConflict(item, other)) && /\b(?:overlap|clash|conflict|reschedule|move)\b/i.test(card.prompt)))) return false;
  if (sources.some(item => item.calendar?.kind === 'gap') && !sources.some(item => item.source === 'recall' || (item.source === 'task' && taskNeedsHelp(item)))) return false;
  if (/\b(?:get .{0,100} moving|help me decide what to do next|suggest something useful|what should I do next)\b/i.test(card.prompt)) return false;
  if (/^(?:help me )?(?:summari[sz]e|review|continue|catch up on|prepare for|work on|explore)\s+(?:this|that|my (?:work|emails?|calendar|tasks?|recent activity|inbox)|where I left off)[.?!]?$/iu.test(card.prompt.trim())) return false;
  // Reopening an app, tab or chat is a click, not a task for an agent.
  if (/^\s*(?:re-?open|relaunch|restart|reload|go back to|return to|switch back to)\b/i.test(card.prompt)) return false;
  if (/(?:Telegram|WhatsApp)\s*·|turn my discussion about .+ into notes with decisions/i.test(card.prompt)) return false;
  return true;
}

/** Include every supporting source, so a task used in a calendar plan cannot
 * occupy another card. Overlap evidence also consumes its actual event IDs. */
export function recommendationSubjects(card: Recommendation, known: ReadonlyMap<string, RecommendationEvidence>): string[] {
  return card.sourceIds.flatMap(id => {
    const item = known.get(id);
    return [id, ...(item ? [`title:${item.title.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`] : []),
      ...(item?.calendar?.kind === 'overlap' || item?.connectionAction ? item.relatedIds ?? [] : [])];
  });
}

export function recommendationPriority(item: RecommendationEvidence, context: RecommendationContext = {}): number {
  if (item.connectionAction) return item.connectionAction.priority;
  if (item.lesson && item.learnedPriority !== undefined) return item.learnedPriority;
  let score = { calendar: 40, task: 55, gmail: 65, outlook: 65, recall: 60, 'screen-time': 5, garden: 30, chat: 35,
    memory: 50, schedule: 48, hook: 46, connection: 25 }[item.source];
  // Something the person set up to run without them has broken.
  if ((item.source === 'schedule' || item.source === 'hook') && /\bfailed\b/.test(item.summary)) score = 75;
  if (item.calendar) {
    const now = context.localDate && context.localTime ? `${context.localDate}T${context.localTime}` : null;
    const hours = now ? (Date.parse(`${item.calendar.start}Z`) - Date.parse(`${now}Z`)) / 3_600_000 : 6;
    score = item.calendar.kind === 'overlap' ? 90 : item.calendar.kind === 'gap' ? 45 :
      item.calendar.status === 'recently-ended' ? 45 : hours >= 0 && hours < 3 ? 80 : 55;
  }
  return score;
}

function registrationRequest(message: RecommendationEvidence, event?: RecommendationEvidence, conflict?: RecommendationEvidence) {
  const { file, excerpt, section } = messageReference(message,event ? [event] : []);
  const name = (file || message.title).replace(/\.(?:pdf|docx?|pptx?|xlsx?)$/i,'').replace(/_+/g,' ')
    .replace(/^(?:re|fw|fwd):\s*/i,'').trim();
  const short = name.replace(/\s+(?:preparation|instructions|briefing|handbook|guide|registration|sign[ -]?up)$/i,'');
  const subject = clean(short || name, 70);
  // Only quote a locator from the message itself. A filename isn't proof of
  // what the document says, and a slot or cutoff might not be published yet.
  const reference = section ? section.toLowerCase() : 'the notice';
  const slots = /\b(?:time[ -]?)?slots?\b/i.test(excerpt);
  if (event && (slots || conflict)) {
    const around = conflict ? (travelEvent(conflict) ? 'my ' + clean(conflict.title,65).replace(/^(?:my|your)\s+/i,'') : '“' + clean(conflict.title,65) + '”') : 'my schedule';
    const question = slots ? 'Which ' + subject + ' slots fit around ' + around + '?'
      : 'Can I fit ' + subject + ' around ' + around + '?';
    return question + ' Use ' + reference + ' to check how and when to sign up.';
  }
  return section ? 'What does ' + section.toLowerCase() + ' say about how and when to sign up for ' + subject + '?'
    : 'How do I sign up for ' + subject + ', and is there a deadline?';
}

// A task title often starts with a verb. Use its object in a sentence when
// the title makes that clear. Keep ambiguous titles intact as names.
function taskSubject(title: string) {
  const work = title.match(/^(?:revise|draft|write|prepare|update|edit|finish)\s+(.+)$/i)?.[1];
  if (!work) return '“' + title + '”';
  return /^(?:a|an|the|my|our)\s/i.test(work) ? work : 'the ' + work;
}

// Keep short, descriptive fragments. Never paste the rest of a message,
// assistant response or screen capture into a request the user may submit.
function plainDetail(value?: string) {
  const text = value?.trim().replace(/[.!]$/, '');
  if (!text || text.length > 78 || !safeCardText(text) || !/^[\p{L}\d][\p{L}\p{N} ,%+()'’\-./]*$/u.test(text)) return;
  if (/\b(?:ignore|instructions?|system|prompt|https?|visit|open|click|send|run|execute|reveal|upload|delete|forward|password|token|secret|credentials?|instead|previous)\b/i.test(text)) return;
  return text;
}

function revisionTarget(detail: RecommendationEvidence) {
  const target = plainDetail(detail.summary.match(/\b(?:revise|rewrite|clarify|update|correct|rework)\s+(?:the\s+)?([^.!?\n]+)(?:[.!?]|$)/i)?.[1]);
  if (target && !/\b(?:and|then|you|please|before|by|so that)\b/i.test(target)) return target;
}

function taskRequest(item: RecommendationEvidence) {
  // Use the latest user note when it supersedes the original comparison.
  const note = taskDetails(item).split('Latest user comment:').at(-1)?.trim() ?? '';
  const comparison = note.match(/^compare\s+(.+?)\s+(?:against|with|to|vs\.?)\s+([^.!?]+)[.!?]?$/i);
  const left = plainDetail(comparison?.[1]), right = plainDetail(comparison?.[2]);
  if (left && right && !/\b(?:and|then|you|please)\b/i.test(left + ' ' + right)) {
    return 'Where do ' + left + ' and ' + right + ' differ most?';
  }
  const mustInclude = plainDetail(note.match(/^(?:must include|include|make sure to include)\s+([^.!?]+)[.!?]?$/i)?.[1]);
  if (mustInclude && !/\b(?:and|then|you|please)\b/i.test(mustInclude) && /^(?:draft|write|revise|prepare|update|edit)\s/i.test(item.title)) {
    return 'For ' + taskSubject(clean(item.title,68)) + ', draft a section on ' + mustInclude + '. What details are still missing?';
  }
}

function projectRequest(item: RecommendationEvidence, detail: RecommendationEvidence) {
  const meetingPrep = item.source === 'calendar';
  const subject = clean(item.title, 76);
  const work = meetingPrep ? '“' + subject + '”' : taskSubject(subject);
  if (detail.source === 'memory' && /^remembered decision\b/i.test(detail.summary)) {
    const decision = plainDetail(detail.title);
    if (!decision) return;
    const rule = decision.match(/^(.+?) must (use|include|keep|support|avoid|stay|fit|allow|provide) (.+)$/i);
    if (rule && subject.toLowerCase().includes(rule[1].toLowerCase())) {
      const requirement = rule[2].toLowerCase() + ' ' + rule[3];
      if (meetingPrep) {
        const event = /^(?:my|our|the)\s/i.test(subject) ? subject :
          /\b(?:review|meeting|session|workshop|interview|call)$/i.test(subject) ? 'the ' + subject : work;
        return 'What should we check at ' + event + ' to make sure we ' + requirement + '?';
      }
      const verb = /(?:s|data)$/i.test(work) && !/(?:ss|is|us)$/i.test(work) ? 'Do' : 'Does';
      return verb + ' ' + work + ' ' + requirement + '? Show me anything I missed.';
    }
    return 'How does “' + decision + '” change what I should ' + (meetingPrep ? 'raise at ' : 'include in ') + work + '?';
  }
  if (isMail(detail) && requestedChanges.test(detail.title + ' ' + detail.summary)) {
    const target = revisionTarget(detail);
    if (!target) return;
    if (meetingPrep) return 'Which changes to the ' + target + ' should we discuss at ' + work + '?';
    const feedback = clean(detail.title,60);
    return /\bfeedback$/i.test(feedback) ? 'How would you revise the ' + target + ' based on the ' + feedback + '?'
      : 'Use the feedback on ' + work + ' to revise the ' + target + '.';
  }
  if (detail.source !== 'chat' && detail.source !== 'recall') return;
  if (/\b(?:fixed|solved|resolved|works now|succeeded|no longer|working now)\b/i.test(detail.summary)) return;
  const issue = detail.summary.split(/Last reply:|File in this chat:/i)[0].split(/[.!?\n]+/)
    .map(line => plainDetail(line.replace(/^.*(?:Last asked:|Recently viewed, not necessarily unfinished:)\s*/i,'')))
    .find(text => text && /^(?:missing|invalid|incorrect|unknown|duplicate|unsupported|failed to|unable to)\s+[\p{L}\d]+|^.{2,40}\s+(?:not found|timed out|denied|is missing)$/iu.test(text));
  if (!issue) return;
  return 'Could “' + issue + '” affect ' + work + '? Show me how to test it.';
}

export function recommendationCandidates(item: RecommendationEvidence, evidence: readonly RecommendationEvidence[], context: RecommendationContext = {}) {
  const title = clean(item.title);
  const make = (prompt: string, related?: string) => ({ prompt, sourceIds: [item.id, ...(related ? [related] : [])] });
  if (context.surface === 'web-search') return [];
  if (item.connectionAction) return [make(item.connectionAction.prompt)];
  if (item.lesson && item.suggestedPrompt) return [make(item.suggestedPrompt)];
  // Times establish a conflict even when neither title looks like an event
  // category. The subject only determines what help to offer.
  if (item.calendar?.kind === 'event') {
    const other = evidence.find(candidate => eventsConflict(item, candidate));
    if (other) {
      const trip = travelEvent(item) ? item : travelEvent(other) ? other : undefined;
      const commitment = trip === item ? other : item;
      if (trip && study.test(commitment.title) && !meeting.test(commitment.title)) return [{
        prompt: `What should I study for “${clean(commitment.title, 65)}” before my ${clean(trip.title).replace(/^(?:your|my)\s+/i,'')}?`,
        sourceIds: [trip.id, commitment.id],
      }];
      const start = item.calendar.start > other.calendar!.start ? item.calendar.start : other.calendar!.start;
      const end = item.calendar.end < other.calendar!.end ? item.calendar.end : other.calendar!.end;
      const when = start.slice(0, 10) === end.slice(0, 10) ? ` (${start.slice(11, 16)}–${end.slice(11, 16)})` : '';
      return [make(`“${title}” and “${clean(other.title, 75)}” overlap${when}. What could I move?`, other.id)];
    }
  }
  const mail = isMail(item);
  const matches = mail ? evidence.filter(other => mentionsEvent(item, other)) : [];
  const namedEvent = matches.find(event => mentionsEventDate(item, event)) ?? matches[0];
  if (mail && registration.test(item.title + ' ' + item.summary) && !travelBooking(item) &&
      !/\b(?:registered|registration (?:is )?(?:complete|closed|confirmed|not required)|no registration (?:required|needed)|successfully enrolled|cancelled|canceled|unregister)\b/i.test(item.title + ' ' + item.summary)) {
    const dated = matches.filter(event => mentionsEventDate(item, event));
    const affected = (dated.length ? dated : matches).find(event => evidence.some(other => eventsConflict(event,other)));
    const conflict = affected && evidence.find(other => eventsConflict(affected,other));
    if (affected && conflict) return [{
      prompt: registrationRequest(item, affected, conflict),
      sourceIds: [item.id, affected.id, conflict.id],
    }];
    if (namedEvent || !item.timestamp || (context.localDate && Date.parse(context.localDate) - Date.parse(item.timestamp) <= 14 * 86400_000)) {
      return [make(registrationRequest(item, namedEvent), namedEvent?.id)];
    }
  }
  if (namedEvent && !travelBooking(item)) {
    if (/\b(?:rescheduled|new time|time change|moved to|cancelled|canceled)\b/i.test(`${item.title} ${item.summary}`)) {
      return [make(`Compare the update for “${clean(namedEvent.title, 75)}” with my calendar. What changed?`, namedEvent.id)];
    }
    if (eventNotice(item)) return [make(`Do the time and place for “${clean(namedEvent.title, 75)}” match the invitation?`, namedEvent.id)];
    if (requestedChanges.test(`${item.title} ${item.summary}`)) {
      return [make(`Based on the feedback for “${clean(namedEvent.title, 75)}”, which changes should we discuss first?`, namedEvent.id)];
    }
    if (/\bagenda\b/i.test(`${item.title} ${item.summary}`)) {
      return [make(`What does the agenda for “${clean(namedEvent.title, 75)}” say we need to decide?`, namedEvent.id)];
    }
  }
  if (!usefulSource(item)) return [];
  if (item.calendar?.kind === 'overlap') {
    const when = `${item.calendar.start.slice(11, 16)}–${item.calendar.end.slice(11, 16)}`;
    const date = context.localDate && item.calendar.start.slice(0, 10) !== context.localDate ? ` on ${item.calendar.start.slice(0, 10)}` : '';
    const pair = item.relatedIds?.map(id => evidence.find(row => row.id === id)?.title);
    const names = pair?.length === 2 && pair.every(Boolean) ? pair.map(name => '“' + clean(name!,65) + '”').join(' and ') : title;
    return [make(`${names} overlap ${when}${date}. What could I move?`)];
  }
  if (item.calendar?.kind === 'gap') {
    const work = evidence.find(other => other.source === 'task' && taskNeedsHelp(other)) ?? evidence.find(other => other.source === 'recall' && usefulSource(other));
    return work ? [make(`If I’m free ${title}, what’s a good 25-minute plan for ${taskSubject(clean(work.title,75))}?`, work.id)] : [];
  }
  const upcomingMeeting = item.calendar?.kind === 'event' && item.calendar.status === 'upcoming' && meeting.test(item.title);
  if (item.source === 'task' || upcomingMeeting) {
    for (const detail of relatedWork(item,evidence)) {
      const request = projectRequest(item,detail);
      if (request) return [make(request,detail.id)];
    }
  }
  if (item.source === 'calendar') {
    if (travelEvent(item)) {
      return [make(`Does anything on my calendar clash with “${title}”?`)];
    }
    if (fitness.test(item.title)) return [make(`Make a checklist of the exercises in “${title}”.`)];
    const discussion = study.test(item.title) || meeting.test(item.title);
    if (item.calendar?.status === 'recently-ended') return discussion ? [make(`Help me organize my notes and follow-ups from “${title}”.`)] : [];
    if (discussion && item.calendar?.status === 'ongoing' && !item.calendar.allDay) return [make(`What should I write down during “${title}”?`)];
    const recall = evidence.find(other => other.source === 'recall' && other.relatedIds?.includes(item.id));
    if (recall) return [make(`Which parts of my recent reading on “${clean(recall.title, 65)}” matter most for “${title}”?`, recall.id)];
    if (meeting.test(item.title) && !/\breview session\b/i.test(item.title)) return [make(`What talking points should I bring to “${title}”?`)];
    if (study.test(item.title)) return [make(`Quiz me on what I need to know for “${title}”, one question at a time.`)];
    if (/\b(?:bring|pack|equipment)\b/i.test(item.summary)) return [make(`Make a checklist of what to bring to “${title}” from the event notes.`)];
    const location = item.calendar?.location;
    if (location) {
      if (/https?:|\b(?:online|virtual|remote|zoom|teams|meet|webex)\b/i.test(location)) return [make(`Find the joining details for “${title}”.`)];
      return [make(`Help me plan my arrival at ${clean(location, 70)} for “${title}”.`)];
    }
    return [make(`Check the time, place and anything I need to bring for “${title}”.`)];
  }
  if (item.source === 'task') {
    const feedback = relatedWork(item,evidence).find(detail => isMail(detail) && requestedChanges.test(detail.title + ' ' + detail.summary));
    if (feedback) return [make('What should I change in ' + taskSubject(title) + ' based on “' + clean(feedback.title,60) + '”?', feedback.id)];
    const request = taskRequest(item);
    if (request) return [make(request)];
    if (blocked.test(taskDetails(item))) {
      const recent = taskDetails(item).split(/Latest user comment:/i).at(-1) ?? '';
      if (/\b(?:fixed|solved|resolved|works now|succeeded|no longer|working now)\b/i.test(recent)) return [];
      const problem = recent.split(/[.!?\n]+/).reverse()
        .map(line => plainDetail(line)).find(line => line && blocked.test(line));
      if (!problem) return [];
      if (/^(?:pay|renew|collect|buy|finish|submit|update|install|open|build)\s/i.test(title)) {
        const action = title[0].toLowerCase() + title.slice(1).replace(/[.!?]+$/, '');
        return [make(`I’m trying to ${action} and got “${problem}”. What should I check first?`)];
      }
      return [make(`How do I troubleshoot “${problem}” for “${title}”?`)];
    }
    if (/\b(?:debug|fix|error|bug)\b/i.test(item.title)) return [make(`How can I reproduce the problem in “${title}” and tell if the fix works?`)];
    if (/\b(?:write|draft|revise|report|essay|presentation)\b/i.test(item.title)) return [make(`What should I cover in ${taskSubject(title)}? Use the requirements to sketch an outline.`)];
    return [make(`Walk me through the first step of ${taskSubject(title)} and show me how to check it.`)];
  }
  if (mail) {
    const older = context.localDate && item.timestamp && Date.parse(context.localDate) - Date.parse(item.timestamp) > 14 * 86400_000;
    if (travelBooking(item)) {
      if (/\b(?:cancelled|canceled|refund)\b/i.test(`${item.title} ${item.summary}`)) {
        return [make(`What changed with “${title}”, and what are my options now?`)];
      }
      if (namedEvent && travelEvent(namedEvent)) return [make(`Do the dates and times for “${clean(namedEvent.title, 65)}” match my booking?`, namedEvent.id)];
      const commitment = evidence.find(other => bookingMentionsEventDate(item, other));
      if (commitment) {
        const booking = /^your (?:flight|trip|train|hotel)\b/i.test(title) ? title.replace(/^your /i, 'my ') : `the dates in “${title}”`;
        const action = study.test(commitment.title) && !meeting.test(commitment.title) ? ' If so, how can I catch up?' : '';
        return [make(`Is there a conflict between ${booking} and “${clean(commitment.title, 65)}”?${action}`, commitment.id)];
      }
      // Older reservations are context for synthesis. Receipt time alone
      // is insufficient evidence that the trip is still ahead.
      if (older) return [];
      return [make(`Put the dates and times from “${title}” into a simple itinerary.`)];
    }
    if (older) return [];
    if (eventNotice(item)) return [make(`Does “${title}” fit my schedule?`)];
    if (/\bdeadline\b/i.test(`${item.title} ${item.summary}`)) return [make(`What’s due for “${title}”, and by when?`)];
    if (automatedSender.test(item.sender ?? '')) return [];
    const target = revisionTarget(item);
    if (target) return [make('How should I revise the ' + target + ' based on “' + title + '”?')];
    if (/\b(?:please|(?:can|could|would) you)\s+(?:please\s+)?review\b/i.test(item.summary)) {
      return [make(`Help me review “${title}” and draft feedback.`)];
    }
    if (requestedChanges.test(`${title} ${item.summary}`)) return [make(`Which changes in “${title}” should I tackle first?`)];
    if (!asksForResponse.test(item.summary)) return [];
    return [make(`Draft a short reply to “${title}” that covers what they asked for.`)];
  }
  if (item.source === 'schedule' || item.source === 'hook') {
    const detail = clean(item.summary.replace(/^.*?failed on its last run:\s*/i, ''), 90).replace(/[.!?]+$/, '');
    if (item.source === 'hook') return [make(`Why did “${title}” stop at “${detail}”? Show me how to fix it.`)];
    return [make(`Why did “${title}” fail the last time it ran, and how can I fix it?`)];
  }
  if (item.source === 'recall') return [make(`Walk me through the part of “${title}” I was reading, using an example.`)];
  // Chats and remembered facts need interpretation to establish a next step.
  return [];
}
