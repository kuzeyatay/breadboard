// Generated from Breadboard desktop by mobile/scripts/sync-motion.mjs.

/**
 * The volumetric orbs, and only those, for the status-line orb.
 *
 * `thinking-orbs` ships nine states. Seven of them read as a sphere seen in
 * the round — particles on tilted orbits, a scan meridian crossing a dotted
 * globe, bands and strands wrapping a body. Two do not: `breathing` is a
 * face-on ring and `shaping` is a flat outline morphing circle → triangle →
 * square. Those two are excluded here; the status line uses the spherical
 * set, with `composing` reserved for Thinking. `breathing` is not unused:
 * it is the generic loading mark (`components/breadboard-loader.tsx`), which
 * reaches the library directly rather than through `<ThinkingOrb>`.
 *
 * Nothing in the library enforces that, so the exclusion lives in this type: a
 * state outside this list cannot be passed to `<ThinkingOrb>`.
 */
export const VOLUMETRIC_ORB_STATES = [
  "working",
  "searching",
  "solving",
  "listening",
  "connecting",
  "weaving",
  "composing",
] as const;

export type VolumetricOrbState = (typeof VOLUMETRIC_ORB_STATES)[number];

const VOLUMETRIC = new Set<string>(VOLUMETRIC_ORB_STATES);

export function isVolumetricOrbState(value: unknown): value is VolumetricOrbState {
  return typeof value === "string" && VOLUMETRIC.has(value);
}

/**
 * Which orb a live status line uses, matched on its activity words.
 *
 * The chat's activity label is free text assembled from tool names, agent
 * names and lifecycle beats (see `hermes/activity-panel.tsx`), so this matches
 * on the words that actually recur there rather than on a closed enum. The
 * earliest activity word wins: "Planning research" is planning, and "Building
 * a web page" is building, even though both mention a search-related word.
 */
// Stems, anchored at the start of a word only: the labels are written in the
// present participle ("Searching the web", "Reading the PDF"), so a closing
// \b would match none of them.
const LABEL_ORBS: ReadonlyArray<readonly [RegExp, VolumetricOrbState]> = [
  [/^thinking\b/i, "composing"],
  [/\b(search|brows|googl|look(ing)? up|research|fetch|crawl|web|find)/i, "searching"],
  [/\b(listen|voice|speech|transcrib|dictat|hearing|record(?:ing)?\s+(?:audio|voice|speech|meeting))/i, "listening"],
  [/\b(connect|start|launch|wait|queu|prepar|load|attach|sync|delegat)/i, "connecting"],
  [/\b(writ|draft|compos|answer|summar|render|format|reply|work|run|process|record)/i, "working"],
  [/\b(build|generat|creat|weav|assembl|design|edit|apply|install)/i, "weaving"],
  [/\b(solv|comput|calculat|analys|analyz|reason|plan|review|check|test|debug|read|inspect|choos)/i, "solving"],
];

/**
 * An absent label means Thinking, matching the status row's default. Other
 * unrecognised activities get `working`, keeping the sash exclusive to Thinking.
 */
export function orbStateForLabel(label: string | undefined): VolumetricOrbState {
  const activity = label?.trim();
  if (!activity) return "composing";
  let state: VolumetricOrbState = "working";
  let firstMatch = Infinity;
  for (const [pattern, candidate] of LABEL_ORBS) {
    const match = pattern.exec(activity);
    if (match && match.index < firstMatch) {
      state = candidate;
      firstMatch = match.index;
    }
  }
  return state;
}


/** A clip Broski can play: the original gestures plus feelings. Mirrors `broski-engine.ts`. */
export type BroskiGesture =
  | "blink" | "doubleBlink" | "winkLeft" | "winkRight" | "smile" | "tilt" | "nod" | "shake"
  | "lookAround" | "surprised" | "squint" | "think" | "listen" | "sleep"
  // Feelings.
  | "laugh" | "joy" | "sad" | "confused" | "excited" | "amazed" | "skeptical"
  | "proud" | "nervous" | "yawn" | "giggle";

export const BROSKI_FEELINGS = [
  "laugh", "joy", "sad", "confused", "excited", "amazed", "skeptical", "proud", "nervous", "yawn", "giggle",
] as const satisfies readonly BroskiGesture[];

export type BroskiStage = VolumetricOrbState | "waiting" | "idle";

/**
 * What Broski is doing for a status line: the same stage the thinking orb would
 * have picked (so it changes when the orb would change icon), plus "waiting"
 * when the turn is parked on the user, and "idle" once the turn is over.
 */
export function broskiStageFor(label: string | undefined, active: boolean): BroskiStage {
  if (!active) return "idle";
  if (label && /waiting|permission|your answer/i.test(label)) return "waiting";
  return orbStateForLabel(label);
}

