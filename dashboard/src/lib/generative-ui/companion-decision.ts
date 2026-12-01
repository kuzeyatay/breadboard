// Whether an answer gets a companion at all, and whether a built one is worth
// showing. Pure (no database, no network) so the rules are tested on their own
// and replayed by scripts/generative-ui/usefulness-eval.mjs.
//
// Why this exists: until 2026-11-30 a one-word router chose VIEW for about half
// of all routed turns in real chats, including "how", "so am i right" and an
// essay request, and the views re-laid the answer out as tabs or drew a static
// sketch. Projects that do this well (CopilotKit OpenGenerativeUI's router,
// Morphic's render prompt, Perplexica's widget classifier) default to text and
// gate each widget on a precondition: data to chart, numbers to change, a
// thing with a look. The same shape is used here: the router must name what the
// companion is for, local rules veto what the name does not justify, and a
// finished view is classified for usefulness before anyone sees it.

export type CompanionKind = "none" | "view" | "gadget" | "photos";

/** What a view is for. A view that is for none of these is not built. */
export const VIEW_VALUES = ["explore", "picture", "mechanism", "data", "practice"] as const;
/**
 * The router's four purposes, plus "figure": one drawn figure, made only when
 * the answer's subject is something drawn and no existing picture of it was
 * found (in the reader's documents). The router cannot ask for it directly.
 */
export type ViewValue = (typeof VIEW_VALUES)[number] | "figure";

export interface CompanionDecision {
  kind: CompanionKind;
  value?: ViewValue;
  /** What the reader does with the view that the text cannot do. */
  does?: string;
  /** Exact names of the things to show, for a photo strip. */
  photos?: string[];
  /** Subjects of figures to look for in the reader's own Garden documents only. */
  figures?: string[];
  /** Why a companion was refused, for the record and the eval. */
  reason?: string;
}

export const ROUTER_PROMPT = `You decide whether a chat answer gets a companion beside its text. Text is the default: about nine turns in ten get NONE. Reply with one line of JSON and nothing else, one of:
{"kind":"NONE"}
{"kind":"VIEW","value":"explore|picture|mechanism|data|practice","does":"<what the reader does with it that the text cannot, under 20 words>"}
{"kind":"PHOTOS","photos":["<exact name>"]}
{"kind":"GADGET"}
Any of them may also carry "figures":["<figure subject>"] (see FIGURES).

VIEW: only when one of these holds.
- explore: the result depends on numbers the reader will want to set to their own (a loan, a budget split, a unit conversion or recipe scaled to their case, a what-if), and recomputing by hand is the work.
- picture: the reader asks to see it, or says they cannot picture or do not get something spatial or geometric (a boundary, a distance, a curve, a region, a distribution), and one computed drawing with a control would show it. Not for a definition, a yes or no, a history, a step of a proof, or a "why" that words answer.
- mechanism: the answer describes a physical system or phenomenon that has a shape and changes with a stage or a quantity, and a drawing the reader steps through or adjusts shows what the words can only list. Machines and cycles with moving parts (the strokes of an engine, a heartbeat, a pump, a relay, the phases of the moon); electricity and magnetism (field lines around charges, currents and magnets, the force on a moving charge, induction as a magnet moves through a coil, which diodes conduct in a rectifier, a capacitor charging); waves and optics (a standing wave, interference, refraction at a boundary, a lens forming an image); mechanics (a projectile, forces on an incline, a lever, a pendulum). This does not need to be asked for. Not for a definition, a derivation, a single number, a history, or steps a person follows.
- data: the answer holds at least six numbers of one kind that a chart makes readable (a trend, a comparison across items).
- practice: the reader asks to be quizzed or to practise.
PHOTOS: the answer is about specific things the reader would want to see and that have a well-known look: named places, landmarks, dishes, animals, plants, artworks, buildings, vehicles, devices, public figures. List up to 6 exact names as the answer writes them, most important first ("Fisherman's Bastion", never "a viewpoint"). Never for ideas, math, code, software, companies or generic nouns.
GADGET: the user asks for a small tool to keep and reopen that remembers what they enter: a tracker, a log, a checklist they will reuse.
NONE: everything else. Conversation, facts, explanations, definitions, yes/no and follow-up questions, opinions, advice, plans and schedules, comparisons a table covers, code, writing or editing, summaries, essays, emotional topics.

FIGURES: separately from the kind, when the answer explains something that study material draws (a circuit, a field pattern, a waveform, a device's structure, a signal constellation, a decision region, an anatomical or mechanical part, a named diagram), add "figures" with up to 2 subjects of 2 to 4 words in the answer's own terms ("magnetic field lines", "QPSK decision regions"). They are looked up only in the reader's own course documents, and a figure is shown only if one there matches, so list them whenever the main subject of the question is something drawn. Leave "figures" out for chat, opinions, code, writing and anything not drawn.

Before choosing VIEW, ask: if the companion vanished and only the text stayed, would the reader lose anything? A companion that repeats the text, lays it out again as tabs or cards, counts clicks, or shows one fixed shape loses nothing: answer NONE.`;

