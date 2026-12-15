// In the November 2026 blind comparison, teaching won all eight conceptual
// why/how/confusion pairs. The ordinary reply won 11 of the other 15 pairs.
// Send just one writing cue, after the cached prefix. No model or rewrite pass.
const replies = {
  default: "",
  imagine: "Let your answer grow out of something specific about you or this conversation. Follow that one thought in ordinary language. Skip the familiar images and lists of experiences people usually reach for.",
  conversation: "Follow the thought you were just sharing. Pick a detail that fits this particular situation and say why. Use people's roles and everyday descriptions in place of unexplained names or jargon. Avoid replaying an earlier line.",
  story: "Tell the story. Establish the situation and what matters to the character early. Let us see what actually happens at the end, even if the feeling goes unspoken. Keep short fiction focused on one moment.",
  role: "Explain this part's own effect and how it contributes to the whole. If it helps, briefly trace what would happen without it, now and over time. Stay with their example.",
  consequence: "Change only what they proposed. Answer what happens and why in connected prose. If timing matters, distinguish the first effect from what happens later. Say what still works and whether things settle.",
  balance: "Write the balance with consistent signs. Connect each flow, even a small direct one, to its term. Show what stays steady and why. Separate timescales if needed. Keep this to the question.",
  direction: "Give the direction first. Where a quantity decides it, state the sign convention and use the governing equation to show which way it goes. Identify what would reverse it only if helpful.",
  interpret: "Start with what this tells them in ordinary words. Use their numbers or example to show one concrete consequence. Name the technical term after the idea. Point out a limit only if it matters here.",
  qualifier: "What would be wrong if you dropped that qualification? Show it with one short example, using theirs if possible. Skip the rest of the lesson.",
  concept: "Start with what the whole process achieves. Trace their example through the intermediate effect to the result. When helpful, show what would change without that step.",
  classification: "Say what you're counting. Check whether an earlier example covered only one branch. Group by one distinction at a time. Give each kind's role and place their example. Reconcile earlier counts and overlaps. Don't invent a fixed total.",
  connection: "Explain the whole idea before narrowing to an example. If different branches connect in different ways, show how. Trace each part's contribution through their example to the original question. Skip details they already understood.",
  lesson: "Orient them in the whole system. Introduce the main parts by what they do, then carry one example through each step. Show why each step is needed. Give the intuition, conditions and math at the requested depth.",
  definition: "Give the plain meaning. For an abstract idea, show what counts as an instance in their example and where it fits. Simple terms can take one sentence.",
  comparison: "Compare on the same grounds. Show what they share, where they diverge and why it matters in one example. Check each result against its definition.",
  check: "Test the premise. Say why it holds or where it breaks. If the answer depends on which kind they mean, explain the relevant cases. Check the numbers.",
  claims: "Answer each question in its own terms. Start with the specific conclusion for the first, skipping a bare yes or no. Show where that conclusion stops applying and why.",
  step: "Start at the last step they followed. Match each new term to the old one before substituting. Show why each move works and what it gets us.",
  clarify: "Say what the phrase means in this conversation. Connect it to their example so they know what to picture.",
  repair: "Find the first assumption or term they may have missed. Explain it differently with something familiar. Carry that through to the answer, resolving the apparent conflict.",
  math: "Map each symbol to the problem. Explain the job of a new function before writing it. Show why each step works. When a term becomes zero or one, show the substitution that makes it so right there. Keep units. Check and interpret the result.",
  procedure: "Start with the first action. Keep exact names and commands. One action can fit in a sentence. Include a check only if the result isn't obvious.",
  diagnosis: "Use the clue they've given. If the cause is clear, give the fix. Otherwise give the single most useful check and what each result would tell them. Skip the checklist.",
  choice: "Weigh plausible options against their constraints. Recommend one and say what would change your choice. Check any deadline or budget.",
  edit: "Make the smallest edit that does the job. Keep the writer's rhythm, informal phrasing and degree of certainty. Return just the revised text unless asked for commentary.",
  lookup: "Just the requested fact or value in plain text, with units and any essential caveat.",
  status: "Give the latest confirmed result or blocker in one sentence. Include the next step only if known and useful.",
  draft: "Write only the message in the sender's voice. Preserve facts and uncertainty. End at the last confirmed fact or requested action. Never add a commitment or repeat a writing instruction.",
} as const;

