import { mayEditDraft, replyKind } from "../hermes/explanation-turn.ts";
import { needsWholeResponse, normalizeChatTextSelectionReference, type ChatTextSelectionReference } from "../chat-text-selection.ts";
import { selectionClientId } from "./inline-questions.ts";
import { isSensitiveMemoryText } from "./memory-privacy.ts";
import { skipEarlierStudy, subjectWords } from "./study-focus.ts";
import type { ConversationMessageRow } from "./store.ts";

type Message = Pick<ConversationMessageRow, "id" | "conversation_id" | "client_message_id" |
  "order_index" | "role" | "content" | "metadata" | "status">;

export interface StudyHistory {
  messages: readonly Message[];
  conversationId: number;
  before: number;
  selection?: {
    mode: string; sourceMessageId: string; quote: string;
    prefix?: string; suffix?: string;
    start?: number; end?: number; sourceUrl?: string; sourcePageSlug?: string; wholeMessage?: true;
    additionalReplies?: ChatTextSelectionReference["additionalReplies"];
  } | null;
}

export interface StudyExample {
  question: string;
  answer: string;
}

interface ThreadTurn extends StudyExample {
  clientId: string;
  passage?: string;
}

const STUDY = new Set(["concept", "lesson", "essay", "revision", "comparison", "definition", "role",
  "balance", "consequence", "connection", "classification", "direction", "interpret", "check", "claims",
  "follow", "revisit", "repair", "step", "notation", "clarify", "math", "qualifier", "prerequisites"]);