/** The user asked, in words, for something to look at or play with. */
const ASKS_TO_SEE = /\b(?:show me|show (?:it|this|that)|visuali[sz]\w*|a visual|picture (?:it|this|that)|draw\w*|plot\w*|graph (?:it|this|that)|chart|diagram|interactive|simulat\w+|animat\w+|let me (?:play|try|adjust|change|drag)|i can (?:change|adjust|drag|move)|slider|calculator|quiz me|practi[cs]e|flashcards?)\b/i;
// Typed fast and often misspelt ("dont udnerstand"), so "understand" is matched loosely.
const CONFUSED = /\b(?:don'?t|do not|cannot|can'?t|not)\s+(?:really\s+|even\s+)?(?:get|u\w{8,12}|see|picture|imagine|follow)\b|\bconfus\w+|\blost me\b|\bmakes? no sense\b/i;
// A request may open with a linking word ("Now write 1200 words on…"); it is a writing task all the same.
const WRITING_TASK = /^\s*(?:(?:now|then|next|also|and|so|ok|okay)[,\s]+)?(?:please\s+|can you\s+|could you\s+)?(?:write|draft|rewrite|rephrase|summari[sz]e|translate|proofread|edit|compose)\b|\b(?:essay|cover letter|email|blog post|paragraph)\b/i;
// Asked to derive or prove: the answer is a chain of steps, and a figure beside it showed one frozen moment of it.
const DERIVATION = /\b(?:derive|derivation|prove|proof|show that)\b/i;
const NOT_A_PHOTO = /\b(?:diagram|figure|chart|graph|plot|illustration|schematic|infographic|logo|screenshot|formula|equation|algorithm|theorem)s?\b/i;

