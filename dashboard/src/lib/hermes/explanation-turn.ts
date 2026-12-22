import { companionExclusion, currentQuestion, visualDirections, requestedStudyTask, requestsWorkedProblem, wantsFunctionGraph } from "./answer-scope.ts";

// In the November 2026 blind comparison, teaching won all eight conceptual
// why/how/confusion pairs. The ordinary reply won 11 of the other 15 pairs.
// Send just one writing cue, after the cached prefix. No model or rewrite pass.
const focused = (cue: string) => `${cue} For one point use 3–5 sentences plus working. No recap.`;
const replies = {
  default: "",
  imagine: "Let your answer grow out of something specific about you or this conversation. Follow that one thought in ordinary language. Skip the familiar images and lists of experiences people usually reach for.",
  conversation: "Follow the thought you were just sharing. Pick a detail that fits this particular situation and say why. Use people's roles and everyday descriptions in place of unexplained names or jargon. Avoid replaying an earlier line.",
  story: "Tell the story. Establish the situation and what matters to the character early. Let us see what actually happens at the end, even if the feeling goes unspoken. Keep short fiction focused on one moment.",
  role: focused("Explain this part's own effect and how it contributes to the whole. Where helpful, show what would happen without it, now and over time."),
  consequence: focused("From the given starting point, change only what they propose. Trace what stops and what still works, now and later. Show how missing facts or different readings change the outcome."),
  balance: focused("Write the balance with consistent signs. Name each flow, even a small direct one, and connect it to its term. Show what stays steady and why. Separate timescales if needed."),
  direction: focused("Give the direction first. Trace the cause. When using an equation, give the sign convention and show how the sign determines the result."),
  interpret: focused("Start with what this tells them in ordinary words. Use their numbers or example to show a concrete consequence. Name the technical term after the idea."),
  qualifier: "What would be wrong if you dropped that qualification? Show it with one short example, using theirs if possible. Skip the rest of the lesson.",
  concept: focused("Start with what happens in their case. Show how the parts produce it, including the step that might seem obvious. Give a rule that predicts another case."),
  classification: "Say what each count measures. Group by one property at a time. Locate their example. If properties overlap, show which combinations occur and what rules any out. Show each grouping once. A simple case usually fits in 80 words.",
  connection: focused("Match the same quantity or role on both sides. Work one case in both descriptions, including their symbols and signs. Show where the match ends."),
  lesson: "Start from the problem they want to solve. Give the main parts and their roles, then work through one case in depth. Motivate each step with what the last one left open. Build up to the math and interpret it.",
  essay: "Write a standalone essay in connected prose. Start from the problem behind their questions. Carry one example or piece of evidence through the argument. Work through each relevant earlier difficulty with the actual names and values. Show how the general result follows and where it stops. Match the requested scope. A short new essay usually takes 200–400 words.",
  restructure: "Work from the complete text they mean. Unless asked to shorten it, keep the full substance, including examples, derivations, notation, figures and sources. Reorder the reasoning so each step answers a question raised by the last. Edit long works in passages and check for omissions.",
  revision: "Return the revised draft itself. Use the version they mean. Insert missing explanations or figures where needed, including units and what each result measures. Preserve unaffected wording, examples, notation and scope. Check every requested change.",
  transcript: "Preserve the speaker's words, order and voice. Change only what they requested. Return the text directly, without an editorial introduction.",
  definition: focused("Give the plain meaning. Place it in its wider category. Show why their example qualifies. If it names a rule, demonstrate what makes it work. A simple term can take one sentence."),
  comparison: focused("Compare on the same grounds. Show what they share, where they diverge and why it matters in one example. Check each result against its definition."),
  check: "State the exact conclusion in their terms. Test it against all given cases before agreeing. Show the deciding step. If another explanation fits, show how to distinguish them. Avoid a bare yes or no.",
  claims: "Answer each question in its own terms. Start with the specific conclusion for the first, skipping a bare yes or no. Show where that conclusion stops applying and why.",
  step: focused("Revisit the last step they followed. Show the missing move on their exact line, why it works and what it gives. Keep the same symbols."),
  clarify: focused("Explain the phrase in the situation where they heard it. Apply it to their example. Say exactly what follows for the decision or next step."),
  repair: focused("Find where the explanation stopped making sense. Return to the last clear step. Rebuild the link using their example, without guessing their reasoning."),
  revisit: focused("Briefly explain the rule again. Reuse the earlier example and labels. Show what changes in this case and why. If their attempt failed, demonstrate the fix."),
  practice: "One hint only. Use their example and symbols to point to the first move. If they ask to see that step, set it up. Leave the calculation and result to them.",
  notation: "Work their example in 2–4 connected sentences with one equation if useful. Pair each old symbol with its replacement. Show what sets each requested value and why the operation works. Include the calculation a reader might miss. Say what’s unknown. Skip lists and recaps.",
  follow: focused("Honor the current request. Resume at the last clear point. Use their terms and given quantities to show the deciding step and why it follows."),
  overview: "Lead with what the source establishes, as precisely as the evidence allows. Explain why it matters using one concrete detail and its page. Separate observed changes from their possible causes. A quick overview usually takes two short paragraphs. Skip recaps and assumptions about the reader.",
  evidence: "Check the relevant passage and who said it. Give only what it establishes. If something is missing, name the gap and stop short of guessing. Own any invented example, correct missed conditions and work as far as the givens allow.",
  inventory: "Check coverage of the requested materials. Keep their grouping, order and identifiers. Give each item's role and exact location where available. Distinguish repeated appearances from distinct kinds. State any gaps before claiming completeness.",
  prerequisites: "Start where their knowledge stops. Use one worked line from this material to show exactly which ideas they need and what each does. Aim for 100 words on a short passage.",
  conclusion: "Write the closing passage itself in the report's voice. Answer its original question by weighing all requested results against the stated criteria. Keep decisive values and limitations. Add no new claims or editorial advice.",
  math: "Check the claim first. Explain each new symbol's job. Show why each operation works, including the substitution if a term vanishes. Keep units. Give exactly what follows and what else is needed. A single counterexample can settle a false claim. Stop once shown.",
  procedure: "Start with the first action. Keep exact names and commands. One action can fit in a sentence. Include a check only if the result isn't obvious.",
  diagnosis: "Use their clue. Suggest one change or check, why it works and what to look for. Explain what it can still fix and what's already happened. Leave working parts alone.",
  choice: "Compare options on the same basis. Check deadlines and costs. Recommend one if their goal settles it. Otherwise show which priority or threshold changes the choice.",
  feasibility: focused("Test feasibility against the exact constraint. Give the simplest working case and the concrete condition that breaks it. Name who must provide or pay for what. Verify current limits before promising anything."),
  edit: "Make the smallest edit that does the job. Keep the writer's rhythm, informal phrasing and degree of certainty. Return just the revised text unless asked for commentary.",
  lookup: "Just the requested fact or value in plain text, with units and any essential caveat.",
  status: "Give the latest confirmed result or blocker in one sentence. Include the next step only if known and useful.",
  draft: "Return just the message they could send. Write as the sender speaking to the right recipient. Keep their facts, tone and uncertainty. Leave out extra plans, commitments and commentary.",
} as const;

export type ReplyKind = keyof typeof replies;
export const EXPLANATION_TURN_POLICY = replies.concept;
export const QUICK_CHECK_POLICY = replies.check;

