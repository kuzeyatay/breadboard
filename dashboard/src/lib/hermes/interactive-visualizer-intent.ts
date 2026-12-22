import type { HermesSurface } from "./config.ts";
import { interactiveVisualizerAvailable } from "./interactive-visualizer-config.ts";
import { requestKeywords } from "./request-language.ts";
import { companionExclusion, currentQuestion, visualDirections } from "./answer-scope.ts";

// Movement and controls can be the subject of a question. Only require
// an artifact when the requested output itself moves or can be operated.
const EXPLICIT_VISUALIZER =
  /^(?:animate|visuali[sz]e)\b|\b(?:interactive\s+(?:[23]d\s+)?(?:visuali[sz](?:ation|er)|diagram|graph|plot|display|animation|model|simulation)|visuali[sz]er|[23]d\s+(?:model|diagram)|three(?:\.js)?\s+(?:model|scene)|animation|sliders?)\b/i;
const MANIPULATION =
  /\b(?:lets? (?:me|us)|as (?:i|we)|(?:where|that|which) (?:i|we) (?:can|could)|(?:i|we) (?:should be able to|(?:want|need) to be able to)|ability to|controls? to) (?:rotate|zoom|play|pause|reset|step through|control|change|adjust|vary|drag|move)\b|\b(?:with|using|via) (?:\w+ ){0,3}(?:slider|interactive)\b/i;
const SOURCE_CODE_REQUEST =
  /\b(?:source code|code sample|write (?:the )?(?:html|javascript|typescript|react)|react component|implementation code)\b/i;
const STATIC_IMAGE_REQUEST =
  /\b(?:generate|draw|make|create)\b[\s\S]{0,60}\b(?:photo|poster|wallpaper|static image|illustration)\b/i;
const BASIC_CALCULATION =
  /^\s*(?:calculate|compute|what is|solve)\b[\s\S]{0,180}(?:\d|equation|percent|sum|product)\s*[?.]?\s*$/i;
// Mentioning a visualizer is not asking to create one. In particular, research
// questions must not acquire a mandatory artifact at the end of the turn.
const REQUEST_PREFIX =
  /^(?:(?:please\s+)?(?:can|could|would|will)\s+you\s+|(?:i\s+(?:want|need|would like)\s+(?:you\s+to\s+)?)|please\s+)?/i;
const CREATION_REQUEST =
  /^(?:please\s+)?(?:create|build|make|generate|draw|plot|graph|render|design|visuali[sz]e|simulate|animate|demonstrate|show|give|explain)\b/i;
const BARE_VISUALIZER_REQUEST =
  /^(?:an?\s+)?(?:interactive\s+(?:visuali[sz](?:ation|er)|diagram|graph|plot|animation|model|simulation)|sliders?|[23]d\s+(?:model|diagram))\s+(?:of|for|that|showing|:)\s*/i;
const TOOL_DISCOVERY =
  /\b(?:open[ -]source|alternatives?|libraries|frameworks|software|recommendations?)\b/i;