export const asksToSee = (question: string): boolean => ASKS_TO_SEE.test(question);
export const saysConfused = (question: string): boolean => CONFUSED.test(question);

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/** A short follow-up ("how", "so am i right", "is that a hyperplane?") that names nothing to build. */
export function shortFollowUp(question: string): boolean {
  return wordCount(question.split(/\n\n\(Asked about this highlighted passage:/)[0]) <= 8 && !asksToSee(question);
}

/**
 * Turns whose question alone rules a view out, before any model call. Photos
 * are still possible for them ("best sights in Lisbon" is four words), so
 * these turns are routed once, after the answer, instead of twice.
 */
/**
 * A short question that can open a chat by itself: at least four words, not
 * about a highlighted passage ("what is this?" in an Ask here card stays
 * quiet), and not opening with a word that leans on something said before.
 */
function standsAlone(question: string): boolean {
  if (/\(Asked about this highlighted passage:/.test(question)) return false;
  if (/^\s*(?:so|and|but|then|ok|okay|right|wait|hmm|also|yes|no)\b/i.test(question)) return false;
  // Four words is already a whole question ("How do tides work?", refused in the app); three is "what is this?".
  return wordCount(question) >= 4;
}

export function viewRuledOut(question: string, opening = false): string | null {
  if (asksToSee(question)) return null;
  if (WRITING_TASK.test(question)) return "writing_task";
  if (DERIVATION.test(question)) return "derivation";
  // A short question that opens a chat follows nothing: "How does a suspension
  // bridge carry its load?" was refused as a follow-up in the app.
  if (shortFollowUp(question) && !(opening && standsAlone(question))) return "short_followup";
  return null;
}

/** Reads the router's line of JSON; a bare word from an older prompt still counts. */
export function parseDecision(raw: string): CompanionDecision {
  const text = raw.trim();
  const brace = text.match(/\{[\s\S]*\}/)?.[0];
  if (brace) {
    try {
      const parsed = JSON.parse(brace) as Record<string, unknown>;
      const kind = String(parsed.kind ?? "").trim().toUpperCase();
      const list = (value: unknown) => (Array.isArray(value)
        ? value.filter((name): name is string => typeof name === "string").map((name) => name.replace(/\s+/g, " ").trim()).filter(Boolean)
        : []);
      const figures = list(parsed.figures);
      const withFigures = figures.length ? { figures } : {};
      if (kind === "VIEW") {
        const value = String(parsed.value ?? "").trim().toLowerCase() as ViewValue;
        const does = typeof parsed.does === "string" ? parsed.does.trim().slice(0, 200) : "";
        return { kind: "view", ...((VIEW_VALUES as readonly string[]).includes(value) ? { value } : {}), ...(does ? { does } : {}), ...withFigures };
      }
      if (kind === "PHOTOS") return { kind: "photos", photos: list(parsed.photos), ...withFigures };
      if (kind === "GADGET") return { kind: "gadget" };
      return { kind: "none", ...withFigures };
    } catch {
      // Fall through to the word reading below.
    }
  }
  const word = text.toUpperCase().match(/^\W*(NONE|GADGET)\b/)?.[1];
  // A bare VIEW names no purpose, and a view without one is what this replaces.
  return { kind: word === "GADGET" ? "gadget" : "none" };
}

const significant = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2);

/** Names worth a photo: short, concrete, and actually in the answer or the question. */
export function photoNames(names: string[], question: string, answer: string): string[] {
  const said = new Set(significant(`${question} ${answer}`));
  const kept: string[] = [];
  for (const name of names) {
    const words = significant(name);
    if (!words.length || wordCount(name) > 6 || name.length > 60 || NOT_A_PHOTO.test(name)) continue;
    if (!words.every((word) => said.has(word))) continue;
    if (!kept.some((other) => other.toLowerCase() === name.toLowerCase())) kept.push(name);
    if (kept.length === 6) break;
  }
  return kept;
}

/** Figure subjects worth a Garden search: short, and in the answer's or the question's own words. */
export function figureSubjects(subjects: string[], question: string, answer: string): string[] {
  const said = new Set(significant(`${question} ${answer}`));
  const kept: string[] = [];
  for (const subject of subjects) {
    const words = significant(subject);
    if (!words.length || wordCount(subject) > 5 || subject.length > 60) continue;
    if (!words.every((word) => said.has(word))) continue;
    if (!kept.some((other) => other.toLowerCase() === subject.toLowerCase())) kept.push(subject);
    if (kept.length === 2) break;
  }
  return kept;
}

/**
 * The router's choice after the local rules. A view survives only with a named
 * purpose that this turn can actually have.
 */
export function settleDecision(
  decision: CompanionDecision,
  context: {
    question: string;
    answer?: string;
    recentView?: boolean;
    recentPhotos?: boolean;
    /** True when nothing was said in the chat before this question. */
    opening?: boolean;
    /** Whether this chat has Garden documents to look in. Without them a figure subject can still be drawn (see the "figure" purpose). */
    gardens?: boolean;
  },
): CompanionDecision {
  const none = (reason: string): CompanionDecision => ({ kind: "none", reason });
  const { question } = context;
  const asked = asksToSee(question);
  // Figures ride along with any choice: they are looked up in the reader's own
  // documents when nothing else is shown. A figure under every follow-up of a
  // thread is the noise views used to be, so they need a real question, and a
  // thread that just got a companion does not get another unasked.
  // Whatever rules a view out for this question (a short follow-up, a writing
  // task) rules a figure out too: a 1200-word essay request came back with a
  // drawn figure because only the follow-up half was checked here.
  const figuresAllowed = asked || (!viewRuledOut(question, context.opening) && !context.recentView && !context.recentPhotos);
  const figures = context.answer !== undefined && figuresAllowed ? figureSubjects(decision.figures ?? [], question, context.answer) : [];
  const refused = (reason: string): CompanionDecision => (figures.length ? { kind: "photos", photos: [], figures } : none(reason));

  if (decision.kind === "none") return refused(decision.reason ?? "not_helpful");
  if (decision.kind === "gadget") return { kind: "gadget" };
  if (decision.kind === "photos") {
    // Names are checked against the answer; before it exists the kind stands.
    if (context.answer === undefined) return { kind: "photos", photos: decision.photos ?? [] };
    const photos = photoNames(decision.photos ?? [], question, context.answer);
    if (!photos.length && !figures.length) return none((decision.figures ?? []).length && !figuresAllowed ? "figures_not_asked" : "no_photo_subjects");
    return { kind: "photos", photos, ...(figures.length ? { figures } : {}) };
  }
  if (!decision.value) return refused("no_purpose");
  if (!decision.does) return refused("no_interaction");
  const ruledOut = viewRuledOut(question, context.opening);
  if (ruledOut) return refused(ruledOut);
  if (decision.value === "picture" && !asked && !saysConfused(question)) return refused("picture_not_asked");
  if (decision.value === "practice" && !asked) return refused("practice_not_asked");
  // One view explains a thread's idea; a view under every follow-up is noise.
  if (context.recentView && !asked) return refused("recent_view");
  // A view nobody asked for gives way to a figure from the reader's own
  // documents when one matches, so its figure subjects travel with it (checked
  // against the answer once there is one). A view that was asked for is built.
  const carried = asked ? [] : context.answer !== undefined ? figures : (decision.figures ?? []);
  return { kind: "view", value: decision.value, does: decision.does, ...(carried.length ? { figures: carried } : {}) };
}

// ---------------------------------------------------------------------------
// Is a built view worth showing?
// ---------------------------------------------------------------------------

export const USEFULNESS_CLASSES = ["ESSENTIAL", "HELPFUL", "REDUNDANT", "DECORATIVE", "CONFUSING"] as const;
export type Usefulness = (typeof USEFULNESS_CLASSES)[number];
export const shownWhen = (usefulness: Usefulness): boolean => usefulness === "ESSENTIAL" || usefulness === "HELPFUL";

/** The rubric, shared by the in-app review and the QA judge so both mean the same thing. */
export const USEFULNESS_RUBRIC = `Classify what the companion adds for this reader, who already has the answer's text directly above it:
- ESSENTIAL: it does the thing the user asked for (they asked to see, try, calculate or practise) and the text alone could not.
- HELPFUL: not asked for, but the reader can do or see something real that the text cannot give: change a number and get their own result, read a trend from a chart of the answer's data, see a correct computed drawing move with a control, see photos of the named things.
- REDUNDANT: it restates the answer: the same sentences, steps or table as cards, tabs, a selector or a list. Taking it away loses nothing.
- DECORATIVE: it has controls or a drawing, but they show nothing the reader needs: a counter, a slider over a made-up quantity, a fixed sketch, a picture loosely related to the topic.
- CONFUSING: something in it is wrong, contradicts the answer, uses other symbols or examples than the answer, or leaves the reader unsure what it shows.
When two fit, choose the lower one in this list.`;

/** The first USEFUL: line of a review reply, and the reply without it. */
export function parseUsefulness(reply: string): { usefulness?: Usefulness; rest: string } {
  const match = reply.match(/^\s*USEFUL(?:NESS)?\s*[:=]\s*\**\s*([A-Za-z]+)[^\n]*\n?/i);
  if (!match) return { rest: reply };
  const word = match[1].toUpperCase() as Usefulness;
  return { ...(USEFULNESS_CLASSES.includes(word) ? { usefulness: word } : {}), rest: reply.slice(match[0].length) };
}

const has = (program: string, names: string[]) => new RegExp(`\\b(?:${names.join("|")})\\(`).test(program);

/**
 * Shapes that are useless whatever they say, found without a model: the
 * answer re-laid out as tabs (a real trip plan came back as a stop selector
 * over the same four sentences), a click counter, a fixed hand-placed sketch.
 * Returns why, or null when the program at least has something to offer.
 */
export function viewUselessness(program: string, value?: ViewValue): string | null {
  const inputs = has(program, ["Slider", "Input", "TextArea", "DatePicker", "Checkbox", "Timer", "Form"]);
  const choosers = has(program, ["SegmentedControl", "Select", "RadioGroup", "Button", "IconButton", "Pressable", "Flashcard"]);
  const computedDrawing = has(program, ["Plot", "Chart", "Map"]);
  const svg = has(program, ["Svg"]);
  const photos = has(program, ["SearchImage", "Image", "Figure", "YouTube"]);
  const state = /^\s*\$\w+\s*=/m.test(program);
  if (!inputs && !choosers && !computedDrawing && !svg && !photos) return "static_text";
  // A figure asked for as a figure may be a fixed drawing; anywhere else a fixed sketch beside controls-free text is decoration.
  if (svg && !state && !computedDrawing && !photos && value !== "figure") return "static_sketch";
  if (value !== "practice" && !inputs && !computedDrawing && !svg && !photos) return "text_switcher";
  return null;
}

// ---------------------------------------------------------------------------
// Photo strips
// ---------------------------------------------------------------------------

export interface FoundPhoto {
  /** What the picture shows: the thing's name, or the figure's own caption. */
  name: string;
  /** An https URL, or a Garden asset path of this app (/garden/assets/…). */
  url: string;
  /** Where it is from, as the reader would say it: a Garden page, "Wikipedia", a site. */
  source?: string;
  /** The page it came from. */
  href?: string;
  /** A larger version of the same picture, for the viewer that opens when it is clicked. */
  full?: string;
  from?: "garden" | "wikipedia" | "web";
}

const quoted = (text: string) => `"${text.replace(/\\/g, "").replace(/"/g, "'").replace(/\s+/g, " ").trim()}"`;

/** The strip shown in the answer: real, already-found pictures, each with its caption and source. */
export function photosProgram(photos: FoundPhoto[]): string {
  const items = photos.map((_, index) => `p${index}`);
  // A single picture stands on its own at its full size (a Figure is at most
  // 560 px wide). Two or three share the row in equal columns, so each is as
  // large as the row allows and none is cut off or scrolled to; the columns
  // drop on a narrow card. Four or more scroll.
  const strip = photos.length === 1 ? "Col([p0])"
    : photos.length <= 3 ? `Grid([${items.join(", ")}], ${photos.length}, 170)`
    : `Carousel([${items.join(", ")}], 300)`;
  const optional = (value: string | undefined) => (value ? quoted(value) : "null");
  return [
    "root = Col([strip])",
    `strip = ${strip}`,
    // A document's figure is shown whole; a photo fills its frame.
    ...photos.map((photo, index) => `p${index} = Figure(${quoted(photo.url)}, ${quoted(photo.name)}, ${optional(photo.source)}, ${optional(photo.href)}, "${photo.from === "garden" ? "contain" : "cover"}"${photo.full && photo.full !== photo.url ? `, ${quoted(photo.full)}` : ""})`),
  ].join("\n");
}
