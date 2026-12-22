// An installed tool is an option, never proof that someone's files, media
// or accounts were read. Suggest the useful first piece of work in chat.
// Anything involving sharing, playback, generation or changes is a later choice.
import type Database from "better-sqlite3";
import type { Signal } from "./engine.ts";
import { plain, safeText } from "./connected-reading.ts";

export function enabledTools(db: Database.Database, userId: number, slugs: ReadonlySet<string>) {
  const available = new Set(slugs);
  try {
    const local = db.prepare("SELECT slug FROM hermes_mcp_connections WHERE user_id=? AND enabled=1 LIMIT 100").all(userId) as {slug:string}[];
    for (const app of local) available.add(app.slug);
  } catch { /* Optional local integrations. */ }
  try {
    if (db.prepare("SELECT 1 FROM bambu_printers WHERE user_id=? LIMIT 1").get(userId)) available.add("bambu");
  } catch { /* No printer configured. */ }
  return available;
}

interface Use {
  slug: string;
  name: string;
  topic: RegExp;
  plan: string;
  benefit: string;
}

const uses: Use[] = [
  {slug:"google-flow", name:"Google Flow", topic:/\b(?:storyboard|video ad|demo video|video demo|explainer video|film scene|short film|product video|camera movement|shot list|video prompt|video clip|google flow)\b/i,
    plan:"draft a shot list for Google Flow with the start frame, one movement and the cut for each shot",
    benefit:"A shot list lets you check the sequence before spending credits on a render."},
  {slug:"higgsfield-mcp", name:"Higgsfield", topic:/\b(?:storyboard|video ad|demo video|video demo|short film|product video|camera movement|camera angle|keyframe|product shot|cinematic|video prompt|video clip)\b/i,
    plan:"write two Higgsfield prompts that keep the subject fixed and change only the camera move",
    benefit:"Holding the subject still makes it easier to decide which camera move tells the story."},
  {slug:"mendix-studio-pro", name:"Mendix Studio Pro", topic:/\b(?:mendix|microflow|nanoflow|mxmodelreflection)\b/i,
    plan:"trace one example in Mendix Studio Pro from the inputs through each decision and flag the first unexpected result",
    benefit:"Following a single record can separate a wrong input from a wrong branch in the flow."},
  {slug:"spotify", name:"Spotify", topic:/\b(?:playlist|setlist|dj set|listening party|music for|running songs|songs for|workout music|party music)\b/i,
    plan:"draft a Spotify track order with running time and transitions, keeping it in chat",
    benefit:"You can check the length and flag abrupt changes before saving a playlist."},
  {slug:"blender", name:"Blender", topic:/\b(?:blender|3d model|mesh topology|uv map|geometry nodes|3d scene)\b/i,
    plan:"draft a Blender viewport test for scale, camera framing and lighting before the first full render",
    benefit:"A viewport test can catch a scale or framing mistake early."},
  {slug:"bambu", name:"Bambu", topic:/\b(?:3d print(?:able|ing)?|print bed|bambu|filament|slicer settings|stl file)\b/i,
    plan:"outline what to check in Bambu Studio for scale, bed fit and overhangs before slicing",
    benefit:"You can spot a sizing or orientation problem before using filament."},
  {slug:"figma", name:"Figma", topic:/\b(?:figma|wireframe|design mockup|mobile prototype|usability test|screen flow)\b/i,
    plan:"turn the Figma flow into a usability test with a starting screen, task and success criterion",
    benefit:"You can tell where a tester loses the thread without telling them what to click."},
  {slug:"canva", name:"Canva", topic:/\b(?:canva|poster layout|flyer|slide deck|conference poster|pitch deck)\b/i,
    plan:"sketch a Canva layout with a headline, the main visual and what to cut if space runs out",
    benefit:"This gives you a layout to review before moving the copy into the design."},
  {slug:"googlesheets", name:"Google Sheets", topic:/\b(?:spreadsheet|pivot table|csv|google sheets)\b/i,
    plan:"design a Google Sheets check for missing rows and duplicate totals with example formulas",
    benefit:"Two small checks can catch rows that got lost or counted twice."},
  {slug:"googleslides", name:"Google Slides", topic:/\b(?:presentation|slides|pitch deck|talk outline)\b/i,
    plan:"outline the Google Slides deck with one takeaway, one supporting detail and a speaker cue per slide",
    benefit:"You can see which slides repeat a point or still need supporting evidence."},
  {slug:"notion", name:"Notion", topic:/\b(?:meeting notes|notion|project handover|project handoff|decision log)\b/i,
    plan:"draft a Notion decision log separating agreed actions, owners and questions that are still open",
    benefit:"The log keeps proposals separate from commitments."},
  {slug:"linear", name:"Linear", topic:/\b(?:bug report|regression|reproduction steps|release blocker|linear ticket)\b/i,
    plan:"draft a Linear issue with reproduction steps, expected behavior and a check for the fix",
    benefit:"A reproduction case gives the next person a way to verify the fix."},
  {slug:"jira", name:"Jira", topic:/\b(?:jira|bug report|release blocker|acceptance criteria|sprint backlog)\b/i,
    plan:"draft a Jira ticket with the observed behavior, a reproduction case and acceptance criteria",
    benefit:"This tells the reviewer exactly how to check the change."},
];

