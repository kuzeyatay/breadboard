// A suggested activity can itself mention drawing, solving or building.
// Decide who is supposed to do it before launching another model. Only the
// current request supplies this intent, never a selection, source or reply.
import { requestKeywords } from "./request-language.ts";

export function currentQuestion(text: string): string {
  const end = text.indexOf("\n\n(Asked about this highlighted passage:");
  return (end < 0 ? text : text.slice(0, end)).replace(/^\[Ask here: [^\n]*\]\s*/, "").trim();
}

function intent(question: string) {
  return requestKeywords(currentQuestion(question).slice(0, 12_000)).toLowerCase().replaceAll("’", "'").replace(/[ \t]+/g, " ").trim();
}

const noVisual = /\b(?:no|without|avoid|skip|omit|don'?t|do not)\s+(?:(?:need|want)(?: to)?\s+)?(?:(?:include|use|show|make|build|draw|sketch|add|generate|create)\s+)?(?:(?:maths?|equations?|formulas?|code)\s+(?:or|and)\s+)?(?:(?:any|an?|the|extra|new|more|me|separate)\s+){0,3}(?:sliders?|widgets?|cards?|visuals?|visuali[sz]ers?|plots?|graphs?|ui|interactiv(?:e|ity)|animations?|charts?|images?|pictures?|photos?|diagrams?|figures?|drawings?|companions?)\b|\b(?:don'?t|do not)\s+(?:build|make|draw|create|show|add)\s+(?:me\s+)?anything\b|\b(?:text|words|prose)\s+(?:only|alone)\b|\b(?:only|just)\s+(?:text|words)\b/;

export function declinesVisuals(question: string) {
  const text = intent(question);
  return !!text && !permittedVisuals(text);
}