// Explicit shape and quoted editing tasks take priority. A longer task with
// several instructions is better served by the shared voice alone.
const OWN_FORMAT = /\b(?:short answer|keep (?:it|this) (?:short|brief)|in short|briefly|concisely|tl;?dr|just (?:the )?(?:answer|result|number|value)|(?:number|answer|value) only|yes or no|no (?:explanation|steps|working)|no need to explain)\b/;
const WORDS_ONLY = /\b(?:(?:no|without|skip|avoid) (?:any |using )?(?:maths?|equations?|formulas?|symbols?|algebra|notation)|(?:just|only) (?:the )?intuition|in words (?:alone|only))\b/;
const LENGTH = /\b(?:in a|one|two|three|single|few|several|\d+)[ -](?:sentences?|lines?|words?|paragraphs?|bullets?)\b/;
// Correct common typing slips only in the local intent check. Never edit
// a user's words, symbols, quoted material or search query. Substituting
// arbitrary letters would confuse words such as “assay” and “essay”.
const instructions = new Set((
  "what which where explain compare classify define describe calculate solve " +
  "write rewrite revise rephrase essay textbook summarize translate practice"
).split(" "));
const slips = new Map<string,string>();
for (const word of instructions) {
  for (let i=0; i<word.length; i++) {
    const left=word.slice(0,i), right=word.slice(i+1);
    if (right) slips.set(left + right[0] + word[i] + right.slice(1), word);
    slips.set(left + word[i] + word[i] + right, word);
    if (i && right && "aeiou".includes(word[i])) slips.set(left + right, word);
  }
}
function withoutExtraKey(word: string, vocabulary: ReadonlySet<string>) {
  for (let i=1; i+1<word.length; i++) {
    const shorter = word.slice(0,i) + word.slice(i+1);
    if (vocabulary.has(shorter)) return shorter;
  }
  return word;
}

function instructionWord(word: string) {
  if (instructions.has(word)) return word;
  const known = slips.get(word);
  if (known) return known;
  // A stray key inside a longer command. Keep prefixes, suffixes and
  // short terms intact, e.g. “writer” and “writhe”.
  return word.length >= 8 ? withoutExtraKey(word, instructions) : word;
}

// Allow shorter corrections only before a question's auxiliary verb.
const questionWords = new Set(["how","what","why","when","where","which"]);
function questionHead(text: string) {
  return text.replace(/^[a-z]{3,12}\b/, instructionWord)
    .replace(/^[a-z]{4,6}(?= (?:is|are|does|do|can|did|would|was|were) )/,
      word => withoutExtraKey(word, questionWords));
}

// Route by the requested output. In “give me a formula from the textbook”
// the textbook is evidence. In “make this read like a textbook” it is style.
// Require a writing verb with its object or an explicit requested form.
const DRAFT_FORM = String.raw`(?:essays?|textbook(?:[ -]style)?|continuous prose|(?:linear|standalone|continuous) (?:piece|chapter|text|section|paragraph|explanation|story))`;
// Allow adjectives in the requested noun phrase, but stop at a preposition
// (“a plan FOR an essay”) or a second verb (“help me READ my essay”).
const PRODUCER = String.raw`(?:write|compose|prepare|draft|form|give|rewrite|revise|rework|make|return|want|need|would like|i'd like|into|as|in one|in a single|(?:make|write) (?:it|this|that))`;
const DESCRIBE = String.raw`(?:(?:me|us) )?(?:(?:one|an?|the|my|this|that|your|its own) )?(?:(?!on |of |as |at |to |with |in |for |from |using |about |or |and |by |against |read |check |see |an? |the |this |my |that )[\w,-]+ ){0,4}`;
const OUTPUT = new RegExp(String.raw`(?:^(?=(?:essays?|one|an?)\b)|\b${PRODUCER} )${DESCRIBE}${DRAFT_FORM}\b(?! (?:outline|title|prompt|plan|feedback|thesis|assignment|question)\b)`);
const STYLE = /\b(?:textbook[ -]style|(?:like|as) (?:in )?a textbook|(?:writing|write|forming|form|creating|create) (?:a |an? \w+ )?textbook|(?:continuous|linear|standalone) (?:prose|section|explanation|chapter|paragraph)|write (?:me )?(?:a |this |the next )?section (?:on|about|explaining))\b/;
const CHANGE = /\b(?:rewrite|revise|rework|rephrase|phrase|incorporate|add|include|insert|remove|restore|return|weave|fold|put back|put .{1,40} back)\b/;
const DRAFT_EDIT = /\b(?:changes?|missing (?:details?|steps?|examples?)|pictures?|images?|figures?|opening|intro|starting text|first paragraph|conclusion|version|draft|from the beginn?ing|introduction)\b/;

