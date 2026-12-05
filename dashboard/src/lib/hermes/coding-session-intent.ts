import type { HermesSurface } from "./config.ts";

// "Tell my Codex session to rerun the tests" has to select the codex skill,
// because a skill is only in scope for a turn that invoked it and nobody is
// expected to type `/codex` every time. This module decides when a plain
// sentence counts as that invocation, and for which of the two tools.
//
// The bar is an *instruction to reach the other tool*: a verb aimed at Codex or
// Claude Code as the recipient, a request to start a session there, or a
// question about what a session there said. A chat that merely mentions either
// product ("is Codex better at Rust?") must not have its turn bound to a skill
// that can message a coding agent, so a bare name never fires.

export const CODEX_SESSION_SKILL = "codex";
export const CLAUDE_CODE_SESSION_SKILL = "claude-code";
export const CODING_SESSION_SKILLS = [CODEX_SESSION_SKILL, CLAUDE_CODE_SESSION_SKILL] as const;
export type CodingSessionSkill = (typeof CODING_SESSION_SKILLS)[number];

const TARGET = "(codex|claude[\\s-]?code)";
const OWNED = "(?:(?:my|the|that|this|our|a|an|another|new|running|active|current|other)\\s+){0,3}";

/** tell / ask / steer … Codex — the tool is who the verb is aimed at. */
const ADDRESSED = new RegExp(
  `\\b(?:tell|ask|message|msg|ping|steer|nudge|remind|instruct|brief)\\s+(?!me\\b|us\\b)${OWNED}${TARGET}\\b`
  // "have Codex fix it" is an instruction; "I have Codex installed" is not.
  + `|(?<!\\b(?:i|we|you|they)\\s)\\b(?:have|get|let|make)\\s+${OWNED}${TARGET}\\s+(?!installed|open|running|set|configured|access)[a-z]+`,
  "i",
);
/** send / forward / hand … to Codex. */
const DELIVERED = new RegExp(
  `\\b(?:send|sent|forward|relay|pass|hand|give|post|push|delegate|assign|route)\\b[\\s\\S]{0,160}?\\b(?:to|into|onto|over\\s+to)\\s+${OWNED}${TARGET}\\b`,
  "i",
);
/** start / open … a Codex session; start a session in Codex. */
const STARTED = new RegExp(
  `\\b(?:start|open|launch|create|begin|make|spin\\s+up|kick\\s+off|fire\\s+up)\\s+${OWNED}${TARGET}\\s+(?:session|thread|chat|task|conversation|run|agent)\\b`
  + `|\\b(?:start|open|launch|create|begin|make|spin\\s+up|kick\\s+off|fire\\s+up)\\s+${OWNED}(?:session|thread|chat|task|conversation|run)\\s+(?:in|on|with)\\s+${TARGET}\\b`,
  "i",
);
/** what did Codex say; check on my Claude Code session; is Codex done. */
const ASKED_ABOUT = new RegExp(
  `\\b(?:what\\s+(?:did|has|is|does)|what's|how\\s+is|how's|check(?:\\s+(?:on|in\\s+on|with))?|is|has|did)\\s+${OWNED}${TARGET}\\b[\\s\\S]{0,60}?\\b(?:say|said|saying|reply|replied|answer|answered|respond|responded|doing|done|finished|finish|working|stuck|waiting|status|progress|session|thread)\\b`,
  "i",
);

/**
 * Reports of something already done, and questions about the products rather
 * than requests to use them.
 */
const NOT_A_REQUEST = new RegExp(
  `\\b(?:i|we)\\s+(?:just\\s+|already\\s+)?(?:asked|told|sent|messaged|pinged|started|opened|launched)\\b`
  + `|\\b(?:what|who)\\s+(?:is|are)\\s+${TARGET}\\b(?![\\s\\S]{0,60}\\b(?:say|said|saying|doing|working|status)\\b)`,
  "i",
);

/** A short follow-up to a turn that just reached one of the tools. */
const FOLLOW_UP =
  /\b(?:it|its|that\s+session|the\s+session|the\s+thread|reply|replied|answer(?:ed)?|say|said|respond(?:ed)?|done|finished|status|progress|again|also\s+(?:tell|ask))\b/i;

function skillFor(match: RegExpExecArray | null): CodingSessionSkill | null {
  const named = match?.slice(1).find((group) => typeof group === "string" && group.length > 0);
  if (!named) return null;
  return /codex/i.test(named) ? CODEX_SESSION_SKILL : CLAUDE_CODE_SESSION_SKILL;
}

/** Which tool a sentence asks Breadboard to reach, or null when it asks for neither. */
export function codingSessionRequest(text: string): CodingSessionSkill | null {
  if (NOT_A_REQUEST.test(text)) return null;
  let first: { index: number; skill: CodingSessionSkill } | null = null;
  for (const pattern of [ADDRESSED, DELIVERED, STARTED, ASKED_ABOUT]) {
    const match = pattern.exec(text);
    const skill = skillFor(match);
    if (match && skill && (!first || match.index < first.index)) first = { index: match.index, skill };
  }
  return first?.skill ?? null;
}

function priorSkill(priorMessages: ReadonlyArray<{ role: string; content: string }> | undefined): CodingSessionSkill | null {
  const latestUser = [...(priorMessages ?? [])].reverse().find((message) => message.role === "user")?.content.trim();
  if (!latestUser) return null;
  const invoked = /^\/(codex|claude-code)(?:\s|$)/i.exec(latestUser);
  if (invoked) return invoked[1].toLowerCase() as CodingSessionSkill;
  return codingSessionRequest(latestUser);
}

export function codingSessionCommandText(input: {
  text: string;
  surface: HermesSurface;
  authenticated: boolean;
  priorMessages?: ReadonlyArray<{ role: string; content: string }>;
}): { text: string; automatic: boolean; skill: CodingSessionSkill | null } {
  const text = input.text.trim();
  const available =
    input.authenticated &&
    (input.surface === "dashboard_terminal" || input.surface === "garden_chat");
  // A turn that already selected a skill keeps it: only one may run per turn.
  if (!available || !text || text.startsWith("/")) return { text: input.text, automatic: false, skill: null };
  const skill = codingSessionRequest(text)
    // "What did it say?" right after a relay is still the same errand.
    ?? (text.length <= 240 && FOLLOW_UP.test(text) && !NOT_A_REQUEST.test(text) ? priorSkill(input.priorMessages) : null);
  return skill
    ? { text: `/${skill} ${input.text}`, automatic: true, skill }
    : { text: input.text, automatic: false, skill: null };
}