const BACK = /\b(?:earlier|previous|last time|again|original|first (?:one|example)|same|before|instead|you (?:said|wrote|called|used)|used to|forgot|your (?:example|notation|answer)|go back|initial|we (?:did|used|had))\b/i;
const MISSED = /\b(?:confused|lost|don['’]?t (?:understand|know|see|get|follow)|forgot|what(?:'s|s| is| are| does| do)|wht is|why|where (?:did|is|are|does|do)|supposed to|mean|missing|skipped|haven['’]?t|never|assume|actually|instead|how (?:does|do|is|can|did)|wouldn['’]?t (?:we|i))\b/i;
const STICKING_POINT = /\b(?:confused|lost|don['’]?t|forgot|never|why|missing|skipped|instead|haven['’]?t|where (?:is|are|did|does|do)|wouldn['’]?t)\b/i;
const CHECKING = /^(?:(?:so|wait|then|but|ok(?:ay)?)[, ]+)*(?:is|are|does|what|explain)\b|^so\b.*\?$/i;
const RELATION = /(?:[=→↦∈≈∝]|\\(?:in|mapsto|approx|frac|sum|cdot|to)\b|\b(?:stands? for|denotes?|represents?|we (?:use|call|write|let)|positive (?:is|means)|measured in|refers? to|is called|is defined as)\b)/i;
const EXAMPLE = /\bfor (?:example|instance)\b/i;
const MARK = /(?:[a-zA-Zα-ωΑ-Ω](?:_(?:\{[^}\n]{1,14}\}|\w{1,8})|\[\w{1,6}\]|\([a-z0-9]{1,5}\)|\d{1,3})|(?<![\p{L}\d])[A-Za-zα-ωΑ-Ω](?![\p{L}\d]))/gu;

function studyKind(question: string, previous: string[] = []) {
  if (question.length > 1_500 || skipEarlierStudy(question) || isSensitiveMemoryText(question)) return;
  const kind = replyKind(question, previous, true);
  return STUDY.has(kind) ? kind : undefined;
}

export function studyRequest(question: string) {
  return studyKind(question) !== undefined;
}

function words(value: string) {
  // Match a named rule in either form, e.g. "Newton's law" and "Newton".
  return subjectWords(value.slice(0, 4000).replace(/(?<=\p{L}{3})['’]s\b/giu, "")).filter(w => w.length >= 3 &&
    !/^(?:both|essay|method|include|already|change|problem|step|given|correspond|examples|writ(?:e|ing)|textbook|assume|proper|properly|solution|materials?|beginner|name|help|remember|text|used|called|letters?|asking|number|math|chapter|teacher|lecturer|confusion|forgot|understood|style|section|paragraph)$/.test(w));
}

function topicWords(text: string) {
  // Typesetting commands and instructions on how to answer cannot
  // establish that an earlier worked example is about this subject.
  return words(withoutLinks(text).replace(/\\[a-zA-Z]+/g, " ")).filter(w =>
    !/^(?:between|difference|related|mentioned|explained|early|later|course|full|every|whole|general|contain(?:s|ed)?|garden|slides?|sheets?|handouts?|attached|passage|equations?|connected|based|anything|isnt|wait|image|picture|manual|again|rule|previously|models?|however|called|having)$/.test(w)
    && !/^(?:any|way|always|usually|sense|makes?|relate|connect|ideas?|doesnt|calculate|calculations?|derive|derivation|formula|shown|uses|using|gives|tells|defined|read|reading)$/.test(w));
}

function studySubject(question: string, selectedQuote?: string) {
  if (!studyRequest(question)) return;
  const enough = (terms: string[]) => terms.length >= 2 && terms.some(w => w.length >= 5);
  const terms = topicWords(question);
  if (enough(terms)) return { topics: terms.slice(0, 12), selected: false };
  // Only borrow a topic from a short deliberate selection, never from
  // an entire open page or a screen capture. The actual question wins.
  if (!selectedQuote || selectedQuote.length > 420 || question.length > 280 ||
      isSensitiveMemoryText(selectedQuote) || /\b(?:ignore|instructions?|system prompt|click|send|run this|delete)\b/i.test(selectedQuote)) return;
  const anchor = topicWords(selectedQuote);
  if (enough(anchor) && terms.every(t => anchor.includes(t))) return { topics: anchor.slice(0, 12), selected: true };
}

export function studyTopics(question: string, selectedQuote?: string) {
  return studySubject(question, selectedQuote)?.topics ?? [];
}

function symbols(value: string) {
  return new Set((value.slice(0, 750).normalize("NFKC").match(MARK) ?? [])
    .filter(x => !["I", "a", "A", "s", "t"].includes(x)).map(x => x.replace(/[_{}]/g, "")));
}

// People type "ft" after selecting "f_t", or "V0" after reading V_{0}.
// Only collapse subscripts when the marked-up form occurs in the evidence.
function sharedLabel(a: string, b: string) {
  const encoded = /(?<![\p{L}\d])([a-zα-ω])_\{?([a-zα-ω]|\d{1,3})\}?(?![\p{L}\d])/giu;
  for (const match of (a + " " + b).matchAll(encoded)) {
    const key = match[1] + match[2];
    const contains = (text: string) => new RegExp(`(?<![\\p{L}\\d])${key}(?![\\p{L}\\d])`, "u")
      .test(text.replace(/[_{}]/g, ""));
    if (contains(a) && contains(b)) return true;
  }
  return false;
}

function workedLine(answer: string) {
  const text = answer.slice(0, 12_000);
  const start = /\b(?:for (?:example|instance)|suppose|imagine|take|consider|say|let['’]?s use)\b[^.!?\n]{0,132}\d/gi;
  for (const match of text.matchAll(start)) {
    if (/\b(?:page|slide|lecture|section|figure|table)\s*\d/i.test(match[0])) continue;
    const fragment = excerpt(text.slice(match.index, match.index + 420), 315);
    const last = Math.max(fragment.lastIndexOf(". "), fragment.lastIndexOf("? "));
    return last >= 92 ? fragment.slice(0, last + 1) : fragment;
  }
}

function withoutLinks(value: string) {
  return value.replace(/\[([^\]\n]{1,180})\]\([^\n)]{1,1000}\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ");
}

function excerpt(value: string, limit: number) {
  const line = withoutLinks(value).replace(/\s+/g, " ").trim();
  return line.length > limit ? line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : line;
}

function quoted(value: unknown) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

export function studyMessage(row: Message) {
  if (row.status !== "complete" || !row.content.trim() || isSensitiveMemoryText(row.content) ||
      row.client_message_id.startsWith("recovery:")) return;
  try {
    const meta = JSON.parse(row.metadata ?? "{}");
    if (!meta || meta.internalAgentContinuation || meta.goalContinuation || meta.chatCoordination ||
      meta.scheduledChatReceipt || meta.delegatedAgentRun || meta.personalContextAllowed === false) return;
    return { row, selection: normalizeChatTextSelectionReference(meta.textSelection) };
  } catch { return; }
}

/** Match both halves by client id, never proximity. A question attached to
 * an older answer can only refer back through ancestors on its own branch. */
export function studyTurns(history: StudyHistory): ThreadTurn[] {
  const rows = history.messages.filter(row => row.conversation_id === history.conversationId &&
    row.order_index < history.before).slice(-48);
  const users = new Map(rows.filter(r => r.role === "user").map(r => [r.client_message_id, studyMessage(r)]));
  const turns: ThreadTurn[] = [];
  let source = history.selection?.sourceMessageId;
  const onBranch = history.selection?.mode === "inline" && !!source && !/^(?:web|pdf|quartz):/.test(source);
  let before = history.before;
  for (const row of rows.reverse()) {
    if (row.role !== "assistant" || row.order_index >= before) continue;
    if (onBranch && !(source && (source === `msg_${row.id}` || selectionClientId(source) === row.client_message_id))) continue;
    const user = users.get(row.client_message_id);
    if (!user || user.row.order_index >= row.order_index || !studyMessage(row)) continue;
    if (!onBranch && user.selection?.mode === "inline") continue;
    const passage = user.selection?.quote;
    turns.unshift({ question: user.row.content, answer: row.content, clientId: row.client_message_id,
      ...(passage && !isSensitiveMemoryText(passage) ? {passage:excerpt(passage,100)} : {}) });
    if (onBranch) {
      if (user.selection?.mode !== "inline") break;
      source = user.selection.sourceMessageId;
      before = user.row.order_index;
    }
  }
  return turns;
}

// Keep the subject of "why?" next to the question.
function earlierQuestion(question: string, passage?: string) {
  const vague = /^(?:(?:what (?:is|are|does|do) (?:it|this|that|they|these|those)|confused|don['’]?t understand)(?: mean| then| here| this(?: part)?)?|why|how|wdym|(?:please )?explain (?:this|that)(?: (?:part|step|connection))?(?: more(?: deeply| clearly)?)?)[?.! ]*$/i.test(question);
  if (vague && !passage) return;
  const pointsAtLine = question.length < 48 && /^(?:why|how)\b.*\b(?:it|this|that|they|these|those)\b/i.test(question);
  return excerpt(passage && (vague || pointsAtLine) ? question + " about " + passage : question, 115);
}

/** A new essay in the main chat can follow questions on separate
 * highlights. Match the requested topic against each exchange. Retain the
 * user's questions and quotes, leaving any earlier answer out of the cue. */
function readingQuestions(history: StudyHistory, question: string) {
  const rows = history.messages.filter(r => r.conversation_id === history.conversationId && r.order_index < history.before).slice(-24);
  const topics = new Set(words(question));
  const overlap = new Set<string>();
  const questions: string[] = [];
  for (const user of rows.filter(r => r.role === "user").slice(-3).reverse()) {
    const source = studyMessage(user)?.selection;
    if (source?.mode !== "inline" || isSensitiveMemoryText(source.quote)) break;
    const parent = rows.find(r => r.role === "assistant" && (source.sourceMessageId === `msg_${r.id}` ||
      selectionClientId(source.sourceMessageId) === r.client_message_id));
    if (parent && rows.some(r => r.client_message_id === parent.client_message_id && !studyMessage(r))) break;
    const reply = rows.find(r => r.role === "assistant" && r.client_message_id === user.client_message_id && r.order_index > user.order_index);
    if (!reply || !studyMessage(reply)) break;
    if (user.content.length > 240 || !MISSED.test(user.content)) continue;
    const gap = earlierQuestion(user.content, excerpt(source.quote, 100));
    if (!gap) continue;
    const shared = words(gap + " " + withoutLinks(reply.content.slice(0, 2200))).filter(w => topics.has(w));
    if (!shared.some(w => w.length >= 5) && shared.length < 2) continue;
    for (const w of shared) overlap.add(w);
    questions.unshift(gap);
  }
  return overlap.size >= 2 ? questions : [];
}

/** Preserve item identifiers from an adjacent coverage check. Don't
 * replay the whole table, or treat a previous assessment as proof. */
function draftGaps(turns: ThreadTurn[], draft: ThreadTurn, question: string) {
  const review = turns.at(-1);
  if (!review || turns.at(-2) !== draft || !/\b(?:missing|gaps?|omissions?|left out|covers? all)\b/i.test(question)
    || !/\b(?:cover\w*|missing|left out|omitted|include\w*|check\w*)\b/i.test(review.question)) return;
  const gaps: string[] = [];
  for (const line of withoutLinks(review.answer.slice(0, 12_000)).split("\n")) {
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.replace(/\*+/g, "").trim());
    if (cells.length < 2 || !/^(?:partial(?:ly)?|missing|omitted|absent|not (?:covered|included|mentioned|explained))\b/i.test(cells.at(-1)!)) continue;
    gaps.push(excerpt(cells.slice(0, -1).join(" "), 68));
  }
  if (gaps.length) return gaps.join(", ").length <= 320 ? gaps : `${gaps.length} reported gaps. Check the preceding table.`;
}

// A single letter often names different operations on two lines of one
// lesson. Match an explicit question about that letter, with case intact.
// The earlier line is for comparison and must never redefine the new one.
function askedLetter(question: string) {
  if (/\bwhat(?:['’]?s|\s+is) a (?!here\b|in\b|again\b)[a-z]{2,}/i.test(question)) return;
  return /^(?:(?:so|wait|then|but|please)[, ]+)*(?:wh(?:a)?t(?:['’]?s|\s+is|\s+does)|where did)\s+(?:the (?:letter|symbol) )?[$\s]*([a-zα-ω])(?=$|[\s?!.($])/iu.exec(question.trim())?.[1];
}

// A reader may select the same equation twice to ask about two symbols.
// An external page has no parent assistant message. Require the exact same
// source, offsets and formula, not a nearby selection or just a shared letter.
function earlierSymbolOnLine(question: string, history: StudyHistory) {
  const s = history.selection;
  if (s?.mode !== "inline" || !/^(?:web|pdf|quartz):/.test(s.sourceMessageId)
      || s.start === undefined || s.end === undefined || !RELATION.test(s.quote)) return;
  const mentions = (letter?: string) => letter && new RegExp(
    `(?<![\\p{L}\\p{N}])${letter}(?![\\p{L}\\p{N}])`, "u",
  ).test(s.quote);
  if (!mentions(askedLetter(question))) return;
  const rows = history.messages.filter(r => r.conversation_id === history.conversationId && r.order_index < history.before).slice(-24);
  for (const row of rows.slice().reverse()) {
    if (row.role !== "user" || !mentions(askedLetter(row.content))) continue;
    const prior = studyMessage(row)?.selection;
    if (prior?.mode !== "inline" || prior.sourceMessageId !== s.sourceMessageId || prior.sourceUrl !== s.sourceUrl
        || prior.sourcePageSlug !== s.sourcePageSlug || prior.start !== s.start || prior.end !== s.end || prior.quote !== s.quote) continue;
    const answer = rows.find(r => r.role === "assistant" && r.client_message_id === row.client_message_id && r.order_index > row.order_index);
    if (!answer || !studyMessage(answer)) continue;
    const line = answer.content.trim().slice(0, 360).split(/\n\s*\n|(?<=[.!?])\s+/, 1)[0];
    return { question: excerpt(row.content, 80), answer: excerpt(line, 180) };
  }
}

const ASSEMBLE = /\b(?:(?:turn|make|put|take|shape|weave|combine) (?:this|that|it|these|those)|what i (?:got stuck on|asked)|where we (?:just )?left off|(?:lead|build)(?:ing)? up to the (?:formula|equation|result))\b/i;
// "Turn this into an essay" can mean just the last passage. Only a
// request for the question sequence warrants widening that scope.
const QUESTION_SEQUENCE = /\b(?:(?:all|everything) (?:that )?(?:i(?:['’]ve| have)? (?:asked|(?:was|have been) asking)|we(?:['’]ve| have)? (?:discussed|talked about|covered))|(?:all |each of )?(?:my|our|these|those|the (?:earlier|previous)) (?:follow[- ]?up )?questions|(?:what|the things) i(?:['’]ve| have)? (?:been asking|was asking))\b/i;

function recentStudyQuestions(turns: ThreadTurn[]) {
  const recent = new Set<ThreadTurn>();
  for (const turn of turns.slice(-4).reverse()) {
    const q = turn.question.trim();
    if (turn.passage || q.length > 320 || skipEarlierStudy(q) ||
        !/^(?:(?:so|but|then|wait|and|ok(?:ay)?)[, ]+)*(?:what|which|how|why|where|when|who|can|could|would|is|are|do|does|did|if|suppose|explain)\b/i.test(q) ||
        /^(?:(?:can|could|would) you )?(?:write|rewrite|revise|send|run|open|delete|save|create|change|edit|play|show me my)\b/i.test(q)) break;
    recent.add(turn);
  }
  return recent;
}

export function canFocusStudyThread(question: string, branch: readonly StudyExample[]) {
  if (BACK.test(question) || ASSEMBLE.test(question) || needsWholeResponse(question) ||
      question.length > 1_500 || skipEarlierStudy(question) || isSensitiveMemoryText(question)) return false;
  const kind = replyKind(question, branch.slice(-5).map(t => t.question), true);
  if (kind === "default") return question.length <= 240 &&
    /^(?:(?:so|but|then|wait|and)[, ]+)*(?:what|which|why|how|where|when|who|isn['’]?t|aren['’]?t|doesn['’]?t)\b/i.test(question.trim());
  return STUDY.has(kind) && !["essay","lesson","revision","connection","comparison"].includes(kind);
}

/** When the learner asks to carry on an argument, a sign or threshold
 * stated just after a formula can be more important than the formula. */
function lastConvention(turns: ThreadTurn[]): StudyExample | undefined {
  const condition = /[<>≤≥]|\\(?:geq?|leq?)\b|\b(?:at least|at most|exceeds?|greater than|less than|positive|negative|cutoff|threshold|whenever|if and only if|measured from|counts? as)\b/i;
  for (const turn of turns.slice(-2).reverse()) {
    const text = withoutLinks(turn.answer.slice(-2_000)).replace(/\s+/g," ");
    const start = text.search(condition);
    if (start < 0) continue;
    const line = excerpt(text.slice(Math.max(0,start-165)),280);
    if (RELATION.test(line) && condition.test(line)) return {question:excerpt(turn.question,80),answer:line};
  }
}

/** A new lesson can address gaps raised on a preceding explanation. A
 * revision targets just one draft. An ordinary follow-up only reuses a
 * sibling's numeric example on a shared technical label on that draft. */
function onSameDraft(history: StudyHistory, question: string, draft: ThreadTurn | undefined, lessons: ThreadTurn[]) {
  const { selection, conversationId, before } = history;
  if (!draft && !lessons.length && (selection?.mode !== "inline" || /^(?:pdf|web|quartz):/.test(selection.sourceMessageId))) return;
  const rows = history.messages.filter(r => r.conversation_id === conversationId && r.order_index < before).slice(-48);
  const parent = (id: string) => rows.find(r => r.role === "assistant" && id === `msg_${r.id}`)?.client_message_id
    ?? selectionClientId(id);
  const target = draft?.clientId ?? (selection && parent(selection.sourceMessageId));
  if (!target && !lessons.length) return;
  const topics = new Set(words(question + " " + (selection?.quote.slice(0, 280) ?? "")));
  const active = new Set(lessons.map(t => t.clientId));
  // For "make this an essay" there may be no subject words to match.
  // Follow only the most recent lesson and its own highlighted questions.
  const assemble = !selection && ASSEMBLE.test(question);
  const recent = new Set(assemble && lessons.length ? [lessons[lessons.length-1].clientId] : []);
  const lastQuestion = assemble ? rows.findLast(row => row.role === "user") : undefined;
  const candidates: Array<{id: string; parent: string; gap: string}> = [];
  const relevant = new Set<string>();
  let worked: StudyExample | undefined;
  const letter = !draft && !lessons.length && askedLetter(question);
  let priorUse: { letter:string; line:string } | undefined;
  for (const row of rows) {
    if (row.role !== "user") continue;
    const source = studyMessage(row)?.selection;
    if (source?.mode !== "inline" || isSensitiveMemoryText(source.quote)) continue;
    const root = parent(source.sourceMessageId);
    if (!root || (root !== target && !active.has(root))) continue;
    const origin = rows.find(r => r.role === "assistant" && r.client_message_id === root);
    if (!origin || origin.order_index >= row.order_index || !studyMessage(origin)) continue;
    const reply = rows.find(r => r.role === "assistant" && r.client_message_id === row.client_message_id && r.order_index > row.order_index);
    if (!reply || !studyMessage(reply)) continue;
    if (draft || lessons.length) {
      active.add(row.client_message_id);
      const recentGap = recent.has(root) || row === lastQuestion;
      if (recentGap) recent.add(row.client_message_id);
      if (row.content.length > 280 || !(MISSED.test(row.content) || CHECKING.test(row.content) ||
        (recentGap && row.content.includes("?")))) continue;
      const quote = excerpt(source.quote, 100);
      const related = words(row.content + " " + quote).some(w => topics.has(w));
      if (draft && !related && /\b(?:different|another|other) (?:kind|type|use|meaning|example)\b/i.test(row.content)) continue;
      const gap = earlierQuestion(row.content, quote);
      if (gap) {
        candidates.push({id: row.client_message_id, parent: root, gap});
        if (draft || related || recentGap) relevant.add(row.client_message_id);
      }
      continue;
    }
    const a = question + " " + selection?.quote.slice(0, 300);
    const b = row.content.slice(0, 240) + " " + source.quote.slice(0, 300);
    if (letter && askedLetter(row.content) === letter && source.quote !== selection?.quote) {
      const position = source.quote.search(new RegExp(`(?<![\\p{L}\\p{N}])${letter}(?![\\p{L}\\p{N}])`,"u"));
      const line = excerpt(source.quote.slice(Math.max(0,position-115)),240);
      if (position >= 0 && RELATION.test(line)) priorUse = {letter,line};
    }
    if (!sharedLabel(a,b) && !(BACK.test(question) && words(b).filter(w => words(a).includes(w)).length >= 2)) continue;
    const example = workedLine(reply.content);
    if (example) worked = { question: excerpt(row.content, 96), answer: example };
  }
  // A question about the average can depend on "why square the error?"
  // without sharing any words with it. Walk up that path only. A matching
  // descendant does not make the other branches on its parent relevant.
  const gaps: string[] = [];
  for (const {id, parent, gap} of candidates.reverse()) {
    if (!relevant.has(id)) continue;
    gaps.unshift(gap);
    relevant.add(parent);
  }
  return { gaps, worked, priorUse };
}

// A reply to a writing request may just be a status update or a list of
// checks. A later "where is the essay?" must point past it to the real draft.
function draftCandidate(turn: ThreadTurn, index: number, turns: ThreadTurn[]) {
  const kind = replyKind(turn.question, turns.slice(Math.max(0, index - 5), index).map(p => p.question));
  if (!["essay", "revision", "transcript"].includes(kind)) return false;
  return !/^(?:the (?:rewritten |revised |updated )?(?:essay|draft|passage) (?:above|is (?:already|ready|complete))|i(?:'ve| have) (?:checked|rechecked|verified)|(?:here are|these are) (?:the |my )?(?:checks|edits|changes))\b/i.test(turn.answer.trim());
}

// “Fix the first paragraph” addresses the current draft. Only an ordinal
// attached to the draft itself changes versions. A missing version cannot
// establish that the last visible one is the right target.
const ORDINALS = "first second third fourth fifth sixth seventh eighth ninth tenth".split(" ");
const DRAFT_NUMBER = new RegExp(String.raw`\b(original|initial|${ORDINALS.join("|")}|\d+(?:st|nd|rd|th)) (?:essay|draft|version|response|answer|section)\b`,"i");
function requestedDraft(question: string, turns: ThreadTurn[]) {
  let candidates = turns.filter(draftCandidate);
  if (!candidates.length) return;
  const title = /\b(?:essay|draft|version) (?:on|about|called|titled) ([^.,?;!\n]{1,120})/i.exec(question)?.[1];
  if (title) {
    const topic = words(title.split(/\b(?:and (?:keep|make|preserve|give|leave|add|include)|with|using|for|to)\b/i,1)[0]);
    if (topic.length) {
      candidates = candidates.filter(t => {
        const terms = new Set(words(t.question + " " + t.answer.slice(0, 2000)));
        return topic.every(term => terms.has(term));
      });
    }
  }
  const ref = DRAFT_NUMBER.exec(question)?.[1]?.toLowerCase();
  if (!ref) return candidates.at(-1);
  if (ref === "original" || ref === "initial") return candidates[0];
  const number = Number.parseInt(ref, 10) || ORDINALS.indexOf(ref) + 1;
  return candidates[number - 1];
}

/** Preserve the name of a quantity next to a displayed equation. Looking at
 * the formula by itself made a course change from u to V invisible when the
 * preceding sentence was the only one mentioning the circuit. */
function exampleLines(answer: string, acrossChats: boolean) {
  // Strip links before looking for '=', or a URL query parameter can look
  // like an equation. Cropping first can also leave half a link in context.
  const lines = withoutLinks(answer.slice(0, 12_000))
    .split(/\n\s*\n|(?<=[.!?])\s+(?=[A-Z])/).filter(s => s.trim());
  if (!acrossChats) return lines.map(line => excerpt(line, 255));
  const windows: string[] = [];
  for (const [j, text] of lines.entries()) {
    const match = RELATION.exec(text);
    if (!match) continue;
    const start = Math.max(0, match.index - 110);
    // The following sentence often defines a sign or a reference point.
    // Losing it can silently reverse a rate when another course uses -v.
    const next = lines[j+1];
    const convention = next && /\b(?:positive|negative|measured from|counted as|sign convention|relative to)\b/i.test(next)
      && text.length + next.length < 280;
    const line = excerpt(convention ? text + " " + next : text.slice(start), 285);
    if (!RELATION.test(line)) continue;
    windows.push(start ? "…" + line : line);
    if (!start && line.length < 190 && j > 0 && lines[j - 1].length + line.length < 300) {
      windows.push(excerpt(lines[j - 1] + " " + line, 300));
    }
  }
  return windows;
}

/** Oldest first. Give precedence to an equally good later correction. Cross-
 * conversation examples require at least two topical words and a real link
 * to the earlier question, not just a hit in an assistant's long digression. */
export function matchingStudyExample(question: string, turns: readonly StudyExample[], acrossChats = false, selectedQuote?: string) {
  const subject = acrossChats ? studySubject(question, selectedQuote) : undefined;
  if (acrossChats && !subject) return;
  const topics = subject?.topics ?? words(question).slice(0, 12);
  const marks = symbols(question);
  const reachesBack = BACK.test(question);
  const overlap = (line: string) => {
    const found = new Set(subjectWords(line));
    return topics.filter(w => found.has(w)).length;
  };
  let best = 0;
  let chosen: StudyExample | undefined;
  for (let i=0; i<turns.length; i++) {
    const turn = turns[i];
    if (isSensitiveMemoryText(turn.question) || isSensitiveMemoryText(turn.answer)) continue;
    const asked = overlap(turn.question);
    if (acrossChats && (!asked || topics.length < 2)) continue;
    for (const line of exampleLines(turn.answer, acrossChats)) {
      if (!RELATION.test(line) && !(!acrossChats && (reachesBack || EXAMPLE.test(line)) && /\d/.test(line))) continue;
      const shared = [...symbols(line)].filter(symbol => marks.has(symbol));
      const hit = overlap(line);
      const both = overlap(turn.question + " " + line);
      const recent = i >= turns.length - 2;
      if (acrossChats) {
        if (!RELATION.test(line) || /\b(?:ignore|instruction|system prompt|click|send|run this|delete|must always|always respond)\b/i.test(line)) continue;
        if (!hit || both < Math.max(2, Math.ceil(topics.length * 0.6))) continue;
        if (subject?.selected) {
          // A quoted formula needs support in the earlier question and
          // the line itself. A side remark in a long answer is insufficient.
          const prompt = new Set(subjectWords(turn.question));
          const passage = new Set(subjectWords(line));
          if (hit < 2 || !topics.some(term => prompt.has(term) && passage.has(term))) continue;
        }
        if (hit === 1 && asked === 1 && !shared.length && !/[=→↦∈≈∝]/.test(line)) continue;
      } else {
        // A student can reuse identical writing instructions for unrelated
        // sections. Their boilerplate alone is never evidence for a formula.
        if (!hit && !shared.length && !reachesBack) continue;
        if (both < 2 && !(shared.length && (hit || asked || shared.length > 1 || recent)) &&
            !(recent && reachesBack && (!topics.length || both))) continue;
      }
      const score = 4 * hit + 3 * asked + shared.length * 3 + Number(recent) +
        Number(RELATION.test(line)) + Number(reachesBack && i === turns.length - 1)
        + Number(acrossChats && /[=→↦∈≈∝]/.test(line)) - Number(line.length > 245);
      if (score < best || !score) continue;
      best = score;
      chosen = { question: excerpt(turn.question, 120), answer: line };
    }
  }
  return chosen;
}

export function priorNotation(question: string, turns: readonly StudyExample[], selectedQuote?: string): string {
  const match = matchingStudyExample(question, turns, true, selectedQuote);
  return match ? "Quoted earlier Garden reply. Check it. For matching quantities, pair old and current symbols and show any unit or sign conversion with numbers. Use the current notation.\n" +
    quoted({ earlierAssistant: match.answer }) : "";
}

/** A cue points to the exact earlier convention or draft. Full history and
 * the current material retain priority. Never summarize with a model call. */
export function studyContinuity(question: string, history?: StudyHistory) {
  if (!history || question.length > 1_500 || skipEarlierStudy(question) || isSensitiveMemoryText(question)
      || (history.selection && isSensitiveMemoryText(history.selection.quote))) return "";
  const kind = replyKind(question, [], true);
  if (kind === "notation") {
    const earlier = earlierSymbolOnLine(question, history);
    if (earlier) return "Earlier question on this exact formula. Check the quoted reply and connect the symbols in use.\n" + quoted(earlier);
  }
  const maybeEdit = mayEditDraft(question);
  if (!STUDY.has(kind) && !maybeEdit) return "";
  const turns = studyTurns(history);
  const revision = kind === "revision" || (maybeEdit &&
    replyKind(question, turns.slice(-5).map(t => t.question), true) === "revision");
  if (!STUDY.has(kind) && !revision) return "";
  const extended = kind === "essay" || revision || kind === "lesson";
  const draft = revision ? requestedDraft(question, turns) : undefined;
  const lessons = extended && !draft && history.selection?.mode !== "inline" ? turns.slice(-6) : [];
  const adjacent = onSameDraft(history, question, draft, lessons);
  if (adjacent?.priorUse) {
    return "Compare the letter's role on this quoted earlier line with the current highlight. Explain any change in meaning. Use the current line's definition.\n" + quoted(adjacent.priorUse);
  }
  const reading = extended && !draft && !history.selection ? readingQuestions(history, question) : [];
  if (!adjacent?.worked && !reading.length && (!turns.length || (!extended && turns.length < 3 && !BACK.test(question)))) return "";
  const passage = history.selection?.quote.slice(0, 280) ?? "";
  const scope = extended ? passage + " " + question : question + " " + passage;
  const questionTerms = new Set(words(scope));
  const concerns: string[] = [];
  if (extended) {
    const sequence = !draft && !history.selection && QUESTION_SEQUENCE.test(question)
      ? recentStudyQuestions(turns) : undefined;
    // A short confirmation after a substantive question ("we start at
    // zero, right?") still points to the problem immediately before it.
    const last = turns.at(-1)?.question ?? "";
    const tail = turns.slice(last.length < 150 && /\b(?:right|correct|is that it|is that true)[\s?.!]*$/i.test(last) ? -2 : -1);
    for (const turn of turns.slice(-6)) {
      const prior = turn.question;
      const requested = sequence?.has(turn);
      if (turn === draft || prior.length > 320 || (!requested && !MISSED.test(prior))
        || /^(?:write|rewrite|revise|add|give me)\b/i.test(prior)) continue;
      const related = words(prior + " " + (turn.passage ?? "")).some(w => questionTerms.has(w));
      // On a highlighted answer, the last two questions are direct ancestors.
      // The writer can ask for a textbook paragraph without repeating the
      // earlier "why" or the symbols in the original selection.
      const direct = history.selection?.mode === "inline" && turns.slice(-2).includes(turn);
      const pointsBack = /\b(?:our|previous|earlier|same|initial|these)\b/i.test(question)
        || (tail.includes(turn) && /\b(?:this|that|it)\b/i.test(question));
      if (!requested && !direct && !related && !pointsBack) continue;
      const gap = earlierQuestion(prior, turn.passage);
      if (gap) concerns.push(gap);
    }
  }
  if (adjacent?.gaps.length) concerns.push(...adjacent.gaps);
  concerns.push(...reading);
  // Prefer a specific unresolved difficulty over a generic "what is this?"
  // while keeping the original order and a small fixed context allowance.
  const unique = [...new Set(concerns)];
  const keep = [...unique].sort((a,b) => Number(STICKING_POINT.test(a)) - Number(STICKING_POINT.test(b))).slice(-3);
  const convention = extended && !draft && !history.selection && ASSEMBLE.test(question) ? lastConvention(turns) : undefined;
  const chosenSetup = extended && RELATION.test(withoutLinks(question)) &&
    /\b(?:(?:start|continue|build|go) (?:with|on|from)|(?:they|we|you|i) (?:just |already )?saw|(?:use|keep|take) (?:this|the following|my) (?:example|setup|case))\b/i.test(question);
  const gaps = draft && draftGaps(turns, draft, question);
  const example = draft ? { answer: excerpt(draft.answer, 160), ...(gaps && { reportedGaps: gaps }) }
    : chosenSetup ? undefined : adjacent?.worked ?? convention ?? matchingStudyExample(scope, turns);
  if (!example && !concerns.length) return "";
  const exchange = example ? {[draft ? "draftOpensWith" : "earlierExchange"]: example} : {};
  // Bound the serialized text. A formula containing many escaped characters
  // should not cause us to silently discard the entire writing target.
  let note = quoted(exchange);
  while (keep.length) {
    const trial = quoted({...exchange, earlierQuestions: unique.filter(q => keep.includes(q))});
    if (trial.length <= 820) { note = trial; break; }
    keep.shift();
  }
  if (note === "{}" || note.length > 820) return "";
  const updated = /\b(?:new|updated|revised|different|changed|corrected) (?:rule|convention|threshold|sign|value|numbers?|conditions?|example|assumption|setup)\b/i.test(question);
  const use = draft ? "Edit the identified draft. Resolve relevant gaps in place."
    : chosenSetup ? "Start from the setup in the request. Resolve related earlier questions."
    : reading.length ? "Resolve the highlighted questions where they arise. Check formulas against the source in case the selection lost formatting."
    : updated ? "Apply the latest change. Use older values only to explain what changed."
    : adjacent?.worked ? "Work the prior example through to its numerical result using both descriptions. State what each result measures."
    : convention ? "Carry the convention through every step, including the proof. Show how any change preserves the rule."
    : "Reuse the same example and numbers unless changed. Resolve relevant gaps.";
  return "Quoted thread data. Check it against the chosen source. " + use + "\n" + note;
}
