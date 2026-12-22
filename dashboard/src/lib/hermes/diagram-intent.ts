// Ordinary diagrams use the shared inline visualizer. The older Diagram Design
// pack stays available through its explicit command for its editorial style.
// Simulations are routed first; explicit commands retain the selected skill.

import type { HermesSurface } from "./config.ts";
import { asksForImageMarks } from "../image-annotation-prompt.ts";
import { interactiveVisualizerAvailable } from "./interactive-visualizer-config.ts";
import { DIAGRAM_IN_CHAT_SKILL } from "./interactive-visualizer-skills.ts";
import { requestProse } from "./request-language.ts";
import { companionExclusion, currentQuestion, visualDirections, wantsFunctionGraph } from "./answer-scope.ts";
export { DIAGRAM_IN_CHAT_SKILL } from "./interactive-visualizer-skills.ts";

/** The first-party skill directory name, which is also its slash command. */
export const DIAGRAM_DESIGN_SKILL = "diagram-design";

/**
 * The 27 things this skill draws, in the words people actually use for them.
 * Bare "chart" and "graph" are here because "make me a chart of the quarterly
 * numbers" is a bar chart request; they are only ever read next to a making
 * verb, never on their own.
 */
const DIAGRAM_NOUN =
  "(?:diagram|box[\\s-]and[\\s-]arrows?(?:\\s+layout)?|flow[\\s-]?chart|org(?:ani[sz]ation(?:al)?)?[\\s-]?chart|swim[\\s-]?lane(?:s)?|lifecycle|architecture|topology|wireframe|schematic|sequence|state[\\s-]machine|entity[\\s-]relationship|er[\\s-]diagram|data[\\s-]model|timeline|roadmap|gantt|quadrant|2\\s?x\\s?2|venn|pyramid|funnel|radar[\\s-]chart|spider[\\s-]chart|bar[\\s-]chart|line[\\s-]chart|scatter[\\s-]?plot|tree|hierarchy|mind[\\s-]?map|layer[\\s-]stack|process[\\s-]map|value[\\s-]stream|chart|graph)";

/**
 * Asking for one to be made. Four shapes, because the same request is written
 * all four ways and missing one costs the whole turn:
 *
 *   "make me a swimlane of onboarding"    verb … noun
 *   "flowchart for the refund path"       noun-first
 *   "diagram the auth handshake"          the noun used as a verb
 *   "redraw this .drawio at slide size"   an existing diagram source
 */
const DRAW_VERB =
  "(?:make|draw|create|recreate|generate|build|produce|render|design|sketch|redraw|redo|mock\\s+up|put\\s+together|whip\\s+up)";
const ASK_VERB =
  "(?:give\\s+me|show\\s+me|i\\s+(?:want|need)|(?:can|could)\\s+you\\s+(?:show|give))";
const MAKE_VERB = `(?:${DRAW_VERB}|${ASK_VERB})`;

function verbWithDiagramNoun(verb: string): RegExp {
  return new RegExp(`\\b${verb}\\b[^.!?]{0,60}\\b${DIAGRAM_NOUN}\\b`, "i");
}
const DRAW_NOUN = verbWithDiagramNoun(DRAW_VERB);
const ASK_NOUN = verbWithDiagramNoun(ASK_VERB);

// "In this diagram" locates the subject of a question. Keep that reference
// available to explicit drawing requests such as "draw a branch in this diagram".
const DIAGRAM_REFERENCE = new RegExp(
  `\\b(?:in|on|at|within|from)\\s+(?:this|that|the|my|our|your)\\s+${DIAGRAM_NOUN}\\b`,
  "gi",
);

