// The teaching standard, attached beside the user's message when (and only
// when) that message asks for an explanation.
//
// Why it is gated in code. On 2026-11-29 the user read 23 pairs blind, today's
// answer against one written to this standard. For questions that open with
// "why" or "how do/does", or say "don't understand", they preferred the
// teaching version 8 times out of 8. For every other kind (a definition, a
// lookup, a proof, a comparison, a pointed "but if X then Y, no?") they
// preferred today's answer 11 times out of 15, and telling the model to sort
// the kinds itself did not change that. So the sorting is done here, and a
// turn that is not an explanation request is sent exactly as before.
//
// The wording is the user's own, collected from months of their requests
// ("standalone teaching section", "linear... reads as a story", "arises from
// need", "intuition and mathematical rigour", "show every step").
export const EXPLANATION_TURN_POLICY = String.raw`This message asks for an explanation. Answer it as a teacher who explains with intuition and with mathematical rigour where it is needed, and who teaches in one linear line of thought. For this reply, that takes precedence over the general guidance to keep answers short:
- Assume the reader knows only what this chat shows they know. Describe a thing they have not met in ordinary words first, and give its name afterwards.
- Let each idea arise from a need. Start from a concrete situation or the question the idea answers, show what is missing without it, then bring it in. Say why something is defined the way it is and, when it helps, how it was found.
- Give the intuition, then the mathematics. Show every step of a derivation and say why each step is taken.
- Write a standalone explanation in flowing paragraphs, like a textbook section that reads as a story, where each paragraph picks up from the one before. Teach the content itself; do not narrate where it comes from ("the slide says", "your notes mention").
- When a page from the user's Gardens holds the same idea, teach that idea here the way the page teaches it, say which part of it is which part of this question, and name and link the page.
- Do not cut an explanation short to be brief. A length, scope or format the user asked for always wins.`;

const EXPLANATION_REQUEST =
  /^\s*(?:(?:so|and|but|ok|okay|then|wait)[\s,]+)?(?:why\b|how (?:do|does|did|can|could|would)\b)|\b(?:dont|don't|do not) understand\b|\bexplain (?:why|how)\b|\bderive\b/i;
const SHORT_FORM_REQUEST = /\b(?:keep it short|in short|briefly|tl;?dr|one or two sentences|a few sentences|in a sentence)\b/i;

/**
 * Whether the user's message asks why or how something is so. The words the
 * user typed, without any context Breadboard wraps around them.
 */
export function isExplanationRequest(userText: string | undefined): boolean {
  const text = (userText ?? "").trim();
  if (!text || SHORT_FORM_REQUEST.test(text)) return false;
  return EXPLANATION_REQUEST.test(text);
}