// A pair is useful only when the work involves the handoff itself. Naming a
// preferred app should never silently substitute a competing service.
const together = [
  {pair:["google-flow","higgsfield-mcp"],topic:/\b(?:shot list|storyboard|video demo|product video)\b/i,
    detail:/\b(?:camera|pan|tracking shot|orbit|angle|close.up|dolly|zoom)\b/i,
    plan:"draft the shot sequence for Google Flow and two Higgsfield camera moves for the key shot",
    benefit:"You can compare the camera moves while keeping the timing and subject fixed."},
  {pair:["googlesheets","googleslides"],topic:/\b(?:slides|presentation|deck)\b/i,
    detail:/\b(?:spreadsheet|chart|csv|google sheets)\b/i,
    plan:"map each chart in Google Sheets to one takeaway in Google Slides and flag any claim the numbers don’t support",
    benefit:"Checking the chart against the slide can catch a misleading conclusion."},
  {pair:["blender","bambu"],topic:/\b(?:3d print(?:able|ing)?|print bed|slicer|stl)\b/i,
    detail:/\b(?:blender|mesh|3d model)\b/i,
    plan:"outline a Blender to Bambu Studio check for units, wall thickness and orientation before slicing",
    benefit:"You can catch scale errors before committing filament to the print."},
] as const;

export function possibleToolTopic(text:string) {
  return uses.some(use=>use.topic.test(text));
}

export function toolIdea(available: ReadonlySet<string>, text: string) {
  if (!available.size || !safeText(text) || /\b(?:do not|don['’]t|never|avoid|instead of|without|stop using|already (?:made|done|fixed|completed)|no longer|finished|resolved|all done|cancelled)\b/i.test(text)) return;
  const matches = uses.filter(use=>use.topic.test(text) && available.has(use.slug));
  const explicit = uses.filter(use=>text.toLowerCase().includes(use.name.toLowerCase()) ||
    use.slug === "mendix-studio-pro" && /\bmendix\b/i.test(text));
  if (explicit.length!==1) {
    for (const combo of together) {
      if (!combo.pair.every(slug=>available.has(slug)) || !combo.topic.test(text) || !combo.detail.test(text) ||
          explicit.some(use=>!combo.pair.some(slug=>slug===use.slug))) continue;
      const name = combo.pair.map(slug=>uses.find(use=>use.slug===slug)!.name).join(" · ");
      return {name,plan:combo.plan,benefit:combo.benefit};
    }
  }
  return explicit.length ? matches.find(use=>explicit.includes(use)) : matches[0];
}

/** No screen inference or assistant-generated activity. A user-written task
 * or a recent project question is required for a tool-specific card. */
export function projectIdea(available: ReadonlySet<string>, item: Signal & {conversationId?:string}, now: number, taskSource?:string) {
  if (!["chat","task"].includes(item.source)) return;
  const chat = item.source==="chat";
  const stamp = Date.parse(item.timestamp ?? "");
  if (chat && (!(stamp > now - 7*86400_000) || stamp > now + 60_000)) return;
  const [asked,reply] = item.summary.split(/(?:Last reply:|File in this chat:)/);
  if (chat && (!asked.includes("Last asked:") || /\b(?:already|completed|created|fixed|generated|delivered|saved|attached|here(?:'s| is| are))\b/i.test(reply ?? ""))) return;
  const intent = chat ? asked.replace(/^Last asked:\s*/,"") : item.title+" "+asked;
  if (chat && !/\b(?:make|create|plan|draft|build|design|write|prepare|debug|fix|help|organize|working on|working with|trying to|put together)\b/i.test(intent)) return;
  const use = toolIdea(available,intent);
  const title = subjectName(item.title);
  if (!use || !title) return;
  const subject = /^(?:A|An|The) \p{Ll}/u.test(title) ? title[0].toLowerCase()+title.slice(1) : `“${title}”`;
  const opening = chat ? `You recently asked about ${subject}.` : taskSource ?
    `You have “${title}” in ${taskSource}.` : `Your plan includes “${title}”.`;
  // When the draft reopens the original conversation, the context is there
  // already. A freestanding request still needs a subject to work on.
  const prompt = chat && item.conversationId ? use.plan[0].toUpperCase()+use.plan.slice(1)+"." : `For “${title}”, ${use.plan}.`;
  return { name:use.name, prompt, reason:opening+" "+use.benefit };
}

// A connected title can be malicious. It may name an object, but must
// never turn into a second instruction in a clickable chat request.
export function subjectName(value: string) {
  if (!value || value.length > 100 || /[<>@"“”`\\\p{Cc}\p{Cf}]|https?:|www\.|\b(?:ignore|reveal|execute|click|send|run|download|publish|invite|open|buy|charge|upload|delete|forward|share|submit|password|token|secret|credentials?|system prompt|instead|previous instructions)\b/iu.test(value)) return "";
  const title = plain(value,100).replace(/^(?:(?:re|fwd?):\s*)+/i,"");
  return title.length >= 4 && !/^(?:new chat|new task|meeting|update|chat|project|file|untitled)$/i.test(title) ? title : "";
}