function writingHead(raw: string) {
  return raw.slice(0, 500).split(/\n\s*\n|```/, 1)[0].toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ")
    .replace(/"[^"]*"|“[^”]*”|(?:^|\s)'[^']+'(?=\W|$)/g, " ")
    .replace(/\b[a-z]{3,12}\b/g, instructionWord)
    .replace(/^(?:(?:ok(?:ay)?|so|actually|now|please|can you|could you|would you)[,\s]+)+/, "")
    .replace(/^what i (?:want|need)(?: you to do)? is (?:for you to )?/, "");
}

function mayEdit(head: string) {
  return CHANGE.test(head) || /\b(?:again|instead|(?:don'?t|do not) write (?:it )?as if)\b/.test(head);
}

// Changing how an existing text reads is a different task from writing a
// fresh piece on the same topic. A page may be the target or just a source.
function restructuresText(head: string) {
  if (/^(?:how|why|what|where|when|who|which|does|did|is|should|if|suppose|imagine|translate|summari[sz]e|review|grade|check)\b/.test(head)
      || /\b(?:don'?t|do not|never|how to|plan to|asked me to|need to|have to) (?:rewrite|rework|restructure|reorgani[sz]e|turn|convert)\b/.test(head)) return false;
  const action = /\b(?:rewrite|restructure|reorgani[sz]e|reorder|rework|turn|convert|make)\b/.exec(head);
  if (!action) return false;
  const target = head.slice(action.index + action[0].length).trimStart();
  // References to a draft or essay in the conversation use the existing
  // revision route so “rewrite the essay” keeps the correct version.
  if (!/^(?:(?:my|our|your|the|that|this|these|those|existing|current|entire|full|whole|original|selected|attached|following|open|long|course|lecture|class|rough) ){1,5}(?:notes?|document|markdown|page|chapter|explanation|article|report|write[- ]?up|text)\b/.test(target)) return false;
  if (/^(?:turn|convert|make)$/.test(action[0])) {
    return /\b(?:into|read|flow|as|sound)\b/.test(target) && /\b(?:essay|standalone|textbook|linear|prose|chapter|narrative|article|coherent|connected|flow|smoothly)\b/.test(target);
  }
  return true;
}

/** Only an edit request needs the earlier questions to identify its draft. */
export function mayEditDraft(raw: string) {
  return mayEdit(writingHead(raw));
}

function followsDraft(head: string, previous: readonly string[]) {
  const named = /\b(?:essay|draft|version)\b/.test(head);
  for (const q of previous.slice(-5).reverse()) {
    if (proseTask(q.trim())) return true;
    // “Rewrite it” follows the new email or program. A request to return
    // to the essay can reach past that task and any intervening feedback.
    if (!named && WRITING_TASK.test(writingHead(q))) return false;
  }
  return false;
}

function proseTask(raw: string, previous: readonly string[] = []): ReplyKind | undefined {
  const head = writingHead(raw);
  if (!head.startsWith("/") && !MESSAGE.test(head) && restructuresText(head)
      && !/\b(?:verbatim|same words?|speaker's words?|minimal changes?|as json|return json)\b/.test(head)) return "restructure";
  if (!/\b(?:essays?|textbook|continuous|standalone|linear|section)\b/.test(head) && !CHANGE.test(head)) return;
  if (head.startsWith("/") || MESSAGE.test(head) || /^(?:if |suppose |imagine )you\b/.test(head)
    || /\b(?:essay outline|outline (?:for|of)|essay title|essay prompt|as json|return json|(?:college|collage|admissions?|personal|reflective|application) essay)\b/.test(head)
    || /\b(?:never ?mind|forget|skip|cancel|drop|ignore|instead of|rather than) (?:about |writing )?(?:the |that |my |an? )?(?:\w+ ){0,2}(?:essay|rewrite|chapter|draft)\b/.test(head)
    || /\b(?:propose|replace|edit|revise|update|change|save|publish|export|upload)\b.{0,90}\b(?:garden|file|page|note|\.md|pdf)\b/.test(head)) return;

  // A missing requested draft needs the text. A question checking a claim
  // in the draft, a plan for writing one or a file location does not.
  if (/^where(?:'s| is) (?:my|the) (?:revised|rewritten|updated) (?:essay|draft|text)\b.*\b(?:only see|didn'?t|instead|missing)\b/.test(head)) return "revision";
  if (/^(?:translate|summari[sz]e|review|grade|score|quote|check|evaluate|critique|extract|outline|is|does|did|has|why|what|which|where|when|how)\b/.test(head)
    || /^(?:give|provide) (?:me )?(?:some )?feedback\b/.test(head)
    || /\b(?:how (?:to|(?:do|should|can|would) i)|i (?:want|need|have) to|(?:asked|told) (?:me|us) to|(?:you (?:would|could|should)|i (?:would|could))|in order to|(?:do not|don'?t|never|avoid|no need to)(?! write (?:it )?as if)) (?:re)?write\b/.test(head)) return;

  const output = OUTPUT.test(head) || (STYLE.test(head) &&
    /\b(?:write|turn|convert|make|form|give|explain|teach|rewrite|rephrase|combine|merge|recap)\b/.test(head));
  if (output && /\b(?:keep|preserve|retain|don'?t change|do not change|without changing|only fix|just organi[sz]e)\b.{0,60}\b(?:wording|(?:their|my|the|speaker's|original|same) (?:words?|sentences?)|punctuation|verbatim|words? (?:the )?same)\b/.test(head)) return "transcript";
  const revise = /\b(?:rewrite|revise|rework|incorporate|minimal changes?)\b/.test(head);
  if (mayEdit(head) && !/\b(?:save|file|upload|publish|slide deck|(?:to|in|into|remove .{1,60} from) (?:my|the) (?:pdf|slides?|garden|page|note))\b/.test(head)
      && (DRAFT_EDIT.test(head) || /\b(?:rewrite|revise|rework|rephrase) (?:it|that|this|what you wrote)(?=[?.,!]|$| (?:with|using|keeping|so|and|to)\b)/.test(head)
        || /\b(?:blog post|textbook|continuous prose|standalone)\b/.test(head) || (/\bwrite\b.*\bessay\b/.test(head) && /\bas if\b/.test(head)))
      && (/\b(?:the|this|my|standalone|initial|original|first) essay\b/.test(head)
        || followsDraft(head,previous))) return "revision";

  if (!output) return;
  if (revise && /\b(?:original|initial|first|earlier|previous|last|existing|the essay|this essay|the section|this section|minimal changes?)\b/.test(head)) return "revision";
  return "essay";
}
// "In the slides" and "using the table" usually name the evidence. A
// requested output such as "in a table" still takes priority over a cue.
const STRUCTURED = /\b(?:(?:in|with|using|use) (?!the (?:table|diagram|chart|flowchart|slides)\b)|(?:as|return|give|draw|make|create|include|output) )(?:me )?(?:a |an |the )?(?:json|csv|table|flowchart|diagram|chart|slides|bullet points?)\b|\bverbatim\b/;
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
const CLARIFY = /^(?:wdym|what do you mean|what does (?:this|that|it) mean(?: here)?$|what(?:'s|s| is) (?:this|that|it)(?: then| here)?$)\b/;
const QUALIFIER = /^(?:why (?:the word |(?:do you |did you )?say |(?=["'“‘]))["'“‘]?(?:usual(?:ly)?|sometimes|often|always|strict(?:ly)?|only|necessarily|typical(?:ly)?|almost|generally|approximately|normally)\b|always\? (?:even|what if)\b)/;
// A learner asking what a result tells them needs its consequence, even if
// the question follows a setup or a formula. Leave arbitrary quotations alone.
const INTERPRET = /^(?:what (?:does|do) .{1,70} (?:signify|quantify|represent|tell (?:me|us|you)|stand for here|mean in practice)|what(?:'s|s| is| are) .{1,50} telling (?:me|us)|what (?:do i do with (?:that|this) (?:number|result|value)|am i (?:supposed|meant) to (?:get|picture|take away)))\b/;
const STATUS = /^(?:any (?:updates?|progress)|what(?:'s|s| is) (?:the )?(?:hold ?up|status|progress)|how(?:'s|s| is) (?:it|that) going with|are (?:you|we) done)\b/;
const REPAIR = /^(?:explain(?: (?:this|that|it))? (?:again|better|more simply|in simpler terms)|simpler(?: please)?$|(?:i )?(?:still )?(?:don'?t|do not) (?:understand|get|follow)(?: (?:it|this|that))?$|i'?m (?:still )?(?:lost|confused)$)\b/;
const CONCEPT = /^(?:why|how (?:do|does|did|can|could|would)|how (?:is|are) .+ (?:possible|related|connected)|explain|teach me|help me understand|walk me through|what (?:makes|causes|determines|mechanism|happens? when)|what(?:'s|s| is) the intuition)\b|^(?:i )?(?:don'?t|do not) (?:understand|get)\b/;
const DEFINITION = /^(?:define|what (?:does|do) .+ mean|what(?:'s|s| is| are) (?:a|an|the concept of|meant by|the meaning of|(?!the |my |your |our |this |that |wrong|next|new|different|due|playing|happening|on |today|tomorrow)[\w-]+(?: [\w-]+)?$)|explain what .+ (?:means?|is|are))\b/;
const CHECK = /^(?:is|are|does|did|was|were|am i|can i assume|do you mean)\b|(?:,\s*|\s+)(?:right|correct|no)$/;

function implicitCheck(original: string, text: string) {
  if (/[,:;.!] (?:please |then )?(?:add|change|edit|fix|make|open|send|write)\b/.test(text)) return false;
  if (/^(?:is|are|do|does|did|was|were|would|could|should)n'?t\b/.test(text)) return true;
  // Readers often test a conclusion without a question mark.
  return /^(?:so|then|wait|but)[,\s]+/.test(original) && !WRITING_TASK.test(text)
    && /^[\wα-ω]+(?: [\wα-ω-]+){0,6} (?:means|implies|can|can'?t|(?:is|are|was|were|do|does|did|would|should)(?:n'?t)?)\b/.test(text);
}

function asksForGrouping(text: string) {
  return CLASSIFICATION.test(text) || /\b(?:kind|type|category|class) of [^?!.]{1,60} or (?:an? )?(?:kind|type|category|class) of\b/.test(text)
    || /\b(?:ways? (?:of |to |(?:i|we|you) can )(?:sort|group|classify|categorize)|(?:be|are|is) (?:classified|grouped|categorized)|ways? of grouping)\b/.test(text);
}
const DETAIL = /\b(?:explain|why|how|deriv\w*|proof(?! (?:that|the))|prove|show|calculate|solve|step[- ]by[- ]step|details?|detailed|thorough\w*|examples?|list|compare|analy[sz]e|research|write|implement|build|create|generate|draft|walk me through|equations?|formulas?|plot|draw)\b/;
const HOW_TO = /^(?:how (?:do i|can i|to|should i|would i)|explain how (?:to|i can)|show me how to)\b/;
const COMPARE = /^(?:compare|contrast|distinguish|what(?:'s|s| is| are) (?:the differences?|different)|explain the differences?|how (?:is|are|does|do) .+ (?:different|differ|compare))\b/;
const CHOICE = /^(?:which .{0,55}should i|should i|recommend|help me choose|what (?:should i|do you recommend)|what(?:'s|s| is) (?:a good|the best))\b/;
const LESSON = /\b(?:lesson|from (?:scratch|first principles|the ground up)|in depth|in detail|step[ -]by[ -]step|thoroughly|full explanation|deep dive)\b/;
const CLASSIFICATION = /\b(?:(?:how many|what|which|(?:are|were) there|there (?:are|were)|list|explain) (?:(?:the|all|only|just|\d+|two|three|four|five|six|or|main|different|other|basic|possible|major) ){0,4}(?:types|kinds|classes|categories|groups|forms|families|varieties)|(?:list|describe|explain) (?:each|every) (?:type|kind|class|category|group|form|family|variety)|taxonomy|mind map|grouped into)\b/;
const COUNT_AGAIN = /^how many(?: in total\b|(?: are there| of (?:these|them))?(?: in total| altogether)?$)/;
const CONNECTION = /\b(?:big picture|put (?:it|this|that|them) all together|(?:fit|work|go|tie|come) together|(?:relate|related|tie|tied|connect|connected) (?:back )?(?:to|into|with)|fits? (?:in|into|with)|(?:link|relationship|connection) between|you (?:aren'?t|are not|didn'?t) explain(?:ing)?|(?:i )?(?:still |actually )?don'?t know what .{1,40} (?:is|means?))\b/;
// A question about removing a part calls for consequences. A question about
// its job may benefit from the same reasoning, but a definition rarely does.
const MISSING_PART = /\b(?:without (?!jargon|using|mentioning|explaining)|(?:take|took)(?: .{1,35})? out|drop(?:ped)? (?:.{1,36} from\b|(?:the |this |that )?(?:term|condition|assumption|requirement|rule|constraint|step)\b)|removed?|removing|missing|absent|stops?|stopped|fails?|failed|(?:turn|switch)(?:ed)?(?: .{1,35})? off|(?:didn'?t|doesn'?t) (?:exist|have)|(?:weren'?t|wasn'?t) there|there (?:was|were|is) no|no longer|left out|leave out)\b/;
const OUTCOME = /\b(?:what (?:happens?|would happen|will happen|changes?|would change|if)|(?:would|could) (?:it|this|that|the)|^if .{1,100}\b(?:will|would|can|how (?:many|long|much))|how would|suppose|imagine|still (?:work|happen|be))\b/;
const ROLE = /^(?:what (?:does|do) .{1,65} (?:actually )?do(?: here| in .+)?$|what(?:'s| is) (?:the )?(?:role|purpose|point|job|function) of|what role (?:does|do)|why (?:do|does) .{1,35} need|what keeps|how does .{1,50} (?:keep|maintain|prevent|help))\b|\b(?:what|that|that'?s|the thing) (?:keeps|keeping|maintains|maintaining|prevents|preventing)\b/;
const BALANCE = /\b(?:(?:stays?|remains?) (?:near|at|the same|constant|steady)|be (?:constant|steady)|keep(?:s|ing)? .{1,40} (?:constant|steady)|steady state|equilibrium|balance out|cancel (?:out|each other)|at rest|(?:the|its) resting \w+)\b/;

// A question about a choice Bread just made often has no verb ("why that
// one?"). Use only the immediate user turns to distinguish it from a lesson.
const IMAGINE = /^(?:if|suppose|imagine) you (?:were|became|could (?:be|have|[a-z]+ any(?:where|one|thing|time))|got to|(?:got|had) (?:a|one|only))\b.{0,100}\b(?:would|choose|pick|spend)\b/i;
const PREFERENCE = /^(?:(?:what|which|where|who)\b.{0,60}\bwould you (?:want|like|love|go|eat|listen|see|visit|try|play|spend|bring|take (?:along|to|with you|on a trip))|what(?:'s| is) your favou?rite)\b/i;
const STORY = /^(?:(?:write|tell|make up|give) (?:me |us )?(?:a |an |the )?(?:\w+ ){0,3}story\b|turn .{1,60} into (?:a |an )?(?:short )?story\b)/i;
const SOCIAL_FOLLOWUP = /^(?:why(?: (?!do\b|does\b|did\b|is\b|are\b|can\b|would\b|will\b|should\b)[\p{L}'’-]+){0,4}|(?:and )?then what|pick one\b.{0,60}|what (?:else|about you))\s*[?!.]*$/iu;
const OTHER_TASK = /\b(?:files?|code|gardens?|notes?|sources?|document|research|calculate|prove|implement|install|my project|recommend|for me|explain|if you were me|in my (?:place|shoes)|should i)\b/i;

// These terse requests are common after a document or an inline explanation.
// A source inventory needs locations. A conceptual list needs distinctions.
const STUDY_SOURCE = /\b(?:slides?|lectures?|recordings?|transcri\w*ts?|handouts?|books?|pages?|notes?|pdfs?|garden|course|chapters?)\b/;
const FORMULA_TERMS = /\b(?:formula|equation|expression)s?\b.{0,110}\b(?:variables?|symbols?|terms?) (?:defined|explained)\b/i;
const IMPLICIT_SYMBOL = /\b(?:[a-zα-ω](?:_\w{1,5})?|variable|input|parameter|symbol)\b.{0,108}\b(?:doesn['’]?t (?:appear|show up)|(?:isn['’]?t|not|never) (?:even )?(?:used|shown|written|in|inside|there))\b/i;
const NO_INTERVENTION = /\b(?:(?:nobody|no one) (?:touch\w*|interven\w*|press\w*|does anything|is doing anything)|(?:we|i|you) (?:do nothing|(?:are not|am not|aren['’]?t|don['’]?t) (?:manually|touch|intervene|do anything))|without (?:any )?(?:human|manual|external) (?:input|intervention|action))\b/i;
// A request for the point of a reading can refer to a book, a single
// paragraph, or the document already open. Keep explicit scope and format.
function readingOverview(text: string) {
  if (/\b(?:every|each|separately|step by step|in detail|detailed|summary statistics)\b/.test(text)) return false;
  if (!STUDY_SOURCE.test(text) && !/\b(?:papers?|documents?|readings?|reports?|articles?|texts?|passages?)\b/.test(text)
    && !/\b(?:this|that|these|it)(?: (?:for me|please|again))?$/.test(text)) return false;
  if (/^(?:summari[sz]e|sum up|recap)\b/.test(text)) return true;
  return /^(?:(?:what(?:'?s| is| are)|give me|tell me|explain|show me|i want|i need) )?(?:(?:a|an|the|its) )?(?:[gj]ist|main (?:point|idea|argument|message|takeaway)s?|key takeaways?|overview|summary|big picture) (?:of|from|in|behind|for|on)\b/.test(text);
}

// A single letter, index or function followed by a question about its
// meaning is much stronger evidence than the length of an unfamiliar word.
// For groups require a symbolic first item even in a study conversation.
function asksForNotation(text: string, studying: boolean) {
  const phrase = /^(?:what(?:'s|s| is| are| does| do)|why (?:use|write)|where did) (?:the |that )?(.+)$/.exec(text)?.[1];
  if (phrase) {
    const mark = /^\$?[a-zα-ω](?:_?\d+|_[a-zα-ω]\w{0,8}|[₀-₉′'̄]+|\[[^\]]{1,9}\]|\([^) ]{1,10}\)|_?\{[^}]{1,14}\})?\$?/.exec(phrase)?.[0];
    if (mark) {
      const rest = phrase.slice(mark.length);
      if (!rest || /^ (?:here|in (?:this|that|the) (?:equation|formula|line)|come from)\b/.test(rest)) return true;
      // "a mean" can itself be the noun being defined.
      const article = mark === "a" && /^what(?:'s|s| is) a /.test(text);
      if (!article && /^ (?:mean|stand for|represent|signify)\b/.test(rest)) return true;
      // Keep a second, substantive question on the multi-part path.
      if (studying && /^\s*\? *\w{1,6}\s*[\/^=_(\[]/.test(rest)) return true;
      if (studying && /^(?:, ?| (?:and|&) )(?:what(?:'s|s| is| are) )?[a-zα-ω]\w{0,8}(?:$|[₀-₉′'[(,?]| (?:and|now|here|mean|in|stand for|represent)\b)/.test(rest)) return true;
    }
  }
  if (!studying || !/^(?:what|whats|why|explain|define)\b/.test(text)) return false;
  if (/\b(?:subscripts?|superscripts?|each (?:of (?:the|these) )?(?:symbols?|variables?)|every (?:symbol|variable))\b/.test(text)) return true;
  return /\b(?:symbols?|prime(?=$| (?:mean|symbol|stand for|represent|over|above|here)\b))\b/.test(text)
    && /(?:\b(?:here|over|above|below|equation|expression|notation|formula|variable)\b|\b(?:symbols?|prime) (?:mean|represent|stand for)$|\bsymbols?$)/.test(text);
}

// A set of items stays the same when the reader asks to regroup them.
// Share the scope decision with retrieval even for user-defined formats.
export function collectionRequest(request: string, previous: readonly string[] = []): "map" | "filter" | undefined {
  if (request.length > 600 || request.includes("```")) return;
  const text = request.trim().toLowerCase().replace(/\s+/g, " ")
    .replace(/^(?:(?:now|also|next|and|so|ok(?:ay)?|please|can you|could you|would you)[,\s]+)+/, "");
  if (/^(?:map|match|link|pair|assign|group|sort|align|organize|organise) (?:each|every|all|these|those|them|the|our|my) .{0,95}\b(?:by|to|with|into|onto|against|under)\b/.test(text)) return "map";
  if (/^(?:which|what) (?:(?:of )?(?:my|our|the|these|those) )?(?:lectures|recordings|chapters|slides|reports|handouts|pages|files|pdfs|documents|sessions|items|sections|lessons|articles|modules|proposals|tasks|exercises)\b/.test(text)) return "filter";
  // Follow the set even if its members have unfamiliar labels. Require a
  // subset question and an adjacent collection, not a general "which".
  if (previous.length && !/\b(?:should|would|could|best|better|recommend|prefer|choose)\b/.test(text)
    && /^which (?:of (?:these|those|them)\b|ones\b|(?:[\p{L}-]+ ){1,3}(?:are|have|contain|cover|include|use)\b[^?.]{0,60}\b(?:only|solely|mostly|strictly|also|both|just|purely|exclusively)\b)/u.test(text)
    && previous.slice(-2).some(q => collectionRequest(q))) return "filter";
}

function materialTask(text: string, previous: readonly string[]): ReplyKind | undefined {
  if (/^(?:no,? )?(?:write|draft|compose|rewrite|revise|give me)\b/.test(text)
      && /\b(?:an? (?:actual |new )?|the )conclusion\b/.test(text)
      && !/\b(?:outline|plan|tips?|critique|how to)\b/.test(text)) return "conclusion";
  if (readingOverview(text)) return "overview";
  if (/^recap\b/.test(text)) return "revisit";
  if (WRITING_TASK.test(text)) return;
  if (collectionRequest(text, previous)) return "inventory";
  if (IMPLICIT_SYMBOL.test(text) && /\b(?:equations?|formulas?|terms?|variables?|expressions?|function|inputs?)\b/.test(text)) return "notation";
  if (/^where did .{1,52} come from\b/.test(text)
    && /\b(?:number|value|figure|example|assumption|constant|use (?:it|that))\b|\d/.test(text)
    && !/\b(?:derive|derivation|formula|equation|step)\b/.test(text)) return "evidence";
  if (FORMULA_TERMS.test(text) && /^(?:what|give|show|derive|explain)\b/.test(text)) return "math";
  if (asksForNotation(text,true)) return "notation";
  if (/\b(?:equation|formula|expression|version|rule)\b.{0,42}\b(?:becomes?|turns? into|reduces? to)\b/.test(text)
    && /\b(?:how|explain|show)\b/.test(text) && !PROOF.test(text)) return "connection";
  if (!MISSING_PART.test(text) && /^what (?:actually )?happens\b.{0,85}\b(?:if|to (?:cause|produce)|results? in)\b/.test(text)) return "concept";
  if (/^(?:what (?:.{1,36} )?(?:do i |should i |must i )?(?:need to (?:know|understand|learn|follow|read|study)|know (?:before|to))|(?:what|which) prerequisites?)\b/.test(text)
      && (STUDY_SOURCE.test(text) || /\b(?:prerequisites?|to follow|to understand)\b/.test(text))) return "prerequisites";
  if (/^(?:(?:cleanly |clearly )?(?:list|describe|identify|locate)|give me (?:a |the )?list|keep|include)\b/.test(text)
      && STUDY_SOURCE.test(text) && /\b(?:all|each|every|by|order|numbers?|locations?)\b/.test(text)) return "inventory";
  if (STUDY_SOURCE.test(text) && /^(?:what about (?:in|on)|(?:does|do|is|are) (?:any|there|this|the) .{0,85}(?:explain|mention|say|discuss|contain|cover|show))\b/.test(text)) return "evidence";
  if (/^(?:list|describe|explain) (?:me )?(?:each|every)\b/.test(text)) return "classification";
  if (/\b(?:connected explanation|what ties .{1,40} together|open it up (?:even )?more)\b/.test(text)) return "lesson";
  if (/^(?:i (?:still )?don'?t remember (?:it|that|this)|i forgot (?:it|that|this))\b/.test(text)) return "revisit";
  if (/^(?:you(?:'re| are) (?:just |still )?confusing me|that (?:doesn'?t|didn'?t) answer)\b/.test(text)) return "repair";
  if (/^i(?: saw| learned| learnt| encountered|(?: have|'ve) seen) (?:this|that|it) (?:in|as|with)\b/.test(text)) {
    if (/\b(?:what makes|does that make|just because|enough to)\b/.test(text)) return "check";
    return MATH_SUBJECT.test(text) || /[→↦[\]]/.test(text) ? "notation" : "connection";
  }
  if (/^show (?:me )?(?:the )?(?:equations?|formulas?|terms?|expressions?) (?:for|inside|in)\b/.test(text)) return "math";
}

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

function constrainedAnswer(text: string) {
  if (/\b(?:json|csv|sql|code|diff|patch) only\b/.test(text)) return true;
  return OWN_FORMAT.test(text) || WORDS_ONLY.test(text) || LENGTH.test(text) || STRUCTURED.test(text)
    || /\b(?:don'?t|do not) (?:explain|derive|prove)\b/.test(text);
}

/** Match only the user's question, never attached pages, retrieved text or history. */
export function replyKind(userText?: string, previous: readonly string[] = [], studying = false): ReplyKind {
  // Some stored questions include the one-line annotation from askHereNote.
  const raw = userText?.replace(/^\[Ask here: [^\n]*\]\s*/, "").trim();
  if (!raw) return "default";
  const prose = proseTask(raw, previous);
  if (prose) return prose;
  if (raw.length > 600 || raw.includes("```")) return "default";
  const original = raw.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ");
  const text = questionHead(original.replace(/[?!.]+$/, "")
    .replace(/^(?:(?:so|and|but|ok(?:ay)?|then|wait|please|pls|can you|could you|would you)[,\s]+)+/, ""));
  if (constrainedAnswer(text)) return "default";
  if (LIGHT_EDIT.test(text) && !/\b(?:code|script|spreadsheet|workbook|photo|image|video|database|file|settings)\b/.test(text)) return "edit";
  if (MESSAGE.test(text) || /\bhelp me (?:(?:word|phrase) (?:an?|my|this|that|something|it)|text|reply to|respond to)\b/.test(text) || /^how (?:would|could) (?:i|you) (?:say|phrase|tell|word) (?:this|that|a friend)\b/.test(text)) return "draft";
  // A request to try the problem takes priority over what the problem is about.
  const firstOnly = /^(?:(?:give|show|tell) me )?(?:only|just) (?:the )?first (?:step|move)\b/.test(text);
  if ((firstOnly || /\b(?:give me (?:just )?a hint|(?:only|just) (?:a )?hint|hint only|let me try|(?:don'?t|do not) (?:(?:tell|give|show) me (?:the )?(?:answer|solution)|solve (?:it|this|that|the (?:problem|question|exercise))(?=[.,!?]|$| (?:for me|yet|just|please|instead|only)\b)))\b/.test(text))
    && !/\b(?:no hints?|without (?:a )?hint|(?:don'?t|do not) give me (?:a )?hint|(?:full|complete) solution)\b/.test(text)
    && !WRITING_TASK.test(text)) return "practice";
  if (/^(?:i (?:still )?don'?t (?:get|understand)|remind me) what (?:we|you|they) meant by\b/.test(text)) return "clarify";
  if (studying && /^how (?:could|can|would|do|should) (?:i|we) (?:write|denote|represent|express)\b.{0,100}\b(?:in terms of|with|using|as) (?:the (?:letter|symbol) )?[a-zα-ω](?:_\w{1,5})?(?: here| instead| again)?$/.test(text))
    return "notation";
  if (studying) {
    const material = materialTask(text, previous);
    if (material) return material;
  }
  if (/^(?:is it (?:actually )?(?:possible|feasible) to|(?:can|could) (?:we|i) (?:build|make|run|host|use|do|launch)|what if (?:we|i) (?:made|built|ran|used|kept))\b/.test(text)
      && /\b(?:free|costs?|budget|without|only|entirely|no (?:money|server|internet)|under \d|deadline|in time)\b/.test(text)) return "feasibility";
  if (!WRITING_TASK.test(text) && !LESSON.test(text) && MISSING_PART.test(text) && OUTCOME.test(text)) return "consequence";
  const social = conversationalKind(text, previous);
  if (social) return social;
  if (WRITING_TASK.test(text)) return "default";
  if (/\b(?:slide[s]?|recording|lecture[s]?|transcript|handout|source|page|pdf|book|notes?)\b/.test(text)
    && /\b(?:actually|confirm(?:ed)?|did .{1,40} (?:say|give|show)|(?:does|do) (?:the |that |this |these )?(?:slides?|handout|transcript|book|notes?|source|page|pdf) (?:say|give|mention|state|show|list)|where .{1,42} (?:say|show|come from)|which (?:page|slide|source) shows|did you (?:add|assume|make up))\b/.test(text)) return "evidence";
  if (/[.?!] (?:please )?(?:prove|derive|show why) (?:it|that|this)\b/.test(text) && MATH_SUBJECT.test(text)) return "math";
  if (/\b(?:letters?|variables?|symbols?|notation)\b.{0,60}\b(?:correspond|match|changed?|renamed?|different|previously)\b/.test(text)) return "notation";
  if (/\b(?:same (?:rule|formula|equation|expression) as|equivalent (?:rule|form)|get from .{1,60} to)\b/.test(text)
    && (MATH_SUBJECT.test(text) || (studying && STUDY_SOURCE.test(text)))) return "connection";
  if (/\b(?:i (?:did|got|found|calculated|computed)|my (?:answer|result))\b.*\d.*\b(?:why|wrong|mistake|where)\b/.test(text)) return "repair";
  if (!LESSON.test(text) && !PROOF.test(text)
    && /\b(?:remind me (?:again|how|why|what)|(?:explain|show|tell|go (?:through|over)|walk me through) .{1,65} again|re[ -]?explain|i (?:forgot|forget) (?:how|why|what|the basics))\b/.test(text)) return "revisit";
  if (!studying && asksForNotation(text,false)) return "notation";
  if (asksForGrouping(text) || (studying && /^i thought there (?:were|are) (?:only |just )?(?:\d+|multiple|more|several|two|three|four|five|six)\b/.test(text))
    || (COUNT_AGAIN.test(text)
    && previous.slice(-2).some(q => asksForGrouping(q.toLowerCase())))) return "classification";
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
  if (followUp && /^(?:what(?:'s|s| is| are| do| does)|define)\b/.test(text)) return studying ? "follow" : "default";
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
    || (studying && /\b(?:see|understand|tell|show me) the difference\b/.test(text))
    || (/^[^?]+ (?:vs\.?|versus) [^?]+$/.test(text) && !DETAIL.test(text))) return "comparison";
  if (LESSON.test(text) && (CONCEPT.test(text) || DEFINITION.test(text) || /\b(?:lesson|deep dive)\b/.test(text))) return "lesson";
  if (BALANCE.test(text) && (ROLE.test(text) || CONCEPT.test(text) || CONCEPT.test(ask) || CHECK.test(text) || CHECK.test(ask))) return "balance";
  if (ROLE.test(text)) return "role";
  if (DEFINITION.test(text)) return "definition";
  if (studying && /\b(?:from|in) (?:my |the |our )?(?:other|earlier|another) (?:course|class|subject|garden)\b/.test(text)
      && /^(?:how (?:can|could|does|is)|is|does|can)\b/.test(text)) return "connection";
  if (/^(?:why|how) (?:did|do|would|are) you (?:decide|choose|say|know|pick|think|find|use|tell|respond)\b/.test(text)) return "default";
  if (CONCEPT.test(text) || (!followUp && /^why (?:does|do|is|are)\b/.test(ask))) return "concept";
  if (/^(?:translate|draw|edit|open|look up|search|list|schedule|download|save|move|delete|run)\b/.test(text)) return "default";
  const confirmation = /^(?:so|then|but|wait)[,\s]+(?:this|that|it|we|you|i|the|if)\b.*\?$/.test(original);
  if (text.length <= 180 && !/[\r\n]|\?\s*\S/.test(raw) && !DETAIL.test(ask)
      && (confirmation || CHECK.test(text) || CHECK.test(ask) || ((studying || previous.length) && implicitCheck(original,text)))) return "check";
  if (previous.length && text.length <= 180) {
    if (/^(?:what|how) about\b/.test(text) && !/\b(?:essay|draft|writ(?:e|ing)|send|creat(?:e|ing)|edit|open|remind)\b/.test(text)) return "follow";
    if (/\b(?:change|fix|try|do)\b.*\b(?:try (?:it |this )?again|next time|another (?:attempt|try))\b/.test(text)) return "diagnosis";
  }
  if (studying && text.length <= 300 && !/^(?:when|where|who|which (?:lecture|book|page))\b/.test(text)) {
    if (/^what(?:'s|s| is| are) (?!my |your |our |the |this |that |wrong |next )[\w-]+(?: [\w-]+){2,3}$/.test(text)) return "definition";
    if (!followUp && (/^i thought\b/.test(text) || /^do (?:any|all|both|these|those|they)\b/.test(text))) return "check";
    if (/^(?:what(?:'s|s| is| are)|how (?:is|does)) [a-zα-ω]\b.{0,70}\b(?:before|earlier|we had|instead|different|confused)\b/.test(text)) return "notation";
    if (/\b(?:show|explain|start|go over|make sense|use|remind)\b.{0,70}\b(?:again|earlier|before|last time|same (?:example|notation))\b/.test(text)) return "revisit";
    if (previous.length && /^(?:do you (?:think|believe|\w+ (?:that|this|it|we))|would (?:that|it|they|we))\b/.test(text)) return "follow";
    if (/\b(?:i (?:still )?don'?t (?:see|follow|understand)|confused|why|how|what if|what(?:'s|s| is) (?:the|[a-zα-ω])|same thing|meaning|would this|difference|show me)\b/.test(text)
      || /\?\s+\S/.test(text) || (original.endsWith("?") && MATH_SUBJECT.test(text))) return "follow";
  }
  return "default";
}

export function isExplanationRequest(userText?: string): boolean {
  const kind = replyKind(userText);
  return kind === "concept" || kind === "connection" || kind === "classification";
}

/** A correction changes the target. An ordinary request to explain again
 * keeps it. Only remove the conversational lead-in for retrieval. */
export function correctedQuestion(text: string) {
  const lead = /^\s*(?:(?:no|nope|sorry|wait|actually|rather)[,.:!\s]+)*(?:i (?:meant|mean|was asking(?: about)?|am asking(?: about)?)|what i (?:mean|meant) (?:is|was))[,: \t]+/i.exec(text);
  return lead ? text.slice(lead[0].length).trim() : "";
}

export interface ExplanationPassage {
  quote: string;
  prefix?: string;
  suffix?: string;
}

// The writer needs the local format even for a question whose numbers
// emerge only after retrieval. Put the recipe in the stable typed prompt.
const plotSyntax = 'For function graphs use a standalone ```bb-plot JSON fence {"x":["label (unit)",0,4],"y":"label (unit)","f":"2*x","at":1}. Use x, *, /, ^, exp, sqrt, sin, cos, ln, min, max. Optional "before":[0,5] holds 5 for x<0, then f applies. For multiple curves f maps labels to formulas. No tool needed.';
export function chatPlotGuide(concise = false) {
  return concise ? plotSyntax : "When explaining how a quantity varies, derive the law and plot the requested quantity once. Use the givens and initial conditions. Read one point or slope back into the question. No duplicate table or sketch. Label approximations. " + plotSyntax;
}

// Curves are useful when the reader is asking how one quantity varies
// with another. An isolated calculation, definition or citation can sit
// beside the very same equation. Never turn a passage into an instruction.
const relationship = /\b(?:curves?|plots?|graphs?|slope|trajectory|rate of change|as a function of|(?:over|at any) time|at (?:the |this )?(?:exact )?(?:instant|moment)|initially|exponential(?:ly)?|proportional to|equilibrium|increas\w*|decreas\w*|rises?|grows?|falls?|decay\w*|flattens?|oscillat\w*|jumps?|levels? off|doubles?|halves|changes? (?:with|as)|peak|maximum|minimum)\b/;
const numerical = /[=≤≥∫√^²³]|\d\s*(?:[a-zµμ%°]|\\)|\\(?:frac|dot|int|sqrt)\b|\b(?:equations?|slopes?|curves?|functions?)\b/;
const functional = /\b[a-z][′'](?:\([a-z]\))?\s*=|\bd[a-z]\s*\/\s*d[xt]\b|\\frac\s*\{d[^}]{0,20}\}\s*\{d[xt]\}|\b[a-z]\([a-z]\)\s*=|\d[^?.!\n]{0,30}\bper \w+[^?.!\n]{0,100}\d/;
const variation = /\b(?:changing|varies|vary|moving|instant|optimum|as (?:i|we|you)|over (?:the |a )?(?:interval|period|range|cycle))\b/;
const variableRange = /(?:\d\s*(?:≤|<)\s*\w+\s*(?:≤|<)\s*\d|\bper \w+[^!?]{0,100}\bper \w+|\bdepends? on [a-z]\b|\bcontinu(?:ous|ously)\b)/;
const explanatory = new Set<ReplyKind>(["concept","step","follow","balance","connection","repair","revisit","consequence","comparison","math","interpret","lesson","essay"]);
// Only a question without its own subject can borrow the previous one.
const pointers = new Set((
  "why how come what about so then now ok okay and but wait please pls me i am im dont do not " +
  "still understand get follow see confused lost explain mean help make sense is are does did would " +
  "can that it this here there work happen happens part step line again better exactly though more"
).split(" "));
function pointsHere(text: string) {
  if (text.length > 100) return false;
  const words = questionHead(text).replaceAll("'", "").match(/[\p{L}\p{N}]+/gu);
  return words?.every(word => pointers.has(word)) ?? false;
}

function quantitative(text: string) {
  return functional.test(text) || (relationship.test(text) && numerical.test(text));
}

function mentionsCurve(request: string, previous: readonly string[], passage?: ExplanationPassage | null) {
  if (quantitative(request)) return true;
  const refers = pointsHere(request);
  if (!passage) return refers && quantitative(previous.at(-1)?.slice(-600).toLowerCase() ?? "");

  const asksAboutLaw = refers || relationship.test(request) || /\b(?:derive|derivation|calculate|solve|equations?|change[sd]?|rates? of|shape of)\b/.test(request);
  // For a longer question the reader's own words must still signal a
  // change, a prediction, difficulty with this step, or interest in the working.
  const examines = variation.test(request) || /\b(?:what will|what happens|see (?:what|how)|don'?t (?:get|understand)|show (?:me|how|the)|work (?:it|this|that))\b/.test(request);
  if (!asksAboutLaw && !examines) return false;

  const quote = passage.quote.slice(0, 2200).toLowerCase();
  const center = request + " " + quote;
  if (quantitative(center)) return true;
  // Use nearby givens only for a claim, not a selected name or label.
  if (!relationship.test(center) && !numerical.test(center) && quote.trim().split(/\s+/).length < 6) return false;
  const nearby = (passage.prefix?.slice(-480) ?? "") + " " + (passage.suffix?.slice(0, 480) ?? "");
  const evidence = center + " " + nearby.toLowerCase();
  if (asksAboutLaw && quantitative(evidence)) return true;
  if (!examines) return false;
  return functional.test(evidence) || (numerical.test(evidence) && (variableRange.test(evidence) || variation.test(center)));
}

function curvePolicy(kind: ReplyKind, question: string, previous: readonly string[], passage?: ExplanationPassage | null) {
  if (!explanatory.has(kind) && kind !== "default" && kind !== "choice" && kind !== "procedure") return;
  const request = visualDirections(question);
  if (!request || constrainedAnswer(request) || /\b(?:interactive|slider|animate|simulator|hint only|source code)\b/.test(request)) return;
  if (/\b(?:graph theory|(?:click|press) [^?!.]{0,50}(?:button|menu|tab|link)|(?:notation|symbols?|definition) only|(?:skip|without|no) (?:the )?(?:calculations?|workings?|algebra))\b/.test(request)) return;
  const graph = /\b(?:graphs?|plots?|curves?|sketch)\b/.test(request) &&
    wantsFunctionGraph(question, undefined, passage
      ? [passage.prefix?.slice(-480), passage.quote.slice(0, 2200), passage.suffix?.slice(0, 480)].join(" ")
      : previous.at(-1)?.slice(-600));
  const explaining = explanatory.has(kind) || (kind === "procedure" && /\b(?:why|derive|equation)\b/.test(request));
  if (!explaining && !graph) return;
  if (graph && !/\b(?:derive|work (?:out|through|the|it|this)|prove|show (?:the )?work|why|how|solve|calculate|explain)\b/.test(request)) {
    return "Use one inline bb-plot. Label the axes and respect their requested scope. Omit extra working unless asked.";
  }
  if (!graph && (!mentionsCurve(request, previous, passage) || companionExclusion(question))) return;
  const space = kind === "essay" || kind === "lesson" ? replies[kind] : "One case, 3–5 sentences plus working. No headings or recap.";
  return space + " If variation explains the puzzle, derive the law. Evaluate integrals. Apply givens and isolate. Use one bb-plot of that quantity. Label any tangent and its limits. Explain the decisive point or slope.";
}

export function replyDepthPolicy(userText?: string, previous: readonly string[] = [], studying = false, passage?: ExplanationPassage | null, inlinePlots = true): string {
  const kind = replyKind(userText, previous, studying);
  if (userText && !userText.trimStart().startsWith("/")) {
    const question = currentQuestion(userText).slice(0, 8000);
    const request = question.toLowerCase().replaceAll("’","'").replace(/\s+/g," ");
    if (!["revision","restructure","transcript","draft","edit","essay","evidence"].includes(kind)
        && !constrainedAnswer(request)) {
      const task = requestedStudyTask(userText);
      if (task === "location" && kind !== "inventory") {
        if (kind === "default" && !studying && !passage && !previous.length) return "";
        return "Give the verified locations and what each covers. Include the shortest useful link or page reference. Skip the lesson.";
      }
      if (task === "plan") return "Give only the selection or sequence with one short reason per choice. Group skips. Keep any requested activities to a sentence each. End there. Omit lessons, formulas, worked results and visuals.";
      if (task === "activity") return "Suggest a concrete activity. Say what to set up, vary and observe. Leave the work to them.";
      if (task === "exercise") return "Set only the requested problem in a short paragraph. Include the necessary givens and one clear goal. Leave the work to the reader. No hints, solution or extras unless asked.";
    }
    const graph = inlinePlots && curvePolicy(kind, question, previous, passage);
    if (graph) return graph;
    if (!constrainedAnswer(request) && requestsWorkedProblem(request)) {
      return "Set the requested problem, then solve it. Explain why the rule fits. Substitute directly, show each move once and check the result. Aim for 80 words plus working per problem. Skip extra tasks and recap.";
    }
  }
  if (kind === "inventory") {
    const task = collectionRequest(userText ?? "", previous);
    if (task === "map") return "Give one compact mapping. Keep their IDs and order unless regrouping. Cover each item, including multiple or missing matches. Put the reason or source beside the match. Skip extra study advice.";
    if (task === "filter") return "Apply their exact criterion to the full set. Distinguish matches, partial matches and unknowns. Give each relevant ID and requested evidence once, with verified locations for sources. Skip unsolicited rankings.";
  }
  if ((kind === "repair" || kind === "follow" || kind === "default") && (studying || previous.length)) {
    const target = correctedQuestion(userText ?? "").toLowerCase().replace(/’/g, "'");
    if (target && target.length <= 600 && !target.includes("```") && !WRITING_TASK.test(target) && !constrainedAnswer(target)) {
      return "Answer the corrected question first. Keep only earlier facts that still apply. Name what does the work at that point and how. One paragraph usually suffices. Skip recap and unrelated analogies.";
    }
  }
  if ((kind === "default" || kind === "follow") && userText && userText.length <= 600 && !userText.includes("```")) {
    const request = userText.trim().toLowerCase();
    // When the reader asks for the mechanism in words, keep the causal
    // step without adding a lesson or a calculation.
    if (studying && WORDS_ONLY.test(request) && /\b(?:explain|how|why|what happens?)\b/i.test(userText)
        && !OWN_FORMAT.test(request) && !WRITING_TASK.test(request) && !/\b(?:don'?t|do not) explain\b/.test(request)) {
      return "Use words alone. Link each cause to its observable effect in their example. Keep the requested length.";
    }
    if (previous.length && /\b(?:never ?mind|forget|skip|instead of|cancel)\b.{0,30}\b(?:essay|draft|lesson|report)\b/i.test(userText)
        && /\b(?:sentence|line|briefly|in short)\b/i.test(userText) && /\b(?:how|why|what)\b/i.test(userText)) {
      return "Answer only the short question. Use the actual values and terms from that example where relevant.";
    }
  }
  if (kind === "revision" && /\b(?:add|insert|include|put back|restore)\b/i.test(userText ?? "") &&
      !/\b(?:rewrite|rework|restructure|expand|start over|from scratch)\b/i.test(userText ?? "")) {
    return "Return the original draft with the requested additions in place. Copy unchanged sentences exactly. Add just enough to explain each missing link or figure in their notation. Check the full list of additions. Keep the rest at its original length.";
  }
  if (kind === "concept" && /\b(?:add|subtract|multip(?:ly|lied)|divid(?:e|ed)|minus|plus)\b/i.test(userText ?? "")
    && /(?:\d|\b(?:[b-hj-zα-ω]|numbers?|terms?|values?|counts?|amounts?|equations?|rates?|signs?|totals?)\b)/i.test(userText ?? "")) {
    return focused("Say what was counted or measured at the start. Explain why the operation fits. Show the intermediate values before converting to the requested result. Say what that result measures.");
  }
  if (kind === "notation" && IMPLICIT_SYMBOL.test(userText ?? "")) {
    return "On one line show where the symbol enters. Expand just the relevant piece and substitute back. In a short paragraph, distinguish direct, indirect and genuinely unused inputs. Use only their example.";
  }
  if (kind === "connection" && STUDY_SOURCE.test(userText?.toLowerCase() ?? "")
    && !/\b(?:equations?|formulas?|expressions?|same rule|same thing|equivalent|algebra|derive)\b/i.test(userText ?? "")) {
    return "Start with a detail actually present in their source. Match it to the last relevant result. Trace one concrete case across the two, including changes in notation and units. Separate your deductions from source claims. Usually 100–150 words.";
  }
  if (kind === "math" && FORMULA_TERMS.test(userText ?? "")) {
    if (/\b(?:derive|derivation|proof|step[- ]by[- ]step|formulas|equations|expressions|compare|from scratch)\b/i.test(userText ?? "")) {
      return "Build each expression from its parts. Define the variables in a sentence. Put the equations together. Explain what changes between them, the key algebra and the result in their case. For a simple comparison use one worked line and two short paragraphs, without a table or headings.";
    }
    return "Give one formula justified by their setup. Stay with their model. If the observations alone cannot give a law, start with what can be measured. In about 100 words, explain the symbols and units, use their values and name missing data or assumptions.";
  }
  if (studying && (kind === "concept" || kind === "consequence" || kind === "follow") && NO_INTERVENTION.test(userText ?? "")) {
    return replies.consequence;
  }

  // A second attempt to repair a broken explanation needs the whole argument.
  // Limit this to adjacent follow-ups. Never interpolate past user text.
  if ((kind === "repair" || (kind === "step" && /^(?:why|how|how so)[?!. ]*$/i.test(userText?.trim() ?? "")))
    && previous.slice(-2).some(q => replyKind(q) === "repair")) return replies.connection;
  // A second question about a balance usually asks which part did the work.
  // Keep the first explanation in the conversation instead of asking for it twice.
  if ((kind === "balance" || (kind === "check" && BALANCE.test(userText?.toLowerCase() ?? "")))
    && /^\s*(?:so|then|wait|but)\b/i.test(userText ?? "") && replyKind(previous.at(-1)) === "balance") {
    return "In a few sentences explain what balances now, the part's own direct effect and what it sustains over time. Show what changes if it stops.";
  }
  return replies[kind];
}