function hasVisualizationCreationIntent(text: string): boolean {
  const prompt = visualDirections(text);
  if (!prompt || companionExclusion(text)) return false;
  return prompt.split(/(?:[.!?;]\s+|\n+)/).some((sentence) => {
    let request = sentence.trim().replace(/^(?:(?:and|also|then|now)[, ]+)+/i, "").replace(REQUEST_PREFIX, "");
    // Two instructions in the same sentence. Keep "how do I ... and
    // build ...?" and "so I can ... and build ..." as the reader's actions.
    if (/^(?:recommend|select|choose|suggest|list|rank|order)\b/i.test(request) &&
        !/\b(?:i|we|how to|where|which|that)\b/i.test(request)) {
      request = request.split(/\band\s+(?:then )?(?=(?:build|create|make|draw|render)\b)/i).at(-1)!;
    }
    if (BARE_VISUALIZER_REQUEST.test(request)) return true;
    if (/(?:^|[,;] |\b(?:then|and|also) )let (?:me|us) (?:change|adjust|vary|drag|move|control|rotate|zoom)\b/i.test(request)
        && EXPLICIT_VISUALIZER.test(request)) return true;
    if (!CREATION_REQUEST.test(request) || /^show (?:me )?(?:where|how (?:i|we) (?:can|could))\b/i.test(request)) return false;
    if (/^(?:show|give|explain)\b/i.test(request) && TOOL_DISCOVERY.test(request)) return false;
    if (/^(?:explain|show|give)\b/i.test(request) && /\b(?:i (?:sent|shared|uploaded)|(?:this|the) existing|how (?:\w+ ){0,5}differs?|interactive (?:animation|diagram|model) works)\b/i.test(request)) return false;
    if (/^explain\b/i.test(request) && !/\b(?:let (?:me|us)|as (?:i|we)|(?:via|with|using|through) (?:an? )?(?:interactive|animations?|sliders?))\b/i.test(prompt)) return false;
    const subject = request.split(/\b(?:of|about|from|how|where|on)\b/i)[0];
    if (EXPLICIT_VISUALIZER.test(subject) || /\b(?:diagram|plot|graph|model|simulation) with adjustable\b/i.test(subject)) return true;
    if (/\bdiagram of\b/i.test(request)) return false;
    return MANIPULATION.test(prompt);
  });
}
const RETRY_REQUEST =
  /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:(?:try|retry|run|generate|build)(?:\s+it|\s+that|\s+this)?\s+(?:again|once more)|retry(?:\s+it|\s+that|\s+this)?)[?.!]*$/i;
const VISUALIZER_FAILURE =
  /(?:visuali[sz]er[\s\S]{0,80}(?:failed|rejected|not published)|renderer rejected|diagram .*schema|no working artifact was produced)/i;

function isVisualizerRetry(input: {
  text: string;
  priorMessages?: ReadonlyArray<{ role: string; content: string }>;
}): boolean {
  if (!RETRY_REQUEST.test(input.text.trim())) return false;
  const prior = input.priorMessages ?? [];
  const user = prior.findLast((message) => message.role === "user");
  if (user) {
    return /^\s*\/interactive-visualizer(?:-in-chat)?\b/i.test(user.content) ||
      hasVisualizationCreationIntent(user.content);
  }
  const assistant = prior.findLast((message) => message.role === "assistant");
  return Boolean(assistant && VISUALIZER_FAILURE.test(assistant.content));
}

export function shouldAutoSelectInteractiveVisualizer(input: {
  text: string;
  surface: HermesSurface;
  authenticated: boolean;
  /**
   * The text is another agent's report handed back for synthesis, not a person
   * asking for anything. Reports carry this vocabulary on their own — a
   * robotics brief says "simulation", an economics one says "control" — and
   * reading that as a request for an interactive model selects the skill on
   * words nobody typed, then holds the synthesis to a visualizer the turn was
   * never asked to build. Map grounding, web grounding and the research
   * pipeline take the same exemption.
   */
  internalContinuation?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (input.internalContinuation) return false;
  if (!interactiveVisualizerAvailable(
    input.surface,
    input.authenticated,
    input.env,
  )) return false;
  // Pasted code, quotes and documents are material, not the request.
  const text = requestKeywords(currentQuestion(input.text)).trim();
  if (!text || text.startsWith("/")) return false;
  if (SOURCE_CODE_REQUEST.test(text) || BASIC_CALCULATION.test(text)) return false;
  if (STATIC_IMAGE_REQUEST.test(text) && !MANIPULATION.test(text)) return false;
  return hasVisualizationCreationIntent(text);
}

export function visualizerCommandText(input: {
  text: string;
  surface: HermesSurface;
  authenticated: boolean;
  priorMessages?: ReadonlyArray<{ role: string; content: string }>;
  internalContinuation?: boolean;
  env?: NodeJS.ProcessEnv;
}): { text: string; automatic: boolean } {
  const automatic =
    shouldAutoSelectInteractiveVisualizer(input) ||
    (
      !input.internalContinuation &&
      interactiveVisualizerAvailable(
        input.surface,
        input.authenticated,
        input.env,
      ) &&
      isVisualizerRetry(input)
    );
  return {
    text: automatic ? `/interactive-visualizer ${input.text}` : input.text,
    automatic,
  };
}