const NOUN_LED = new RegExp(
  // A noun-led request names the drawing directly. Do not scan arbitrary prose
  // between a noun and "of": "any sequence can be written as a sum of..."
  // describes mathematics and must not select a diagram authoring workflow.
  `(?:^|[.!?\\n])\\s*(?:please\\s+)?(?:(?:a|an|the)\\s+)?${DIAGRAM_NOUN}(?:\\s+diagram)?\\s+(?:of|for|showing|that\\s+shows|describing|covering)\\b`,
  "i",
);

/** Match an instruction such as "please diagram where...", including a later clause. */
const NOUN_AS_VERB =
  /(?:^|[.!?;:,\n]|\b(?:please|then|also|and|now|(?:can|could|would|will)\s+you|help\s+me|let['’]s|you\s+to)\b)\s*(?:diagram|sketch(?:\s+out)?|map\s+out|draw\s+(?:up|out)|chart|lay\s+out|visuali[sz]e)\s+(?:the|this|that|these|those|our|my|a|an|it|how|what|where|who)\b/i;

/** A source that is already a diagram: redraw it, whatever the sentence says. */
const DIAGRAM_SOURCE =
  /\.(?:drawio|drawio\.png|drawio\.svg|mmd|mermaid)\b|\bmermaid\b|\bdraw\.?io\b|```\s*mermaid/i;

/**
 * Talking *about* diagrams rather than asking for one, plus the two neighbours
 * that would otherwise be stolen: a request for diagram *markup* (the person
 * wants text they can paste into their own renderer, and upstream's whole
 * position is that a redrawn diagram is not a rendered Mermaid one), and a
 * request for a picture, which belongs to image generation.
 */
const DISCUSSION_ONLY =
  /\b(?:what\s+(?:is|are)\b|what'?s\s+the\s+difference|which\s+(?:tool|app|library|software)|how\s+do\s+i\s+(?:make|draw|create)\b|tell\s+me\s+about\b|explain\s+(?:what|how)\s+[^.!?]{0,40}\b(?:diagram|chart)s?\b|pros?\s+and\s+cons?)/i;

const MARKUP_REQUEST =
  /\b(?:mermaid|graphviz|plantuml|dot|d2|excalidraw)\s+(?:code|source|syntax|markup|snippet|block|file)\b|\bwrite\s+(?:me\s+)?(?:the\s+)?(?:mermaid|graphviz|plantuml|dot)\b|\bas\s+mermaid\b|\bin\s+mermaid\s+(?:syntax|format)\b/i;

/**
 * A question that never asks for anything to be made. "What's on the roadmap
 * for next quarter?" reads as noun-then-"for" and would otherwise be drawn as a
 * timeline; an interrogative opening with no making verb anywhere in it is a
 * question about the subject, not a request for a picture of it.
 */
const QUESTION_WITHOUT_REQUEST = new RegExp(
  `^\\s*(?:what|what'?s|when|where|who|whom|why|how)\\b(?![\\s\\S]*\\b${MAKE_VERB}\\b)`,
  "i",
);

const PICTURE_REQUEST =
  /\b(?:photo(?:realistic)?|picture|illustration|logo|icon|wallpaper|poster|artwork|painting|portrait|comic|sticker)\b/i;

/**
 * Motion and manipulation belong to the interactive visualizer, which runs
 * ahead of this in both chains. This is the second guard, for the case where it
 * declined and the request is still not a static drawing.
 */
const INTERACTIVE_REQUEST =
  /\b(?:interactive|simulat(?:e|ion)|slider|playable|three\.?js|webgl|3-?d\s+(?:model|scene|object))\b/i;

/** A link is not prose; it is stripped before any test so a URL cannot match one. */
const ANY_URL = /\bhttps?:\/\/\S+/gi;

/**
 * A short follow-up to a diagram that was just drawn. Skill guidance is injected
 * per turn, so "make the boxes wider" arrives with none of the connector rules
 * that produced the first one unless the skill is selected again.
 */
const REVISION_REQUEST =
  /^(?:(?:can|could|would|will|please)\s+you\s+|please\s+|now\s+)?(?:(?:make|move|swap|change|add|remove|drop|widen|shrink|resize|recolo(?:u)?r|tweak|adjust|fix|redo|redraw|split|merge|flip|rotate|relabel|rename|simplify|clean\s+up|try)\b[^.!?]{0,80}|(?:try|do)\s+(?:it|that)\s+again)[?.!]*$/i;

const DIAGRAM_CONTEXT =
  /(?:\/diagram-(?:in-chat|design)\b|diagram-in-chat|diagram-design|\b(?:diagram|flowchart|swimlane|org chart|quadrant|venn|gantt)\b)/i;

function drewADiagramRecently(
  priorMessages: ReadonlyArray<{ role: string; content: string }> | undefined,
): boolean {
  const last = priorMessages?.slice(-8).findLast(message => message.role === "assistant");
  return Boolean(last && DIAGRAM_CONTEXT.test(last.content));
}

export interface DiagramIntentInput {
  text: string;
  hasImageAttachment?: boolean;
  surface: HermesSurface;
  authenticated: boolean;
  priorMessages?: ReadonlyArray<{ role: string; content: string }>;
}

export function shouldAutoSelectDiagramInChat(input: DiagramIntentInput): boolean {
  // Pasted code, quotes and documents are material, not the request.
  const text = requestProse(currentQuestion(input.text)).trim();
  // Both conversational surfaces, and neither of the unauthenticated ones:
  // the diagram is filed as an artifact on the conversation. An explicit
  // command already says what the turn is, so never argue with one.
  const available = interactiveVisualizerAvailable(input.surface, input.authenticated);
  if (!available || !text || text.startsWith("/")) return false;
  if (companionExclusion(text) || wantsFunctionGraph(text, input.priorMessages)) return false;
  const prose = visualDirections(text.replace(ANY_URL, " "));
  // Keep drawing on a supplied image in the image-annotation tool.
  if (input.hasImageAttachment && asksForImageMarks(prose)) return false;
  if (
    DISCUSSION_ONLY.test(prose) ||
    /\b(?:in|on) (?:the |this |my )?(?:chart|graph|diagram) (?:i sent|i uploaded|below)\b/i.test(prose) ||
    MARKUP_REQUEST.test(prose) ||
    INTERACTIVE_REQUEST.test(prose.split(/\b(?:of|about)\b/i)[0]) ||
    QUESTION_WITHOUT_REQUEST.test(prose)
  ) {
    return false;
  }
  const withoutReferences = prose.replace(DIAGRAM_REFERENCE, " ");
  const asks =
    DRAW_NOUN.test(prose) ||
    ASK_NOUN.test(withoutReferences) ||
    NOUN_LED.test(prose) ||
    NOUN_AS_VERB.test(prose) ||
    DIAGRAM_SOURCE.test(prose);
  // "draw me a picture of the office" is image generation. A diagram source in
  // hand outranks that, because "redraw this .drawio as an illustration" is
  // still this skill's job.
  if (asks && PICTURE_REQUEST.test(prose) && !DIAGRAM_SOURCE.test(prose)) {
    return false;
  }
  if (asks) return true;
  return (
    REVISION_REQUEST.test(prose) && !/\b(?:explanation|essay|note|wording|proof|list|section|lesson|derivations?|markdown)\b/i.test(prose)
    && drewADiagramRecently(input.priorMessages)
  );
}

/**
 * Whether the skill is actually installed is not decided here. The caller
 * resolves the selection and falls back to the plain text when it turns out to
 * be unavailable — the same answer this module would give, and one fewer place
 * that has to know what the skill needs to run.
 */
export function diagramCommandText(
  input: DiagramIntentInput,
): { text: string; automatic: boolean } {
  const automatic = shouldAutoSelectDiagramInChat(input);
  return {
    text: automatic ? `/${DIAGRAM_IN_CHAT_SKILL} ${input.text}` : input.text,
    automatic,
  };
}