const resource = /\b(?:textbooks?|books?|papers?|articles?|chapters?|lectures?|courses?|labs?|practicals?|modules?|sections?|resources?|tutorials?|readings?|videos?|materials?|lessons?|topics?)\b/;
const order = /\b(?:(?:reading|chapter|study|book) (?:order|list)|(?:topic|learning) order|(?:study|reading|learning|revision|lesson) (?:plan|schedule|path|sequence|map|road ?map|chain)|(?:chain|sequence|order) of (?:lectures|topics|chapters|lessons)|topic chain|(?:(?:which|what)(?:'s| is)? |give (?:me )?)(?:the )?(?:best |right )?order (?:(?:logically|chronologically|exactly) )?(?:should|to|do|would|can|read|study|learn|watch|follow)|(?:what|which) (?:parts?|units?|sections?|slides?|chapters?|lessons?) (?:to|should (?:i|we)|do (?:i|we) need to) (?:read|study|learn|watch)|(?:what|which) (?:should (?:i|we)|do (?:i|we) need to|to) (?:read|study|learn|watch)|(?:put|arrange|sort|rank) (?:them|these|those|this|it) [^?.!\n]{0,40}\border)\b/;
const choose = /\b(?:(?:pick|choose) (?:me )?(?:the |an? |one |my )?(?:first )?(?:course|book|chapter|textbook)|(?:what|which) .{0,55}in what order|recommend(?:ations?)?|suggest|which .{0,55}(?:first(?=$|[,.?!]|\s+(?:to|for|and)\b)|to (?:read|study|learn)|to start|would you start|is best)|can (?:i|we) skip|should (?:i|we) (?:read(?! [^?.!]{1,40} as )|watch|study|start|follow|skip|take (?:\w+ ){0,2}(?:courses?|labs?|modules?))|what (?:to|can i) skip)\b/;
const sequence = /\b(?:(?:what|which) (?:flow|path|order) (?:should (?:i|we)|(?:i|we) should) follow|should (?:i|we) learn [^?!.\n]{1,55} (?:before|after) |(?:logical|linear|chronological) order.{0,36}\b(?:learn|study|read|watch))\b/;
const assignment = /\b(?:give|set|write|suggest|design|prepare|create|make|need|want)\b[^.?!\n]{0,40}\b(?:(?:exam|practice|revision) (?:questions?|problems?|tests?)|exercises?|(?:problems?|questions?) (?:to (?:try|solve|practi[cs]e)|for me|that asks?|where (?:i|we)))\b/;
const activity = /(?:^|[.!?,;] |(?:you|please|also|then|and) )(?:suggest|recommend|propose) (?:\w+ ){0,4}(?:simulations?|experiments?|activit(?:y|ies)|demos?)\b|\b(?:simulations?|projects?|experiments?|activit(?:y|ies)|demos?) (?:that |which )?(?:(?:i|we) (?:can|could|should)|(?:can|could|should) (?:i|we)) (?:try|run|do|build)\b/;
const control = /^let (?:me|us) (?:adjust|change|move|drag|vary|rotate|zoom|play|pause|step through|control)\b/;
const teaching = /^(?:derive|demonstrate|calculate|compute|prove|teach|solve|work (?:out|through|the|this)|diagram|draw|plot|graph|visuali[sz]e|animate|simulate|quiz me|run|build|render)\b/;
const show = /^(?:make|create|include|give|show) (?:me )?(?:(?:an?|the|short|brief|small|simple|worked) ){0,3}(?:interactive|working|runnable|animated|diagram|graph|plot|chart|calculator|slider|visuali[sz]\w+|example|solution|derivation|equation|explanation|formula)\b/;
const rationale = /\b(?:order|sequence|priorities|reasoning|reasons?|choices?|selection|recommendations?|(?:reading|study) list|how .{0,35}\b(?:relate|connect|builds? on|develops?)\b|chapters?|prerequisites?|plans?|topics?|read|study|skip|picked|chose|choose|recommended)\b|^(?:(?:explain|tell me|show me) )?why$/;
const lead = /^(?:(?:first|now|also|please|just|actually|briefly|then|can you|could you|would you|i (?:want|need) you to) )+/;
const transformation = /^(?:summari[sz]e|translate|edit|rewrite|proofread|rephrase|draft|turn .{0,45} into|(?:write|compose) (?:me )?(?:an? |the )?(?:\w+ ){0,4}(?:essay|chapter|email|message|reply|article|story|report))\b/;
const solution = /\b(?:and|with|include|including|give|show) (?:me )?(?:(?:an?|the|their|its|full|complete|worked|step.by.step) ){0,4}(?:solutions?|derivation|worked example|worked answer)\b/;
const withhold = /\b(?:don'?t|do not|without|no|skip|avoid|leave out|hide|omit)\b[^.?!\n]{0,36}\b(?:solve|solutions?|answers?|give it away)\b/;
const hint = /\b(?:a |one |just |only )?hint\b(?: for| on| about| to| only)|\b(?:just|only) (?:a )?hint\b/;

// A location request can itself contain "why", "derive" or "plot".
// Leave an independent request to teach or draw open.
const sourceQuestion = /^(?:(?:in|on|from) )?(?:what|which) (?:(?:text)?books?|chapters?|sections?|pages?|slides?|lectures?|lessons?|modules?|papers?|recordings?|notes?|sources?)\b/;
const coverage = /\b(?:(?:explain|show|cover|contain|derive|mention|give|describe|list|present|prove|demonstrate)s?|introduce[sd]?|discuss(?:es)?|teach(?:es)?|(?:can|do) (?:i|we) (?:find|read|see))\b/;
function locationOnly(text: string) {
  const request = text.replace(lead, "");
  const source = sourceQuestion.exec(request);
  if (source) {
    const predicate = request.slice(source[0].length, source[0].length + 66);
    if (!coverage.test(predicate) || choose.test(text) || order.test(text)) return false;
  } else if (!/^where in (?:the |these |this |my |our )?(?:(?:text)?books?|notes?|lectures?|slides?|recordings?|document|paper)\b/.test(request)) return false;
  if (/[?!;]\s*\w|\.\s+\w/.test(text)) return false;
  return !text.split(/,|\b(?:then|and|also|but)\b/).slice(1).some(part => {
    const clause = part.trim().replace(lead, "");
    return teaching.test(clause) || show.test(clause) || control.test(clause) ||
      /^(?:what|when|where|why|how|explain|tell|show|summari[sz]e|compare|apply|give|do|write|walk|help)\b/.test(clause);
  });
}

type StudyTask = "location" | "plan" | "exercise" | "activity";

// Only high-confidence single deliverables. "Suggest a simulation I can run"
// is a plan. "Then run it here" is another task. Leave mixed turns open.
function studyTask(text: string): StudyTask | undefined {
  if (!text || text.startsWith("/") || hint.test(text) || transformation.test(text.replace(lead, ""))) return;
  if (locationOnly(text)) return "location";
  if (!order.test(text) && !sequence.test(text) && !assignment.test(text) && !activity.test(text) && !(resource.test(text) && choose.test(text))) return;
  if (/\b(?:download|upload|import|export|attach|archive) (?:every|the|these|my|all|this)\b/.test(text)) return;
  const sentences = text.split(/[?!.;\n]+|\b(?:but|then)\b/);
  let task: StudyTask | undefined;
  for (const raw of sentences) {
    const sentence = raw.trim().replace(lead, "");
    if (/^(?:what do you think of|how can i tell|which [^?]{0,48} (?:was|were|did))\b/.test(sentence)) return;
    if (!sentence || /^(?:i|we) (?:will|can|should|want to|have to|have (?:a|my|the))\b/.test(sentence)) continue;
    const plan = order.test(sentence) || sequence.test(sentence) || (sentence.length < 240 && resource.test(sentence) && choose.test(sentence));
    const exercise = assignment.test(sentence);
    const activityOnly = activity.test(sentence);
    if (plan && ((!activityOnly && !exercise) || order.test(sentence))) task = "plan";
    else if (exercise) task ??= "exercise";
    else if (activityOnly) task ??= "activity";
    if ((exercise || task === "exercise") && !withhold.test(sentence) &&
        (solution.test(sentence) || /\b(?:with|and|include|including|show|give) (?:the )?answers?\b/.test(sentence))) return;
    // A student may be the one who has to calculate or draw. Only
    // independent directions to the assistant can change that task.
    const directions = sentence.split(/\b(?:(?:so|where|that|which)(?: that)? (?:i|we)|(?:that |which )?(?:asks?|tells?|instructs?) (?:me|us|them|students?) to)\b/)[0];
    for (const part of directions.split(/,|\band\b/)) {
      const action = part.trim().replace(lead, "");
      if (teaching.test(action) || show.test(action) || control.test(action)) return;
      if (rationale.test(action) || (plan && /^(?:tell|show) me (?:a |the )?list\b/.test(action))) continue;
      if (/^(?:explain|show|tell me|describe|compare) /.test(action) && !activity.test(action)) return;
      if ((!plan && !exercise && !activityOnly || action !== sentence && !order.test(action) && !sequence.test(action))
          && /^(?:why |how (?!to )|what (?:is|does|exactly)|which (?:is|does))/.test(action)) return;
    }
  }
  return task;
}

export function requestedStudyTask(question: string) {
  return studyTask(intent(question));
}

// "Give me a problem with its solution" needs both, in that order. In
// particular, it should not inherit the one-hint rule for solo practice.
export function requestsWorkedProblem(question: string) {
  const text = intent(question);
  return !withhold.test(text) && !hint.test(text) && !transformation.test(text.replace(lead, "")) && assignment.test(text)
    && (solution.test(text) || /\b(?:then|and|also) (?:please )?(?:work (?:it|them) out|solve (?:it|them|each))\b/.test(text));
}

// Some prompts describe a drawing for someone else to make. Also keep a
// second, independent instruction ("write a caption and draw it") actionable.
const visual = /\b(?:graphs?|plots?|charts?|diagrams?|timelines?|pictures?|drawings?|visuals?|visuali[sz]\w+|simulations?|animations?|interactive|sliders?)\b/;
const draw = /^(?:(?:please|then|also|actually|now|here) )*(?:draw|plot|graph|diagram|sketch|visuali[sz]e|(?:make|create|include|show|render|build|give) (?:me )?(?:(?:an?|the|this|my|new|static|simple) ){0,3}(?:graph|plot|diagram|interactive|chart|curve|timeline|visuali[sz]\w+))\b/;
const writing = /^(?:(?:write|draft|compose|give|create|make|suggest|show|generate)\b[^.?!\n]{0,40}\b(?:titles?|captions?|outlines?|plans?|prompts?|messages?|emails?|questions?|instructions?|assignments?|wording|sentences?|recipe|formulas?|table|values|summary|code|scripts?|sources?|lists?|examples?|quiz|order|textbooks?)|rewrite|revise|rephrase|translate|proofread|word|draw a conclusion)\b/;
const reader = /\b(?:(?:ask|asking|asks|tell|telling|tells|instruct|instructs|instructing) [^.?!\n]{1,50}\bto (?:draw|make|plot|graph|create|build|visuali[sz]e)|how (?:to|(?:i|we)(?:'d| can| could| would)?) (?:read|draw|plot|graph|make|design|create|build|use|adjust)|(?:if|when) (?:i|we) (?:were to |could |would )?(?:draw|plot|sketch|graph)|(?:i|we) (?:will|would like to|intend to|plan to) (?:draw|plot|graph|visuali[sz]e))\b/;

function indirectVisual(text: string) {
  const request = text.replace(lead, "");
  if (!visual.test(text)) return /^translate\b/.test(request);
  if (draw.test(request) && !/\b(?:draw a conclusion|graph theory (?:course|(?:text)?book|lectures?))\b/.test(request)) return false;
  if (!writing.test(request) && !reader.test(request) &&
      !/^(?:does it make sense to|i (?:have to|already)|help me (?:draw|plot|graph) .{1,50} (?:in|using)|(?:explain|show me) how (?:this|that|the|my) (?:interactive|animation|slider))\b/.test(request) &&
      !/\b(?:note|document|file|slides?|report|summary|catalogue?|list) (?:in [^.?!\n]{1,35} )?(?:of|listing|containing|with) (?:the |all |every |each )/.test(request)) return false;
  return !request.split(/[.!?;\n]\s*|,(?!\s*(?:with|using)\b)\s*|\b(?:and|then|also)\s+/).slice(1).some(s => {
    const action = s.trim().replace(lead, "");
    return draw.test(action) || control.test(action)
      || /^(?:explain|demonstrate|show|derive|solve|work)\b.{0,80}\b(?:using|with) (?:an? |the )?(?:graph|plot|diagram|interactive|animation|chart)\b/.test(action);
  });
}

/** A format limit still permits another requested format. Omit the
 * declined words from the skill selectors, e.g. "A graph, no sliders". */
const restrictions = new RegExp(noVisual.source, "g");
function permittedVisuals(text: string) {
  const declined = text.match(restrictions);
  if (!declined) return text;
  if (declined.some(part => /\b(?:visuals?|prose|text|words|anything)\b/.test(part))) return "";
  const positive = text.replace(restrictions, " ").trim();
  return positive.split(/[\n;.!?,]\s*|\b(?:but|instead|then)\s+/).some(s => draw.test(s.replace(lead, ""))) ? positive : "";
}

export function visualDirections(question: string): string {
  return permittedVisuals(intent(question));
}

/** Keep observations, graph structures, editable files and interactive
 * requests with their dedicated renderers. A continuous law fits in chat. */
const graphAction = /\b(?:(?:plot|graph|sketch) (?:it|this|that|the|[a-z]|an?|[a-z]{2,20} (?:against|versus|vs)|(?:sin|cos|sqrt|exp|ln)\()|(?:create|draw|make|include|give|show|sketch|see|want|with)\b[^!?;\n]{0,55}\b(?:plot|curve|graph)s?)\b/;
const relation = /\b(?:equations?|functions?|transient|deriv(?:e|ation|atives?)|integral|slope|tangent|as a function of|versus|vs\.?|over time|time course|exponential|quadratic|squared|parabola|sinusoid\w*|linear|(?:co)?sine|initial value)\b|\d\s*[+−*-]\s*\d*\s*[a-z]\b|\b[a-z]\s*(?:\^|²|³)|\b(?:sin|cos|sqrt|exp|ln)\s*\(|[a-z]\s*\([^)]{1,10}\)\s*=|\b[a-z]\s*=\s*[^.\n]{0,24}[a-z]/;
const alternative = /\b(?:edit|export|attach|download|save|file|code|markup|let (?:me|us)|(?:i|we) can (?:change|adjust|move)|(?:add|insert|put) .{0,48} (?:to|in|on) (?:the |my )?(?:sheet|note|document)|svg|html|png|python|interactive|animate\w*|slider|diagram|network|topology|nodes?|edges?|flowchart|histogram|bar|scatter|pie|dataset|data|measurements|samples|spreadsheet|csv)\b/;

export function wantsFunctionGraph(question: string, prior?: ReadonlyArray<{ role: string; content: string }>, context?: string): boolean {
  const text = visualDirections(question);
  if (text.startsWith("/") || !graphAction.test(text) || alternative.test(text) || indirectVisual(text) || studyTask(text)) return false;
  if (/^(?:what|when|where|how|why|who|is|does|did)\b/.test(text) &&
      !text.split(/[\n.!?,;]\s*|\b(?:also|then|and)\s+/).some(s => draw.test(s.replace(lead, "")))) return false;
  if (relation.test(text)) return true;
  // Prior context can identify what "plot it" means.
  // Only the question itself may request the graph.
  const previous = context?.toLowerCase() || prior?.findLast(m => m.role === "assistant")?.content.slice(-2400).toLowerCase();
  return !!previous && (relation.test(previous) || previous.includes("bb-plot") || /\d\s*[a-zµμ]+.*\b(?:level|time|rate|slope|starts? (?:rising|falling))\b/.test(previous));
}

/** Check before routing, and again before attaching a generated companion. */
export function companionExclusion(question: string): string | undefined {
  const text = intent(question);
  if ((text && !permittedVisuals(text)) || (/\bjust explain\b/.test(text) &&
    !/\b(?:using|with|draw|show|include) (?:me )?(?:an? |the )?(?:graph|diagram|plot|chart|interactive|visual\w*)\b/.test(text))) return "user_declined";
  return studyTask(text) ?? (indirectVisual(text) ? "writing_task" : undefined);
}