/** Clips a stage cycles through while it lasts, one every few seconds. */
export const STAGE_GESTURES: Record<BroskiStage, readonly BroskiGesture[]> = {
  composing: ["think", "skeptical", "think", "confused"],
  searching: ["lookAround", "amazed"],
  solving: ["squint", "think", "skeptical"],
  listening: ["listen", "nod"],
  connecting: ["doubleBlink", "tilt", "yawn"],
  working: ["nod", "proud"],
  weaving: ["excited", "smile", "tilt"],
  waiting: ["listen", "nervous", "blink"],
  idle: [],
};

const SORRY = /\b(sorry|unfortunately|can(?:no|')t|unable|fail(?:ed|s|ure|ing)?|errors?|broken|crash(?:ed|es)?|not possible|couldn't|won't work|missing|denied)\b/i;
const FUNNY = /(😂|🤣|😄|\b(haha+|lol|lmao|funny|joke|hilarious)\b)/i;
const WIN = /(🎉|✅|🚀|\b(done|great|perfect|success(?:ful(?:ly)?)?|succeeded|congrat\w*|works|fixed|passed|shipped|ready|solved)\b)/i;
const WOW = /(🤯|\b(wow|amazing|incredible|whoa|huge|impressive|surprising(?:ly)?)\b)/i;
const CAREFUL = /(⚠️|\b(warning|careful|caution|risky?|danger(?:ous)?|beware|destructive|irreversible)\b)/i;
const UNSURE = /\b(not sure|unclear|uncertain|hard to say|it depends|depends on|ambiguous|hmm+)\b/i;
const GLAD = /(❤️|😊|\b(glad|happy to|love|welcome|enjoy|thanks|thank you)\b)/i;

/** Words in an answer that set Broski's feeling, in the order they are checked. */
const ANSWER_WORDS: ReadonlyArray<readonly [RegExp, BroskiGesture]> = [
  [SORRY, "sad"], [CAREFUL, "nervous"], [FUNNY, "laugh"], [WOW, "amazed"],
  [UNSURE, "confused"], [WIN, "excited"], [GLAD, "joy"],
];

/**
 * The feeling a stretch of answer text carries, or `null` when nothing in it
 * stands out. While an answer streams, each new stretch is read as it arrives,
 * so "the build failed" makes him sad the moment those words appear. Of the
 * words found, the one written last wins: it is what is being said now.
 */
export function broskiFeelingInAnswer(text: string): BroskiGesture | null {
  let best: BroskiGesture | null = null;
  let at = -1;
  for (const [pattern, feeling] of ANSWER_WORDS) {
    const all = new RegExp(pattern.source, "gi");
    for (const match of text.matchAll(all)) {
      if (match.index > at) { at = match.index; best = feeling; }
    }
  }
  return best;
}

/**
 * Broski's reaction to a finished answer. Cheap word checks only: it reads the
 * tone of the reply, it does not need to understand it.
 */
export function broskiReactionFor(answer: string | undefined, failed: boolean): BroskiGesture {
  if (failed) return "sad";
  const text = (answer ?? "").trim();
  if (!text) return "confused";
  const tail = text.slice(-500);
  if (SORRY.test(tail)) return "sad";
  if (FUNNY.test(tail)) return "laugh";
  if (WOW.test(tail)) return "amazed";
  if (/\?\s*$/.test(text)) return "tilt";
  if (WIN.test(tail)) return /!/.test(tail) ? "excited" : "proud";
  if (/```/.test(text)) return "nod";
  return "smile";
}

/**
 * How Broski feels about what you are typing, or `null` when nothing stands
 * out. Played once per new feeling while you type, and again when you send.
 */
export function broskiFeelingForPrompt(prompt: string): BroskiGesture | null {
  const text = prompt.trim();
  if (!text) return null;
  if (/\b(thanks?|thank you|ty|love (it|you|this)|you('re| are) (great|the best|awesome))\b|❤|🙏/i.test(text)) return "joy";
  if (FUNNY.test(text)) return "giggle";
  if (/\b(wtf|damn|broken|annoying|hate|stupid|useless|again\?!?)\b|!!/i.test(text)) return "nervous";
  if (/\b(bug|crash|error|fails?|not working|doesn't work|issue|problem)\b/i.test(text)) return "skeptical";
  if (WOW.test(text) || /\b(cool|awesome|nice|lets go|let's go)\b/i.test(text)) return "excited";
  if (/\b(sad|tired|sick|bad day|stressed|lonely)\b/i.test(text)) return "sad";
  if (/\b(why|how come|what if|confus\w*|explain)\b/i.test(text)) return "confused";
  return null;
}