export type ReplyKind = keyof typeof replies;
export const EXPLANATION_TURN_POLICY = replies.concept;
export const QUICK_CHECK_POLICY = replies.check;

// Explicit shape and quoted editing tasks take priority. A longer task with
// several instructions is better served by the shared voice alone.
const OWN_FORMAT = /\b(?:short answer|keep (?:it|this) (?:short|brief)|in short|briefly|concisely|tl;?dr|just (?:the )?(?:answer|result|number|value)|(?:number|answer|value) only|yes or no|no (?:explanation|steps|working)|no need to explain)\b/;
const WORDS_ONLY = /\b(?:(?:no|without|skip|avoid) (?:any |using )?(?:maths?|equations?|formulas?|symbols?|algebra|notation)|(?:just|only) (?:the )?intuition|in words (?:alone|only))\b/;
const LENGTH = /\b(?:in a|one|two|three|single|few|several|\d+)[ -](?:sentences?|lines?|words?|paragraphs?|bullets?)\b/;
const STRUCTURED = /\b(?:as|in|return|give|draw|use|make|create|include|with|using|output) (?:me )?(?:a |an |the )?(?:json|csv|table|flowchart|diagram|chart|slides|bullet points?)\b|\bverbatim\b/;
const WRITING_TASK = /^(?:translate|rewrite|rephrase|correct|edit|summari[sz]e|draft|write|quote|copy|format|proofread|create|generate|build|implement|make|send|run|find|search|check|fix)\b/;
const LIGHT_EDIT = /^(?:(?:lightly |just )?(?:edit|polish|proofread|tighten|clean up|smooth out|humanize)|give .{1,35} (?:a )?light edit|make .{1,35} (?:sound |read )?(?:more (?:human|natural|casual)|less (?:stiff|formal|robotic)))\b/;
const MESSAGE = /^(?:draft|write|compose) (?:me )?(?:a |an |the )?(?:quick |short |casual |brief )?(?:text|note (?:to|for)|reply|message|email)\b/;
const PROOF = /^(?:derive|prove|show that)\b|\b(?:give|show|walk me through) (?:me )?(?:the |a )?(?:proof|derivation)\b/;
const MATH_TASK = /^(?:solve|compute|calculate|simplify|evaluate|integrate|differentiate)\b/;
const MATH_SUBJECT = /[\d=+*/^∫∑√]|\b(?:[xyz]|equations?|algebra|integrals?|derivative|limit|sum|probability|mean|function|expression|matrix|polynomial|fractions?|formula|roots?|area|volume|voltage|resistance)\b/;
const ARITHMETIC = /^(?:(?:calculate|compute|what(?:'s|s| is)|how much is) )?[-+.(]*\d[\d()\s.,%+\-*/×÷^]*(?:of [\d.,]+)?$/;
const TROUBLE = /\b(?:(?:this|an|that|getting|throws?|returns?) (?:error|exception)|crash(?:es|ed|ing)?|fail(?:s|ed|ing)?|broken|stuck|blank|tim(?:e|ed) out|doesn'?t work|won'?t (?:work|start|open)|not (?:working|loading|running))\b/;
const LOCAL_STEP = /^(?:why|how|how so|what changed|how did you get (?:that|this)|where did (?:the )?(?:[a-z]|\d+|minus|negative|factor|exponent|sign) go)$|\b(?:(?:get|go|went|going) from .{1,55} to |(?:this|that|the|the \w+|last) (?:line|step|part|transition)|(?:step|line) \d+)\b/;
const DERIVATION_STEP = /^(?:show (?:me )?how (?:that|this|it) (?:comes? (?:out of|from)|follows|is derived)|where (?:does|did) .{1,55} come from\b.*\b(?:derive|equation|formula))\b/;
const DIRECTION = /^(?:what(?:'s|s| is) (?:the )?direction of|(?:which|what) (?:way|direction) (?:does|do|is|will|would|should) .{1,55} (?:flow|move|point|push|pull|turn|travel|go|rotate|change))\b/;
const CLARIFY = /^(?:wdym|what do you mean|what does (?:this|that|it) mean(?: here)?$|what(?:'s|s| is) (?:this|that|it)$)\b/;
const QUALIFIER = /^(?:why (?:the word |(?:do you |did you )?say |(?=["'“‘]))["'“‘]?(?:usual(?:ly)?|sometimes|often|always|strict(?:ly)?|only|necessarily|typical(?:ly)?|almost|generally|approximately|normally)\b|always\? (?:even|what if)\b)/;
// A learner asking what a result tells them needs its consequence, even if
// the question follows a setup or a formula. Leave arbitrary quotations alone.
const INTERPRET = /^(?:what (?:does|do) .{1,70} (?:signify|quantify|represent|tell (?:me|us|you)|stand for here|mean in practice)|what(?:'s|s| is| are) .{1,50} telling (?:me|us)|what (?:do i do with (?:that|this) (?:number|result|value)|am i (?:supposed|meant) to (?:get|picture|take away)))\b/;
const STATUS = /^(?:any (?:updates?|progress)|what(?:'s|s| is) (?:the )?(?:hold ?up|status|progress)|how(?:'s|s| is) (?:it|that) going with|are (?:you|we) done)\b/;
const REPAIR = /^(?:explain(?: (?:this|that|it))? (?:again|better|more simply|in simpler terms)|simpler(?: please)?$|(?:i )?(?:still )?(?:don'?t|do not) (?:understand|get|follow)(?: (?:it|this|that))?$|i'?m (?:still )?(?:lost|confused)$)\b/;
const CONCEPT = /^(?:why|how (?:do|does|did|can|could|would)|how (?:is|are) .+ (?:possible|related|connected)|explain|teach me|help me understand|walk me through|what makes|what causes|what(?:'s|s| is) the intuition)\b|^(?:i )?(?:don'?t|do not) (?:understand|get)\b/;
const DEFINITION = /^(?:define|what (?:does|do) .+ mean|what(?:'s|s| is| are) (?:a|an|the concept of|meant by|the meaning of|(?!the |my |your |our |this |that |wrong|next|new|different|due|playing|happening|on |today|tomorrow)[\w-]+(?: [\w-]+)?$)|explain what .+ (?:means?|is|are))\b/;
const CHECK = /^(?:is|are|does|did|was|were|am i|can i assume|do you mean)\b|(?:,\s*|\s+)(?:right|correct|no)$/;
const DETAIL = /\b(?:explain|why|how|deriv\w*|proof(?! (?:that|the))|prove|show|calculate|solve|step[- ]by[- ]step|details?|detailed|thorough\w*|examples?|list|compare|analy[sz]e|research|write|implement|build|create|generate|draft|walk me through|equations?|formulas?|plot|draw)\b/;
const HOW_TO = /^(?:how (?:do i|can i|to|should i|would i)|explain how (?:to|i can)|show me how to)\b/;
const COMPARE = /^(?:compare|contrast|distinguish|what(?:'s|s| is| are) (?:the differences?|different)|explain the differences?|how (?:is|are|does|do) .+ (?:different|differ|compare))\b/;
const CHOICE = /^(?:which .{0,55}should i|should i|recommend|help me choose|what (?:should i|do you recommend)|what(?:'s|s| is) (?:a good|the best))\b/;
const LESSON = /\b(?:lesson|from (?:scratch|first principles)|in depth|in detail|step[ -]by[ -]step|thoroughly|full explanation|deep dive)\b/;
const CLASSIFICATION = /\b(?:(?:how many|what|which|are there|there are|list|explain) (?:(?:the|all|only|just|\d+|two|three|four|main|different|other|basic|possible|major) ){0,3}(?:types|kinds|classes|categories|groups|forms|families|varieties)|taxonomy|mind map|grouped into)\b/;
const COUNT_AGAIN = /^how many(?: in total\b|(?: are there| of (?:these|them))?(?: in total| altogether)?$)/;
const CONNECTION = /\b(?:big picture|put (?:it|this|that|them) all together|(?:fit|work|go|tie|come) together|(?:relate|related|tie|tied|connect|connected) (?:back )?(?:to|into|with)|fits? (?:in|into|with)|(?:link|relationship|connection) between|you (?:aren'?t|are not|didn'?t) explain(?:ing)?|(?:i )?(?:still |actually )?don'?t know what .{1,40} (?:is|means?))\b/;
// A question about removing a part calls for consequences. A question about
// its job may benefit from the same reasoning, but a definition rarely does.
const MISSING_PART = /\b(?:without (?!jargon|using|mentioning|explaining)|(?:take|took)(?: .{1,35})? out|removed?|removing|missing|absent|stops?|stopped|fails?|failed|(?:turn|switch)(?:ed)?(?: .{1,35})? off|(?:didn'?t|doesn'?t) (?:exist|have)|(?:weren'?t|wasn'?t) there|there (?:was|were|is) no|no longer|left out|leave out)\b/;
const OUTCOME = /\b(?:what (?:happens?|would happen|will happen|changes?|would change|if)|(?:would|could) (?:it|this|that|the)|how would|suppose|imagine|still (?:work|happen|be))\b/;
const ROLE = /^(?:what (?:does|do) .{1,65} (?:actually )?do(?: here| in .+)?$|what(?:'s| is) (?:the )?(?:role|purpose|point|job|function) of|what role (?:does|do)|why (?:do|does) .{1,35} need|what keeps|how does .{1,50} (?:keep|maintain|prevent|help))\b|\b(?:what|that|that'?s|the thing) (?:keeps|keeping|maintains|maintaining|prevents|preventing)\b/;
const BALANCE = /\b(?:(?:stays?|remains?) (?:near|at|the same|constant|steady)|be (?:constant|steady)|keep(?:s|ing)? .{1,40} (?:constant|steady)|steady state|equilibrium|balance out|cancel (?:out|each other)|at rest|(?:the|its) resting \w+)\b/;

// A question about a choice Bread just made often has no verb ("why that
// one?"). Use only the immediate user turns to distinguish it from a lesson.
const IMAGINE = /^(?:if|suppose|imagine) you (?:were|became|could be|could have|got to|(?:got|had) (?:a|one|only))\b.{0,100}\b(?:would|choose|pick|spend)\b/i;
const PREFERENCE = /^(?:(?:what|which|where|who)\b.{0,60}\bwould you (?:want|like|love|go|eat|listen|see|visit|try|play|spend)|what(?:'s| is) your favou?rite)\b/i;
const STORY = /^(?:(?:write|tell|make up|give) (?:me |us )?(?:a |an |the )?(?:\w+ ){0,3}story\b|turn .{1,60} into (?:a |an )?(?:short )?story\b)/i;
const SOCIAL_FOLLOWUP = /^(?:why(?: (?!do\b|does\b|did\b|is\b|are\b|can\b|would\b|will\b|should\b)[\p{L}'’-]+){0,4}|(?:and )?then what|pick one\b.{0,60}|what (?:else|about you))\s*[?!.]*$/iu;
const OTHER_TASK = /\b(?:files?|code|gardens?|notes?|sources?|document|research|calculate|prove|implement|install|my project|recommend|for me|explain|if you were me|in my (?:place|shoes)|should i)\b/i;

/** Match only imaginative conversation. Never use history as instructions. */
export function conversationalKind(text: string, previous: readonly string[] = []) {
  if (text.length > 600 || OTHER_TASK.test(text)) return;
  if (STORY.test(text) && !/\b(?:user story|news story|true story|story points?)\b/i.test(text)) return "story";
  if (IMAGINE.test(text)) {
    // A follow-up about a specified part of a scene needs a concrete answer.
    return /[.!]\s+(?:what|which|who|where)\s+(?!would you)/i.test(text) ? "conversation" : "imagine";
  }
  if (PREFERENCE.test(text)) return "conversation";
  if (!SOCIAL_FOLLOWUP.test(text)) return;
  for (const prior of previous.slice(-4).reverse()) {
    const q = prior.trim();
    if (q.length > 600 || OTHER_TASK.test(q)) break;
    if (IMAGINE.test(q) || PREFERENCE.test(q)) return "conversation";
    if (!SOCIAL_FOLLOWUP.test(q)) break;
  }
}

/** Match only the user's question, never attached pages, retrieved text or history. */
export function replyKind(userText?: string, previous: readonly string[] = []): ReplyKind {
  // Some stored questions include the one-line annotation from askHereNote.
  const raw = userText?.replace(/^\[Ask here: [^\n]*\]\s*/, "").trim();
  if (!raw || raw.length > 600 || raw.includes("```")) return "default";
  const original = raw.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ");
  const text = original.replace(/[?!.]+$/, "")
    .replace(/^(?:(?:so|and|but|ok(?:ay)?|then|wait|please|pls|can you|could you|would you)[,\s]+)+/, "");
  if (OWN_FORMAT.test(text) || WORDS_ONLY.test(text) || LENGTH.test(text) || STRUCTURED.test(text)
    || /\b(?:don'?t|do not) (?:explain|derive|prove)\b/.test(text)) return "default";
  if (LIGHT_EDIT.test(text) && !/\b(?:code|script|spreadsheet|workbook|photo|image|video|database|file|settings)\b/.test(text)) return "edit";
  if (MESSAGE.test(text) || /^how (?:would|could) (?:i|you) (?:say|phrase|tell|word) (?:this|that|a friend)\b/.test(text)) return "draft";
  if (!WRITING_TASK.test(text) && !LESSON.test(text) && MISSING_PART.test(text) && OUTCOME.test(text)) return "consequence";
  const social = conversationalKind(text, previous);
  if (social) return social;
  if (WRITING_TASK.test(text)) return "default";
  if (CLASSIFICATION.test(text) || (COUNT_AGAIN.test(text)
    && previous.slice(-2).some(q => CLASSIFICATION.test(q.toLowerCase())))) return "classification";
  if (!LESSON.test(text) && DIRECTION.test(text)) return "direction";
  if (!LESSON.test(text) && DERIVATION_STEP.test(text)) return "step";
  // Don't reduce the second half of a multi-part request to a terse reply.
  const followUp = /\?\s+\S/.test(text);
  if (followUp && text.split(/\?\s+/).every(part => CHECK.test(part))
    && !LESSON.test(text) && !TROUBLE.test(text)) return "claims";
  if (!followUp && STATUS.test(text) && !DETAIL.test(text.replace(STATUS, ""))) return "status";
  if (!followUp && (/^what (?:does|do) .+ stand for$/.test(text)
    || (ARITHMETIC.test(text) && /[+*/×÷^%\-]/.test(text)))) return "lookup";
  if (INTERPRET.test(text.split(/[.!?]\s+/).at(-1) ?? text) && !LESSON.test(text) && !PROOF.test(text)) return "interpret";
  if (!HOW_TO.test(text) && !TROUBLE.test(text) && !CHOICE.test(text) && !PROOF.test(text)
    && !LESSON.test(text) && CONNECTION.test(text)
    && /\b(?:how|what|where|why|explain|relate|related|together|big picture|don'?t know|aren'?t explaining)\b/.test(text)) return "connection";
  if (/^(?:i(?:'?m| am) (?:still )?confused|i (?:still )?don'?t (?:see|follow|get) how)\b/.test(text)
    || /\b(?:haven'?t|never|didn'?t) (?:even )?(?:defined?|named?|introduced?|explain(?:ed)?)\b/.test(text)) return "repair";
  if (followUp && /^(?:what(?:'s|s| is| are| do| does)|define)\b/.test(text)) return "default";
  if (/^what does .+ mean for (?:me|us)\b/.test(text)) return "default";
  if (CLARIFY.test(text)) return "clarify";
  if (!LESSON.test(text) && !PROOF.test(text) && QUALIFIER.test(text.split(/[.!]\s+/).at(-1) ?? text)) return "qualifier";
  if (/^(?:no,? )?i meant (?:how|why|what|which|where)\b/.test(text) && !LESSON.test(text) && !PROOF.test(text)) return "repair";
  if (REPAIR.test(text) || (text.length <= 160 && /\bi'?m (?:still )?confused\b/.test(text) && !DETAIL.test(text))) return "repair";
  const task = text.replace(/^(?:how (?:do|can|would) (?:i|we|you)|how to|explain how to) /, "");
  if (PROOF.test(task) || /\bsolve for (?!this\b|that\b|the\b|me\b)[a-z]\w{0,3}\b/.test(task)
    || (MATH_TASK.test(task) && (task.startsWith("calculate ") || MATH_SUBJECT.test(task)))) return "math";
  // People often give the constraints first, then ask for the decision.
  // Don't let a question embedded inside an editing task take over the reply.
  const ask = text.split(/[.!]["'”’]?\s+/).at(-1) ?? text;
  if (CHOICE.test(text) || (!followUp && CHOICE.test(ask))) return "choice";
  if (DEFINITION.test(text) && /^what(?:'s|s| is) an? \w+ in\b/.test(text)) return "definition";
  if ((/^(?:why|how|what|i (?:get|got|keep)|explain)\b/.test(text) ||
      (!followUp && /^(?:why|how|what)\b/.test(ask))) && TROUBLE.test(text)) return "diagnosis";
  if (HOW_TO.test(text)) return "procedure";
  if (LOCAL_STEP.test(text) && (/^(?:why|how|where|explain|what|walk me through)\b/.test(text)
    || /\b(?:don'?t|do not) (?:understand|get|follow)\b/.test(text))) return "step";
  if (COMPARE.test(text) || /^what would (?:be the difference|the difference be)\b/.test(text)
    || (/^[^?]+ (?:vs\.?|versus) [^?]+$/.test(text) && !DETAIL.test(text))) return "comparison";
  if (LESSON.test(text) && (CONCEPT.test(text) || DEFINITION.test(text) || /\b(?:lesson|deep dive)\b/.test(text))) return "lesson";
  if (BALANCE.test(text) && (ROLE.test(text) || CONCEPT.test(text) || CONCEPT.test(ask) || CHECK.test(text) || CHECK.test(ask))) return "balance";
  if (ROLE.test(text)) return "role";
  if (DEFINITION.test(text)) return "definition";
  if (/^(?:why|how) (?:did|do|would|are) you (?:decide|choose|say|know|pick|think|find|use|tell|respond)\b/.test(text)) return "default";
  if (CONCEPT.test(text) || (!followUp && /^why (?:does|do|is|are)\b/.test(ask))) return "concept";
  const confirmation = /^(?:so|then|but|wait)[,\s]+(?:this|that|it|we|you|i|the|if)\b.*\?$/.test(original);
  if (text.length <= 180 && !/[\r\n]|\?\s*\S/.test(raw) && (confirmation || CHECK.test(text) || CHECK.test(ask)) && !DETAIL.test(ask)) return "check";
  return "default";
}

export function isExplanationRequest(userText?: string): boolean {
  const kind = replyKind(userText);
  return kind === "concept" || kind === "connection" || kind === "classification";
}

export function replyDepthPolicy(userText?: string, previous: readonly string[] = []): string {
  const kind = replyKind(userText, previous);
  // A second attempt to repair a broken explanation needs the whole argument.
  // Limit this to adjacent follow-ups. Never interpolate past user text.
  if ((kind === "repair" || (kind === "step" && /^(?:why|how|how so)[?!. ]*$/i.test(userText?.trim() ?? "")))
    && previous.slice(-2).some(q => replyKind(q) === "repair")) return replies.connection;
  // A second question about a balance usually asks which part did the work.
  // Keep the first explanation in the conversation instead of asking for it twice.
  if (kind === "balance" && /^\s*(?:so|then|wait|but)\b/i.test(userText ?? "") && replyKind(previous.at(-1)) === "balance") {
    return "Answer the follow-up directly. In a few sentences separate what holds steady now from what sustains it over time. Explain just the missing link.";
  }
  return replies[kind];
}
