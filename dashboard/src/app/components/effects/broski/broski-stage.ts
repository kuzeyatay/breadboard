import { orbStateForLabel, type VolumetricOrbState } from "../orb-state.ts";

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

// ---------------------------------------------------------------- preference

const KEY = "breadboard:broski-persona";
const CHANGE_EVENT = "breadboard:broski-persona-change";

/** On by default: Broski stands in for the thinking orb until the switch is turned off. */
export function getBroskiEnabled(): boolean {
  try { return window.localStorage.getItem(KEY) !== "false"; } catch { return true; }
}

export function setBroskiEnabled(value: boolean): boolean {
  try {
    window.localStorage.setItem(KEY, String(value));
    window.dispatchEvent(new Event(CHANGE_EVENT));
    return true;
  } catch { return false; }
}

export function subscribeBroski(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}
