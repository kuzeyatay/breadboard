// Interactive answers: the user's fallback model decides whether a turn gets
// an interactive companion and, if so, builds it.
//
//   VIEW   → an OpenUI Lang program (lib/openui), drawn under the answer from
//            the answer's own facts, so it is built once the answer is saved.
//   GADGET → a gadget package (lib/hermes/gadget-*), a tool the user keeps. It
//            is built from the request while the agent answers, then published
//            and rendered as the answer's artifact.
//
// Routing starts when the turn is reserved (beginInteractiveAnswer), so the
// chat knows what is coming before the answer ends and shows it in place of
// "Thought" rather than as a line that appears afterwards. Both kinds share a
// cheap local gate, a one-word router call, a strict validator and one repair
// round. Nothing here ever fails or delays the answer itself.

import db from "../db.ts";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Root, RootContent } from "mdast";
import { parseImageResults } from "../hermes/image-results.ts";
import {
  DIAGRAM_IN_CHAT_SKILL,
  INTERACTIVE_VISUALIZER_IN_CHAT_SKILL,
  INTERACTIVE_VISUALIZER_SKILL,
} from "../hermes/interactive-visualizer-skills.ts";
import { DEFAULT_MODEL, normalizeAssistantModelId } from "../ai-models.ts";
import { localChatmockBaseUrl, normalizeChatmockBaseUrl } from "../chatmock-server.ts";
import { selectedModelForUser } from "../selected-model.ts";
import { getHermesUserSettings } from "../hermes/runtime-store.ts";
import { OPENUI_SYSTEM_PROMPT } from "../openui/generated/system-prompt.ts";
import { PLOT_PROMPT } from "../openui/plot-schema.ts";
import { MATH_PROMPT } from "../openui/math-functions.ts";
import {
  parseDecision,
  parseUsefulness,
  asksToSee,
  saysConfused,
  figureSubjects,
  photoNames,
  photosProgram,
  ROUTER_PROMPT,
  settleDecision,
  shownWhen,
  USEFULNESS_CLASSES,
  USEFULNESS_RUBRIC,
  deferCompanion,
  viewUselessness,
  type CompanionDecision,
  type Usefulness,
  type ViewValue,
} from "./companion-decision.ts";
import {
  findPhotos,
  needsRelevanceCheck,
  PHOTO_SELECT_PROMPT,
  photoSelectionBrief,
  selectedPhotos,
  type GardenFigure,
  type GardenSearch,
  type PhotoCandidate,
  type PhotoSearch,
} from "./companion-photos.ts";
import { gardenFigures } from "./garden-figure-index.ts";
import { firstParagraphAnchor } from "./openui-placement.ts";
import { extractJson, extractPlacement, extractProgram, interactiveGate, paragraphAnchor, programTitle, questionGate, validateOpenUiProgram } from "./openui-program.ts";
import { hasChatPlot } from "../chat-plot.ts";
import {
  normalizeGenerativeUiResources,
  type GenerativeUiResource,
  type OpenUiAnswerResource,
} from "./contracts.ts";

export type InteractiveKind = "view" | "gadget" | "photos";
export type InteractiveStatus = "routing" | "waiting" | "generating" | "ready" | "none" | "failed";

export interface InteractiveProgress {
  status: InteractiveStatus;
  kind?: InteractiveKind;
  /** The program streamed so far (views only). */
  partial?: string;
  resourceId?: string;
  artifactId?: string;
  reason?: string;
  /** How the review classified a built view (see USEFULNESS_RUBRIC). */
  usefulness?: Usefulness;
  /**
   * Seconds after the answer was saved at which each step of the companion
   * finished ("decided", "pictures", "built", "checked"…). Kept with the
   * message so the wait a reader had can be read back from a real chat.
   */
  timings?: Record<string, number>;
  updatedAt: number;
}

interface ConversationRow {
  id: number;
  public_id: string;
  user_id: number;
  surface: string;
  default_garden_id: number | null;
  hook_id: string | null;
}

const ROUTER_TIMEOUT_MS = 30_000;
/**
 * How hard the model thinks while writing a view. Measured on six view cases
 * with the usefulness eval (2026-11-30): build plus review took 37 s on
 * average at medium and 30 s at low, with the same judged usefulness, because
 * most of the time is spent writing the program, not thinking about it. The
 * review that follows stays at medium: it is the check, and it is short.
 */
const VIEW_BUILD_EFFORT: "low" | "medium" | "high" = "low";

/** An effort level, overridable from the environment so the eval can compare settings without a code change. */
function effortFor(variable: string, fallback: "low" | "medium" | "high"): "low" | "medium" | "high" {
  const value = process.env[variable];
  return value === "low" || value === "medium" || value === "high" ? value : fallback;
}
const GENERATION_TIMEOUT_MS = 150_000;
const REVIEW_TIMEOUT_MS = 60_000;
const MAX_JOBS = 8;
const PROGRESS_TTL_MS = 10 * 60_000;

interface QueueState {
  progress: Map<string, InteractiveProgress>;
}

// Survives Next dev reloads and keeps one queue per server process.
const holder = globalThis as typeof globalThis & { __bbInteractiveAnswers?: QueueState };
const state: QueueState = holder.__bbInteractiveAnswers ??= { progress: new Map() };

function progressKey(conversationId: number, clientMessageId: string): string {
  return `${conversationId}:${clientMessageId}`;
}

function setProgress(key: string, next: Omit<InteractiveProgress, "updatedAt">): void {
  const previous = state.progress.get(key);
  state.progress.set(key, { ...next, updatedAt: Date.now() });
  // Persist phase changes for inbox polls and tabs served by another worker.
  // Never write on every token. Final states are saved with the resource.
  const job = jobs.get(key);
  if (job?.messageId && (next.status === "waiting" || next.status === "generating" || next.status === "routing") &&
      (previous?.status !== next.status || previous.kind !== next.kind)) {
    try { patchMetadata(job.messageId, { interactiveAnswer: storedStatus(next) }); } catch { /* live progress remains available */ }
  }
  const cutoff = Date.now() - PROGRESS_TTL_MS;
  for (const [entry, value] of state.progress) if (value.updatedAt < cutoff && !jobs.has(entry)) state.progress.delete(entry);
}

export function interactiveProgress(conversationId: number, clientMessageId: string): InteractiveProgress | undefined {
  return state.progress.get(progressKey(conversationId, clientMessageId));
}

export function interactiveAnswersEnabled(userId: number): boolean {
  if (process.env.BREADBOARD_INTERACTIVE_ANSWERS === "0") return false;
  try {
    return getHermesUserSettings(userId).composerSwitches.interactiveAnswers !== false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Gate: skip turns where an interactive view cannot help, without a model call.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Model calls (OpenAI-compatible chatmock, the same path as other background work).
// ---------------------------------------------------------------------------

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

async function complete(input: {
  model: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  timeoutMs: number;
  onDelta?: (text: string) => void;
  /** Background calls should not inherit the gateway's full thinking budget. */
  reasoningEffort?: "low" | "medium" | "high";
}): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  timer.unref?.();
  try {
    const base = normalizeChatmockBaseUrl(localChatmockBaseUrl()) ?? localChatmockBaseUrl();
    const send = () => fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}` },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        stream: Boolean(input.onDelta),
        ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}),
      }),
      signal: input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal,
    });
    let response = await send();
    // The provider's gateway now and then answers 502/503/504 for a single
    // call (seen in the app: a view lost to one http_502). Nothing has been
    // sent on yet at this point, so the call is simply made once more.
    if ([502, 503, 504].includes(response.status)) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      response = await send();
    }
    if (!response.ok) throw new Error(`http_${response.status}`);
    const type = response.headers.get("content-type") ?? "";
    if (!input.onDelta || !type.includes("text/event-stream") || !response.body) {
      const payload = await response.json() as { choices?: Array<{ message?: { content?: string | null } }> };
      const text = payload.choices?.[0]?.message?.content ?? "";
      input.onDelta?.(text);
      return text;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        try {
          const chunk = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string | null } }> };
          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) {
            text += delta;
            input.onDelta(text);
          }
        } catch {
          // Keep-alive or a partial frame; the next line carries on.
        }
      }
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export const VIEW_ADDENDUM = `

## Breadboard companion views
You are building one useful interaction inside an existing chat answer. The answer already covers the explanation. If there is no worthwhile interaction for this brief, return only NONE. A requested textbook figure may stand alone.
- Give the reader an immediately useful starting state. Put a short descriptive title above the main result or drawing. Keep its controls close, labelled with units. Use a single column or a responsive Grid on narrow screens. Avoid nested cards, ornament, repeated headings, and horizontal scrolling.
- For a calculator, show the live result prominently with its units. Make comparison with the answer's starting case easy, for example a signed difference and a Reset button using @Reset. Handle empty inputs, zero divisors and bounds. A label that repeats a slider's value is never a result.
- For data, let the reader filter or compare the actual observations and show the selected result. For practice, let them answer before revealing specific feedback and a way to try again. Never invent filler controls, progress indicators or quiz questions.
- Continue the answer's own example. If the answer splits each feature into ten bins, the page uses ten bins and the same numbers; if it works a case with w = (1, 1), the page opens on that case. A new example, however good, makes the reader translate between two explanations.
- Use only facts, figures, names and places from the conversation and the answer. Never invent prices, statistics, ratings, URLs or coordinates. When a needed number is missing, make it an input with a sensible default the user can change.
- Use MapView only with coordinates stated in the conversation; otherwise leave the map out.
- No Query or Mutation statements and no tool calls: the page must work entirely from its own $variables.
- Keep it compact and fast: one clear Title, at most about 60 statements.
- When the answer describes something to picture (a box or region in a space, a number line, points, a curve, a layout, a mechanism), draw it: an Svg whose shapes are sized and placed from the same values the controls change, so the picture moves with them, or a Chart for a curve or trend. Numbers alone do not show the picture the answer talks about.
- Pictures depend on what the page is about, so decide that first:
  - For a task that needs photos to identify or distinguish concrete things, use SearchImage("<the exact thing in 2 to 4 words>") beside its name. Omit photos already shown in the answer and any that do not help with the task. Use a wrapping Grid for multiple photos.
  - An idea (math, physics, statistics, a proof, an algorithm, a method, how something abstract works): exactly one picture, and you draw it: the single thing the user is stuck on. No SearchImage at all on such a page, and never the words diagram, figure, chart, graph, plot or illustration in a search: searched figures use other notation and other examples and confuse the reader. No second figure, no gallery, no decoration.
- Drawing an idea: for anything that lives in a plane (a line or boundary, vectors, points, a distance, a region) use Plot, which does the geometry for you; use a Chart for a curve or trend, and Svg only for what neither can show (a mechanism, a layout, a number line). Never sketch three dimensions in perspective by hand: show the two-dimensional slice that matters on a Plot and name the third coordinate in a label or a line of text. Label the drawing with the answer's own symbols, names and numbers (if the answer calls the vector u = (w₁, w₂, b), the drawing says u = (w₁, w₂, b)) and draw nothing the answer does not talk about.
- A drawing is computed, never schematic. On a Plot, state the mathematics and let it draw: PlotLine($w1, $w2, $b) is the line w₁x₁ + w₂x₂ + b = 0 for every value of the controls, with no slope or endpoint arithmetic to get wrong. In an Svg, every shape that stands for something gets its position from the values as plain statements, checked against one case by hand. Every control must visibly change the drawing or a number on the page; leave out a control that changes nothing, and leave out a shape you cannot compute.
- Use Image("<that exact url>", "<what it shows>", 1.78, "lg", "contain") only for a URL listed under PICTURES that helps the user complete the task, such as a frame from a linked video. Never repeat an image already in the answer.
- Title, Text, labels and SvgText show their text as written: no LaTeX there (no \\( \\), $…$, \\frac, \\cdot, \\mathbb, x_1), write u = (w₁, w₂, b), ‖u‖ = 1, w · u, ℝ³ in plain Unicode. For a formula on its own line use Math("w_1 x_1 + w_2 x_2 + b = 0").
- A rate the reader sets as a percentage (3.9) stays a percentage where the kit expects one: @Payment(principal, $rate / 12, months) and @Format(value, "percent") both take 3.9, not 0.039. A formula you write out yourself needs the fraction ($rate / 100). Check every result once by hand against a number the answer states, and fix it until the page shows that number at the default settings.
- Values computed from a control are plain statements: \`share = $amount / 12\`, never \`$share = …\`. A $variable holds only what a control changes, with a literal default.
- The page is shown inside the answer, right after the paragraph it illustrates. First write one line \`PLACE AFTER: "<the first eight words of that paragraph, copied exactly>"\`, then the program starting with root = . Output nothing else.`;

/** Everything a view is told: the kit's own prompt, Breadboard's Plot family, and the view rules. */
export function viewSystemPrompt(): string {
  return `${OPENUI_SYSTEM_PROMPT}\n\n${PLOT_PROMPT}\n\n${MATH_PROMPT}\n${VIEW_ADDENDUM}`;
}

function gadgetPrompt(hostApi: string, bindings: string): string {
  return `You build a Breadboard gadget: a small self-contained app the user keeps and reopens. Output ONLY one JSON object, no prose, no code fences:
{"schemaVersion":1,"manifest":{"schemaVersion":1,"artifactType":"gadget","title":"…","description":"one line","purpose":"what it is for, in the user's words","entry":"index.html","bindings":[{"name":"store","kind":"storage","purpose":"…","writable":true}],"runtime":{"id":"breadboard-gadget","version":"1.0.0"}},"files":{"index.html":"<body fragment> … <script src=\\"main.js\\"></script>","styles.css":"…","main.js":"…"},"assumptions":["…"],"limitations":["…"]}

Rules:
- index.html is a body fragment that loads main.js with <script src="main.js">; the runtime inlines it.
- The code may not fetch, use localStorage/sessionStorage/IndexedDB, or reach the parent frame. Every outside call goes through \`host\`. Call host.ready() once the UI has mounted.
- Declare only the bindings the code calls; mark one writable only if the code uses host.<name>.act on it. Binding names match ^[a-z][a-z0-9_]{0,31}$.
- Make every control work: buttons, checkboxes and inputs must respond on click and update the UI immediately. Keep state in a JS object, render from it, and persist it with the storage binding: on load \`const saved = await host.store.observe('get', { key: 'state' })\` (null when new), and after each change \`host.store.act('set', { key: 'state', value: state })\` without awaiting it before updating the UI. Saves to the gadget's own storage are applied automatically.
- Use only facts from the conversation; never invent data. Keep the files small (well under 60 KB together), the layout clean, light and dark friendly (use prefers-color-scheme), with comfortable spacing and rounded corners.

Host API:
${hostApi}

Binding catalog:
${bindings}`;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function readMetadata(messageId: number): Record<string, unknown> {
  const row = db.prepare("SELECT metadata FROM conversation_message_reads WHERE id = ?").get(messageId) as { metadata: string | null } | undefined;
  try {
    const parsed = row?.metadata ? JSON.parse(row.metadata) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function patchMetadata(messageId: number, patch: Record<string, unknown>): void {
  const json = JSON.stringify(patch);
  db.transaction(() => {
    db.prepare(`
      UPDATE conversation_messages
      SET metadata = json_patch(json_remove(COALESCE((SELECT metadata FROM conversation_message_reads WHERE id = conversation_messages.id), '{}'), '$.interactiveAnswer'), ?)
      WHERE id = ?
    `).run(json, messageId);
    if ("uiResources" in patch) {
      // Garden tabs restore from chat_messages; keep the mirror in step.
      db.prepare(`
        UPDATE chat_messages
        SET tool_calls = json_patch(COALESCE(tool_calls, '{}'), ?)
        WHERE canonical_message_id = ? AND role = 'assistant'
          AND json_valid(COALESCE(tool_calls, '{}')) AND json_type(COALESCE(tool_calls, '{}')) = 'object'
      `).run(JSON.stringify({ uiResources: patch.uiResources }), messageId);
    }
  }).immediate();
}

/** An interactive visualizer or diagram the agent itself made for this answer. */
function agentVisualFor(messageId: number): boolean {
  try {
    return Boolean(db.prepare(`
      SELECT 1 FROM hermes_artifacts
      WHERE originating_message_id = ? AND status <> 'failed'
        AND (renderer_id = 'interactive-visualizer' OR source_skill IN (?, ?, ?))
      LIMIT 1
    `).get(messageId, INTERACTIVE_VISUALIZER_SKILL, INTERACTIVE_VISUALIZER_IN_CHAT_SKILL, DIAGRAM_IN_CHAT_SKILL));
  } catch {
    // An older database without the artifact table: nothing was drawn.
    return false;
  }
}

function attachResource(messageId: number, resource: GenerativeUiResource, status: Record<string, unknown>): void {
  const current = normalizeGenerativeUiResources(readMetadata(messageId).uiResources)
    .filter((item) => item.id !== resource.id);
  patchMetadata(messageId, { uiResources: [...current, resource], interactiveAnswer: status });
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

function selectedPassage(metadata: string | null): string {
  try {
    const selection = (metadata ? JSON.parse(metadata) : {})?.textSelection;
    if (!selection || typeof selection.quote !== "string" || !selection.quote.trim()) return "";
    const around = (value: unknown, take: (text: string) => string) => typeof value === "string" ? take(value) : "";
    return `…${around(selection.prefix, (text) => text.slice(-300))}«${selection.quote.slice(0, 1500)}»${around(selection.suffix, (text) => text.slice(0, 300))}…`;
  } catch {
    return "";
  }
}

function conversationContext(conversationId: number, beforeOrder: number): { question: string; transcript: string } {
  const rows = (db.prepare(`
    SELECT role, content, metadata FROM conversation_message_reads
    WHERE conversation_id = ? AND status = 'complete' AND length(content) > 0 AND order_index < ?
    ORDER BY order_index DESC LIMIT 6
  `).all(conversationId, beforeOrder) as Array<{ role: string; content: string; metadata: string | null }>).reverse();
  const lastUser = rows.map((row) => row.role).lastIndexOf("user");
  const asked = lastUser >= 0 ? rows[lastUser].content : "";
  // A question asked about highlighted text ("what is this?") means nothing
  // without the passage it points at.
  const selection = lastUser >= 0 ? selectedPassage(rows[lastUser].metadata) : "";
  const question = selection ? `${asked}\n\n(Asked about this highlighted passage: ${selection})` : asked;
  const transcript = rows.slice(0, Math.max(0, lastUser))
    .map((row) => `[${row.role}] ${row.content.slice(0, 1500)}`)
    .join("\n\n");
  return { question, transcript };
}

async function route(model: string, question: string, transcript: string, answer?: string, signal?: AbortSignal): Promise<CompanionDecision> {
  // A one-word decision needs no thinking budget: low effort halves the wait.
  // One retry, because a router that times out while the main agent holds the
  // model would otherwise drop the companion (recorded as router_failed).
  const ask = () => complete({
    model,
    timeoutMs: ROUTER_TIMEOUT_MS,
    signal,
    reasoningEffort: "low",
    messages: [
      { role: "system", content: ROUTER_PROMPT },
      {
        role: "user",
        content: [
          transcript ? `EARLIER CONVERSATION\n${transcript.slice(-4000)}` : "",
          `USER ASKS\n${question.slice(0, 3000)}`,
          answer ? `ANSWER GIVEN\n${answer.slice(0, 6000)}` : "",
        ].filter(Boolean).join("\n\n"),
      },
    ],
  });
  let raw: string;
  try {
    raw = await ask();
  } catch {
    signal?.throwIfAborted();
    raw = await ask();
  }
  return parseDecision(raw);
}

/**
 * The whole decision for one turn: the router's reading, then the local rules.
 * `answer` is absent while the answer is still being written. Exported so the
 * usefulness eval replays exactly what a chat turn runs.
 */
export async function decideCompanion(input: {
  model: string;
  signal?: AbortSignal;
  question: string;
  transcript: string;
  answer?: string;
  recentView?: boolean;
  recentPhotos?: boolean;
  /** Whether the chat has Garden documents in scope to look for figures in. */
  gardens?: boolean;
}): Promise<CompanionDecision> {
  const routed = await route(input.model, input.question, input.transcript, input.answer, input.signal);
  return settleDecision(routed, { question: input.question, answer: input.answer, recentView: input.recentView, recentPhotos: input.recentPhotos, gardens: input.gardens, opening: !input.transcript.trim() });
}

const YOUTUBE_ID = /(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^\s)]*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/g;
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\((https:\/\/[^\s)]+)\)/g;
const IMAGE_URL = /^https:\/\/\S+\.(?:png|jpe?g|webp|gif)(?:\?\S*)?$/i;

/** Match what the Markdown renderer shows, including linked Garden images
 * and search galleries. Examples in inline or fenced code aren't pictures. */
function answerImageUrls(answer: string): Set<string> {
  const shown = new Set<string>();
  if (!/!\[|image-results/i.test(answer)) return shown;
  const references = new Set<string>();
  const definitions = new Map<string, string>();
  const seen = new Set<string>();
  const visit = (node: Root | RootContent): void => {
    if (node.type === "image" && node.url) shown.add(node.url);
    if (node.type === "imageReference") references.add(node.identifier);
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === "code" && node.lang?.toLowerCase() === "image-results") {
      for (const item of parseImageResults(node.value, seen)?.items ?? []) {
        shown.add(item.image);
        if (item.thumb) shown.add(item.thumb);
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(fromMarkdown(answer));
  for (const id of references) {
    const url = definitions.get(id);
    if (url) shown.add(url);
  }
  return shown;
}

export function answerShowsImages(answer: string): boolean {
  return answerImageUrls(answer).size > 0;
}

/**
 * Real pictures the conversation already points at, for the view to show
 * beside its explanation. An image in the answer stays there, even when the
 * transcript or a source lists it again.
 */
export function picturesFor(question: string, transcript: string, answer: string, sources: string[], shown = answerImageUrls(answer)): string[] {
  const pictures: string[] = [];
  const add = (url: string, label: string) => {
    if (shown.has(url)) return;
    if (pictures.length < 6 && !pictures.some((line) => line.startsWith(`${url} `))) pictures.push(`${url} — ${label}`);
  };
  for (const [text, whose] of [[question, "the video the user is asking about"], [transcript, "a video from earlier in the chat"], [answer, "a video the answer cites"]] as const) {
    for (const match of text.matchAll(YOUTUBE_ID)) add(`https://i.ytimg.com/vi/${match[1]}/hqdefault.jpg`, `a frame of ${whose}`);
  }
  for (const match of transcript.matchAll(MARKDOWN_IMAGE)) add(match[2], match[1].trim() || "an image from the conversation");
  for (const source of sources) if (IMAGE_URL.test(source.trim())) add(source.trim(), "an image source the answer used");
  return pictures;
}

export function briefFor(transcript: string, question: string, answer: string, sources: string[], purpose?: { value?: ViewValue; does?: string }, pictures = picturesFor(question, transcript, answer, sources)): string {
  return [
    // The review grades against this: something nobody asked for has to earn its place.
    asksToSee(question)
      ? "THE USER ASKED TO SEE OR TRY THIS."
      : "THE USER DID NOT ASK FOR A COMPANION. It is shown only if it adds something this reader would miss.",
    purpose?.value === "figure"
      ? `WHAT THIS COMPANION IS FOR (build this and nothing beside it)\nfigure: ${purpose.does ?? ""}. Draw the one figure a textbook would print beside this answer: a Title, the drawing, and at most one Caption. Use Plot for anything in a plane, Chart for a curve or data, Svg for a structure, a circuit or a mechanism, with every part labelled in the answer's own symbols and placed from the answer's numbers. No controls unless one makes the figure clearer; no text that repeats the answer.`
      : purpose?.value === "mechanism"
        ? `WHAT THIS COMPANION IS FOR (build this and nothing beside it)\nmechanism: ${purpose.does ?? ""}. Draw the physical system the answer describes, its parts labelled in the answer's own names, and give the reader the one thing that changes it. When the answer names stages (strokes, phases, half cycles), a SegmentedControl with one option per stage bound to a $variable; when it turns on a quantity (an angle, a distance, a charge, a speed, a time), a Slider for that quantity over a sensible range, opening on the answer's own value. Use Plot for anything that lives in a plane in real units (a trajectory, a ray, a field direction, a wave drawn as PlotSegments or a Chart of its samples), and Svg for a device or a circuit. Every part that moves or changes takes its position, size or color from the $variable through plain computed statements (stage == "Intake" ? 40 : 90), so each setting visibly differs: what is open or closed, where each part sits, which way things flow or point (arrows), how large a force or field is. Physics must be right: compute positions and magnitudes from the answer's formula, and check one case by hand against a number the answer states. Under the drawing, one line says what happens at the current setting, in the answer's own words. No other text, no table, no second figure.`
        : purpose?.value ? `WHAT THIS COMPANION IS FOR (build this and nothing beside it)\n${purpose.value}: ${purpose.does ?? ""}` : "",
    transcript ? `EARLIER CONVERSATION\n${transcript}` : "",
    `USER ASKED\n${question.slice(0, 4000)}`,
    answer ? `ANSWER BREADBOARD GAVE (your companion goes under it)\n${answer.slice(0, 12000)}` : "",
    sources.length ? `SOURCES\n${sources.slice(0, 12).join("\n")}` : "",
    pictures.length ? `PICTURES (real images you may show with Image)\n${pictures.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

const SEARCH_IMAGE = /\bSearchImage\(\s*"([^"]*)"/g;
const URL_IMAGE = /(?<![\w])Image\(\s*"([^"]*)"/g;
const FIGURE_WORD = /\b(diagram|figure|chart|graph|plot|illustration|schematic|infographic|visuali[sz]ation)s?\b/i;
// LaTeX inside a string that is not the argument of Math(...).
const LATEX = /\\[([]|\\(?:frac|cdot|mathbb|mathrm|sqrt|lVert|rVert|times|vec|hat|le|ge|neq)\b|[A-Za-z]_\{?\d/;
const SHAPE_CALL = /\b(?:Line|Rect|Circle|Ellipse|Path|Polygon|Polyline|PlotLine|PlotSegment|PlotVector|PlotPoint|PlotCircle|PlotCurve)\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;

// SvgText("text", x, y, size?, color?, anchor?) with the position written as plain numbers.
const SVG_TEXT = /\bSvgText\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:,\s*(\d+(?:\.\d+)?))?(?:\s*,\s*"[^"]*")?(?:\s*,\s*"(start|middle|end)")?/g;

/**
 * Labels of a hand-placed drawing that print on top of each other. Seen in
 * the app: "Intake valve", "Spark plug" and "Exhaust valve" all written at the
 * same height above an engine cylinder, unreadable. The review reads the
 * program, not the pixels, so this is measured: each label's box is estimated
 * from its text and size, and overlapping pairs go back to the builder. Only
 * labels placed with plain numbers are measured; a computed position moves.
 */
export function overlappingSvgLabels(program: string): string[] {
  const boxes = [...program.matchAll(SVG_TEXT)].map((match) => {
    const text = match[1];
    const x = Number(match[2]);
    const y = Number(match[3]);
    const size = match[4] ? Number(match[4]) : 12;
    const wide = text.length * size * 0.56;
    const anchor = match[5] ?? "start";
    const left = anchor === "middle" ? x - wide / 2 : anchor === "end" ? x - wide : x;
    return { text, left, right: left + wide, top: y - size * 0.8, bottom: y + size * 0.25 };
  });
  const pairs: string[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      // Touching edges are fine; a real overlap is a few units deep both ways.
      const across = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const down = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (across > 3 && down > 3) pairs.push(`"${a.text}" and "${b.text}"`);
    }
  }
  return pairs.length
    ? [`These SvgText labels print on top of each other: ${pairs.slice(0, 4).join("; ")}. Give each label its own place (stagger the heights, put a label beside its part with a short leader Line, or shorten it) so every one can be read.`]
    : [];
}

/**
 * What the user saw on 2026-11-29 and called worthless: explanations padded
 * with searched web figures (a stock neuron collage, someone else's geometry)
 * next to a "schematic" line that ignored its own inputs, with raw \\(u\\) in
 * the labels. These are the mechanical halves of the view rules; a program
 * that breaks one goes back to the model once and is not shown if it still
 * does.
 */
/**
 * Large shapes filled with the ink colour. In this kit "info" is the ink
 * colour too, so a box the builder fills with "info" for a light tint comes
 * out as a solid dark block and the labels drawn inside it cannot be read
 * (seen in the app: a refrigerator drawn as a black box with "Inside the
 * fridge" black on black).
 */
export function darkFilledShapes(program: string): string[] {
  const number = String.raw`(-?\d+(?:\.\d+)?)`;
  const rect = new RegExp(String.raw`Rect\(\s*` + [number, number, number, number].join(String.raw`\s*,\s*`) + String.raw`\s*,\s*"(ink|info)"`, "g");
  const problems: string[] = [];
  for (const match of program.matchAll(rect)) {
    const [width, height] = [Number(match[3]), Number(match[4])];
    // A marker or a bar may be solid; a region big enough to hold a label may not.
    if (width >= 40 && height >= 24) {
      problems.push(`Rect(${match[1]}, ${match[2]}, ${match[3]}, ${match[4]}, "${match[5]}") is a large shape filled with the ink colour ("info" is ink too): it is a solid dark block and hides the labels inside it. Fill it with "surface" or leave it unfilled with a stroke.`);
    }
  }
  return problems.slice(0, 3);
}

export function viewProblems(program: string, allowedUrls: string[]): string[] {
  const problems: string[] = [];
  problems.push(...overlappingSvgLabels(program));
  problems.push(...darkFilledShapes(program));
  const searches = [...program.matchAll(SEARCH_IMAGE)].map((match) => match[1]);
  const images = [...program.matchAll(URL_IMAGE)].map((match) => match[1]);
  const draws = /\b(?:Svg|Plot)\(/.test(program);
  if (/\bPlot\(/.test(program) && searches.length) {
    problems.push(`This page explains an idea with its own drawing, so it has no searched pictures: remove ${searches.map((query) => `SearchImage("${query}")`).join(", ")} (and any Carousel that held them). Searched figures use other notation and confuse the reader.`);
  }
  for (const query of searches) {
    if (FIGURE_WORD.test(query)) problems.push(`SearchImage("${query}") searches for a figure of an idea. Remove it; draw the idea with Svg from the answer's own symbols instead.`);
  }
  for (const url of images) {
    if (!allowedUrls.includes(url)) problems.push(`Image("${url.slice(0, 80)}") is not one of the PICTURES urls. Use only a listed url, or no Image.`);
  }
  if (images.length > 1) problems.push("Show at most one Image: the one that is exactly what the user asked about.");

  const withoutMath = program.replace(/\bMath\(\s*"(?:[^"\\]|\\.)*"/g, "Math(");
  const latex = [...withoutMath.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]).find((text) => LATEX.test(text));
  if (latex) problems.push(`"${latex.slice(0, 60)}" contains LaTeX, which Title, Text and SvgText show raw. Write it in plain Unicode (w₁, ‖u‖, ℝ³, ·) or put the formula in Math("…").`);

  const rows = program.split(/\r?\n/);
  const state = rows.flatMap((row) => row.match(/^\s*\$(\w+)\s*=/)?.[1] ?? []);
  if (draws && state.length) {
    // Names that move with the controls: the $variables and whatever is computed from them.
    const moving = new Set(state.map((name) => `$${name}`));
    const uses = (text: string) => [...moving].some((name) => new RegExp(`(^|[^\\w$])${name.replace("$", "\\$")}(?![\\w])`).test(text));
    for (let pass = 0; pass < 6; pass += 1) {
      for (const row of rows) {
        const match = row.match(/^\s*([A-Za-z_]\w*)\s*=\s*(.+)$/);
        if (match && !moving.has(match[1]) && uses(match[2])) moving.add(match[1]);
      }
    }
    const shapes = [...program.matchAll(SHAPE_CALL)].map((match) => match[1]);
    if (shapes.length && !shapes.some(uses)) {
      problems.push("The drawing ignores the controls: no Line, Rect, Circle, Path or Polygon takes its position or size from a $variable or a value computed from one. Compute the shapes' coordinates from the values (check one case by hand), or remove the controls.");
    }
  }
  return problems;
}

export const VIEW_REVIEW_PROMPT = `You are checking a companion view before the reader sees it. A wrong or confusing picture is worse than no picture.
Work through the page as the reader will: for every option of each SegmentedControl, Select or Checkbox, and for the default and both ends of each Slider or Input, work out what the page then shows: each label, where each shape sits, each number, each sentence.
It passes only if all of this holds:
- Every label, sign, number and sentence agrees with the ANSWER and with the rest of the page in that same state (a state called "adjacent" must show the adjacent case, a + must sit where the answer puts a +).
- The picture is about what the user asked, in the answer's own symbols, and adds nothing the answer does not talk about. A page that explains an idea has no SearchImage: remove any. A page about concrete things (places, dishes, products) keeps its photos.
- The page continues the answer's own example and numbers. A page that explains the same idea with a different example or different quantities than the answer is CONFUSING, however correct it is: correct it to the answer's example, or class it so.
- For each control, compare two realistic settings. The result, drawing, filtered data or practice feedback must change meaningfully. Treat a repeated input, a cosmetic change, repackaged prose or an unrelated picture as DECORATIVE. Verify the default result, empty and zero inputs, and that Reset actually restores the starting case when present.
- With each control at its lowest and at its highest value, everything drawn is still inside the plot: work out the moving points at both ends and compare them with the plot's range. A point that leaves the plot at one end of a slider makes the page CONFUSING; the fix is a range taken from those extremes.
- When the brief says the user did not ask for a companion, the page cannot be ESSENTIAL, and it is held to this: it shows the specific point this question is about, in this answer's own numbers and symbols, not the general topic. A fixed figure of the topic (one case, nothing to change, no part of it tied to what was asked) is DECORATIVE. A follow-up question about one detail does not need a figure of the whole subject.

${USEFULNESS_RUBRIC}

Reply in two parts. First line: USEFUL: and the one class of the page as the reader will get it, which is after your correction when you write one. Then, on the next line: exactly OK if the page passes the checks above as it is; otherwise the whole corrected program, starting with root = and nothing before it, changing only what is wrong; or, only if no correction can make it right, DROP: and one sentence saying why. A page that is wrong or confusing but can be put right (a wrong label, another example than the answer's, a control that does nothing) is corrected, not rejected: the reader asked for it. A page classed REDUNDANT or DECORATIVE cannot be corrected into usefulness, so for those write only the USEFUL line. If you class a page CONFUSING and do not write the correction yourself, the second line is WHY: and exactly what is wrong (which label, which stage, which number), so it can be rebuilt.`;

export type ViewReview = { program: string; usefulness?: Usefulness } | { dropped: string; usefulness?: Usefulness };

/** What a review reply means: keep the program, use a corrected one, or show no view. */
export function reviewOutcome(reply: string, program: string, pictureUrls: string[], value?: ViewValue): ViewReview {
  const parsed = parseUsefulness(reply.trim());
  // A verdict written as a page (root = Col(…Text("USEFUL: HELPFUL")…)) is
  // still a verdict and never a corrected program.
  const wrapped = parsed.usefulness ? undefined : reply.match(/USEFUL(?:NESS)?\s*:\s*\**\s*([A-Za-z]+)/i)?.[1]?.toUpperCase() as Usefulness | undefined;
  const usefulness = parsed.usefulness ?? (wrapped && USEFULNESS_CLASSES.includes(wrapped) ? wrapped : undefined);
  const rest = parsed.usefulness || !usefulness ? parsed.rest : /\bDROP\b/.test(reply) ? "DROP: the review gave no usable correction" : "OK";
  const graded = usefulness ? { usefulness } : {};
  // Ungraded means unchecked, and an unchecked view is not shown.
  if (!usefulness) return { dropped: "the review gave no usefulness grade" };
  // A view that adds nothing is not shown, however correct it is.
  // The reason a page was found confusing goes back to the builder for one more try.
  const why = usefulness === "CONFUSING" ? rest.match(/WHY\s*:\s*(.+)/i)?.[1]?.trim().slice(0, 400) : undefined;
  if (!shownWhen(usefulness) && why) return { dropped: `not useful: confusing (${why})`, ...graded };
  if (!shownWhen(usefulness)) return { dropped: `not useful: ${usefulness.toLowerCase()}`, ...graded };
  const text = rest.trim();
  if (/^OK\b[.!]?$/i.test(text)) return { program, ...graded };
  const drop = text.match(/^DROP\b[:\s]*(.*)/i);
  if (drop) return { dropped: drop[1].trim().slice(0, 300) || "no reason given", ...graded };
  if (!/^\s*root\s*=/m.test(text)) return { dropped: "the review reply was neither OK nor a program", ...graded };
  const corrected = extractProgram(text);
  // The first program was judged wrong, so an unusable correction leaves nothing to show.
  const problems = [...validateOpenUiProgram(corrected).errors, ...viewProblems(corrected, pictureUrls)];
  const useless = problems.length ? null : viewUselessness(corrected, value);
  if (useless) return { dropped: `not useful: ${useless}`, usefulness: "DECORATIVE" };
  return problems.length === 0 ? { program: corrected, ...graded } : { dropped: `the corrected program was not usable: ${problems[0].slice(0, 200)}`, ...graded };
}

/** What the model is told when its page has one of the shapes that add nothing. */
const USELESS_SHAPES: Record<string, string> = {
  invalid_binding: "Bind each input directly to a declared $variable as its first argument. Set a literal default, a positive slider step and a maximum above the minimum.",
  unused_input: "At least one field never changes a result. Remove it or wire it to a visible calculation, drawing or specific feedback.",
  no_interaction: "This view has no interaction. Give the reader a useful choice that changes the result or drawing, or return NONE.",
  no_effect: "No control changes a computed result. Use the bound $variable in the actual calculation, drawing or feedback. Echoing or formatting an input adds nothing. If no real task needs a control, return NONE.",
  static_drawing: "Connect a visible control to the drawing itself. Compute the marks or series from the bound variable so two realistic settings show different cases.",
  static_text: "The page is only text, cards or a table: it restates the answer above it. Build what the brief says it is for (an input that recomputes, a chart of the answer's numbers, a computed drawing), or it will not be shown.",
  static_sketch: "The drawing is a fixed hand-placed Svg with nothing to change. Use a Plot or Chart computed from values, with a control that moves it, or it will not be shown.",
  text_switcher: "The controls only switch between pieces of the answer's text (tabs, a selector, buttons). That hides the answer instead of adding to it. Give the reader an input that recomputes a result, a chart, or a computed drawing, or it will not be shown.",
};

/**
 * A second look by the model before a view is shown. Live QA (2026-11-29) had
 * a well-formed view whose "adjacent labels" state drew the diagonal case:
 * nothing mechanical catches that, and the reader cannot tell which half to
 * trust. A view whose review could not run, or came back without a grade, is
 * not shown: no view is better than an unchecked one (the user, 2026-11-30:
 * "no visualization or no image is better than a bad one").
 */
/**
 * The reviewer reads openui-lang but does not answer in it. Under the view
 * prompt itself ("your ENTIRE response must be valid openui-lang") the model
 * wrote its verdict as a page, Text("USEFUL: ESSENTIAL") and Text("OK"), and
 * that page was shown as the corrected view (caught by the usefulness eval).
 */
export function reviewSystemPrompt(): string {
  return `You review a companion view before a reader sees it. You reply in the plain-text format the request gives, never as a page. The language reference below is only for reading the program and, when asked, writing a corrected one; where it says the whole response must be openui-lang, that applies to the program you were given, not to your reply.\n\nLANGUAGE REFERENCE\n${viewSystemPrompt()}`;
}

async function reviewView(input: { model: string; brief: string; program: string; pictureUrls: string[]; value?: ViewValue }): Promise<ViewReview> {
  let reply: string;
  try {
    reply = await complete({
      model: input.model,
      timeoutMs: REVIEW_TIMEOUT_MS,
      reasoningEffort: effortFor("BREADBOARD_VIEW_REVIEW_EFFORT", "medium"),
      messages: [
        { role: "system", content: reviewSystemPrompt() },
        { role: "user", content: [input.brief, `PROGRAM TO CHECK\n${input.program}`, VIEW_REVIEW_PROMPT].join("\n\n") },
      ],
    });
  } catch {
    return { dropped: "the review could not run" };
  }
  return reviewOutcome(reply, input.program, input.pictureUrls, input.value);
}

/** What a reader grading a finished companion is told. Shared with the QA judge, so both mean the same thing. */
export function readerGradePrompt(): string {
  return `You grade a companion shown under a chat answer. ${USEFULNESS_RUBRIC}\n\nThe companion is an OpenUI program; read it as the page it renders. The language reference at the end says what each component and function does; trust it over your assumptions.\nReply with two lines. Line 1: USEFUL: <one class>. Line 2: one sentence saying what the reader gains or why they gain nothing.\n\nLANGUAGE REFERENCE (for reading the companion only)\n${viewSystemPrompt()}`;
}

/**
 * A fresh reader grades the finished page: only the question, the answer and
 * the page, none of the builder's or the reviewer's reasoning. Replaying 100
 * real turns showed why this is needed: of the views the review passed, about
 * one in five was still found confusing or decorative by an independent
 * reader, all of them views nobody had asked for, in the hardest material.
 */
/**
 * What the reader is told when their grade alone decides whether an unasked
 * view is shown: the standard the review held such views to. The QA judge is
 * not told this; it grades what a reader would get.
 */
const UNASKED_STANDARD = `THE USER DID NOT ASK FOR A COMPANION. Grade it against that: it earns its place only if it shows the specific point this question is about, in this answer's own numbers and symbols. A fixed figure of the general topic (one case, nothing to change, nothing tied to what was asked) is DECORATIVE, and a page that uses another example or other quantities than the answer is CONFUSING.`;

export async function gradeAsReader(input: { model: string; question: string; answer: string; program: string; unasked?: boolean }): Promise<{ usefulness: Usefulness | undefined; why: string }> {
  const reply = await complete({
    model: input.model,
    timeoutMs: REVIEW_TIMEOUT_MS,
    reasoningEffort: "medium",
    messages: [
      { role: "system", content: readerGradePrompt() },
      { role: "user", content: `${input.unasked ? `${UNASKED_STANDARD}\n\n` : ""}USER ASKED\n${input.question.slice(0, 3000)}\n\nANSWER (shown directly above the companion)\n${input.answer.slice(0, 6000)}\n\nCOMPANION\n${input.program}` },
    ],
  });
  const { usefulness, rest } = parseUsefulness(reply.trim());
  return { usefulness, why: rest.trim().split("\n")[0]?.slice(0, 240) ?? "" };
}

type BuiltView = { program: string; placeAfter?: string; usefulness?: Usefulness };

/** A view nobody asked for is shown only if a second, independent reader also finds it useful. */
async function secondLook(
  view: BuiltView,
  input: { model: string; checkModel?: string; secondOpinion?: { question: string; answer: string } },
): Promise<BuiltView | { dropped: string; usefulness?: Usefulness }> {
  if (!input.secondOpinion) return view;
  let grade: Awaited<ReturnType<typeof gradeAsReader>>;
  try {
    grade = await gradeAsReader({ model: input.checkModel ?? input.model, ...input.secondOpinion, program: view.program });
  } catch {
    // Unchecked is not shown: no view is better than a doubtful one nobody asked for.
    return { dropped: "the second reader could not be asked" };
  }
  if (!grade.usefulness || !shownWhen(grade.usefulness)) {
    return { dropped: `not useful: ${(grade.usefulness ?? "ungraded").toLowerCase()} (second reader: ${grade.why})`, ...(grade.usefulness ? { usefulness: grade.usefulness } : {}) };
  }
  // The more cautious of the two grades is the one recorded.
  return { ...view, usefulness: grade.usefulness === "HELPFUL" ? "HELPFUL" : view.usefulness ?? grade.usefulness };
}

/** Whether an unasked view is checked by the second reader alone. BREADBOARD_VIEW_UNASKED_CHECK=both restores review plus reader. */
function readerOnly(): boolean {
  return process.env.BREADBOARD_VIEW_UNASKED_CHECK?.trim().toLowerCase() !== "both";
}

export async function generateView(input: {
  key: string;
  model: string;
  brief: string;
  pictureUrls: string[];
  /** What the router said the view is for; a quiz may be all choices and text. */
  value?: ViewValue;
  /**
   * For a view nobody asked for: the question and answer, so a second reader
   * can grade the finished page on its own. The view is shown only if that
   * reader also finds it useful.
   */
  secondOpinion?: { question: string; answer: string };
  /**
   * For a view the user asked to see: the question and answer, so one reader
   * can read the draft while the review runs. The review still decides and
   * corrects; the reader only catches a page that is confusing as it stands.
   */
  askedReader?: { question: string; answer: string };
  /**
   * The model that checks the page (review and readers); the builder's own
   * model when not given. A page drawn by a small, fast model and then graded
   * by that same model let wrong drawings through: of five views shown in the
   * app (2026-12-01, fallback model gpt-6-luna), the main model found all five
   * confusing on every read, each for one specific error (a disconnected
   * inductor, a field arrow pointing the wrong way, peaks a wavelength apart).
   */
  checkModel?: string;
  /** Called as each step ends: "built" (a draft exists), "checked" (its review or readers answered). */
  onStep?: (step: "built" | "checked") => void;
  /** True once something else became this answer's companion: the build may finish, but it no longer reports progress. */
  superseded?: () => boolean;
}): Promise<{ program: string; placeAfter?: string; usefulness?: Usefulness } | { dropped: string; usefulness?: Usefulness } | null> {
  const messages: ChatMessage[] = [
    { role: "system", content: viewSystemPrompt() },
    { role: "user", content: input.brief },
  ];
  let placeAfter: string | undefined;
  const checker = input.checkModel ?? input.model;
  // Two tries to get a valid program, and one more when a valid one was
  // reviewed and found confusing: the reviewer's reason goes back to the
  // builder instead of the reader getting nothing (seen in the app: a
  // four-stroke engine drawing was built, called confusing, and thrown away).
  let invalid = 0;
  let rebuilt = false;
  for (;;) {
    const raw = await complete({
      model: input.model,
      timeoutMs: GENERATION_TIMEOUT_MS,
      // Medium keeps a view to ~15 s on a fast model; the user's max effort
      // made the companion arrive long after the answer.
      reasoningEffort: effortFor("BREADBOARD_VIEW_BUILD_EFFORT", VIEW_BUILD_EFFORT),
      messages,
      // The draft is not shown while it is written: it has not been checked
      // yet, and a picture that flashes up wrong and is then replaced is the
      // confusion the review exists to prevent. The placeholder holds its place.
      onDelta: () => { if (!input.superseded?.()) setProgress(input.key, { status: "generating", kind: "view" }); },
    });
    input.onStep?.("built");
    if (/^NONE[.!]?$/i.test(raw.trim())) return { dropped: "not useful: no interaction" };
    const program = extractProgram(raw);
    const parsed = validateOpenUiProgram(program);
    const useless = parsed.errors.length === 0 ? viewUselessness(program, input.value) : null;
    const errors = [...parsed.errors, ...viewProblems(program, input.pictureUrls), ...(useless ? [USELESS_SHAPES[useless]] : [])];
    placeAfter = extractPlacement(raw) ?? placeAfter;
    if (errors.length === 0 && input.secondOpinion && readerOnly()) {
      // A view nobody asked for is checked once, by the independent reader.
      // Timed on real turns (2026-11-30): the build took about 20 s, the
      // review 30 to 40 s and the reader 5 to 10 s, so the review was most of
      // the minute a reader waited. The review's job is to put a wanted view
      // right; an unwanted one only has to be worth showing, which is the
      // reader's question, and a confusing one still gets its one rebuild.
      // Two readers at once, and the more doubtful one decides: a single
      // read let through a page a later reader found confusing (QA,
      // 2026-12-01), and asking twice in parallel costs no extra wait.
      let grade: Awaited<ReturnType<typeof gradeAsReader>>;
      try {
        // One reader is told nobody asked for this; the other reads it plainly,
        // exactly as the QA judge does. With both told the same thing, a fixed
        // sketch that only repeated the text was passed twice in the app while
        // the plain reading called it decorative three times out of three.
        const ask = (unasked: boolean) => gradeAsReader({ model: checker, ...input.secondOpinion!, program, unasked });
        const [one, two] = await Promise.all([ask(true), ask(false)]);
        input.onStep?.("checked");
        const doubt = (read: typeof one) => (read.usefulness ? USEFULNESS_CLASSES.indexOf(read.usefulness) : USEFULNESS_CLASSES.length);
        grade = doubt(two) > doubt(one) ? two : one;
      } catch {
        return { dropped: "the second reader could not be asked" };
      }
      if (grade.usefulness && shownWhen(grade.usefulness)) return { program, placeAfter, usefulness: grade.usefulness };
      if (grade.usefulness !== "CONFUSING" || rebuilt || !grade.why) {
        return { dropped: `not useful: ${(grade.usefulness ?? "ungraded").toLowerCase()} (second reader: ${grade.why})`, ...(grade.usefulness ? { usefulness: grade.usefulness } : {}) };
      }
      rebuilt = true;
      messages.push(
        { role: "assistant", content: raw },
        { role: "user", content: `Someone read this page as the reader will and found it confusing: ${grade.why}\n\nWrite the whole page again with that put right, keeping what was correct. Output only openui-lang.` },
      );
      continue;
    }
    if (errors.length === 0) {
      // An asked-for view is read by one independent reader while the review
      // runs, so it adds no wait. The review alone let a confusing page
      // through twice in QA (2026-12-01: a chart with unlabeled negative bars).
      const alongside = input.askedReader && !input.secondOpinion
        ? gradeAsReader({ model: checker, ...input.askedReader, program }).catch(() => null)
        : null;
      let reviewed = await reviewView({ model: checker, brief: input.brief, program, pictureUrls: input.pictureUrls, value: input.value });
      input.onStep?.("checked");
      // A page the review rewrote has been read by nobody: the dipole drawing
      // shown in the app with its field arrow pointing the wrong way was such
      // a rewrite. One reader reads it before it is shown.
      if ("program" in reviewed && input.askedReader && !input.secondOpinion && reviewed.program !== program) {
        const read = await gradeAsReader({ model: checker, ...input.askedReader, program: reviewed.program }).catch(() => null);
        input.onStep?.("checked");
        if (read?.usefulness === "CONFUSING") reviewed = { dropped: `not useful: confusing (reader of the corrected page: ${read.why})`, usefulness: "CONFUSING" };
      }
      if ("program" in reviewed && alongside && reviewed.program === program) {
        // The review kept the draft as it was: the reader's objection, if any, stands.
        const read = await alongside;
        if (read?.usefulness === "CONFUSING") {
          if (rebuilt || !read.why) return { dropped: `not useful: confusing (reader: ${read.why})`, usefulness: "CONFUSING" };
          rebuilt = true;
          messages.push(
            { role: "assistant", content: raw },
            { role: "user", content: `Someone read this page as the reader will and found it confusing: ${read.why}\n\nWrite the whole page again with that put right, keeping what was correct. Output only openui-lang.` },
          );
          continue;
        }
      }
      if ("program" in reviewed) return secondLook({ ...reviewed, placeAfter }, input);
      if (reviewed.usefulness !== "CONFUSING" || rebuilt) return reviewed;
      rebuilt = true;
      const reason = reviewed.dropped.replace(/^not useful: confusing[ (]*/i, "").replace(/\)$/, "") || "it does not match the answer";
      messages.push(
        { role: "assistant", content: raw },
        { role: "user", content: `Someone checked this page before the reader sees it and found it wrong or confusing: ${reason}.\n\nWrite the whole page again with that put right, keeping what was correct. Output only openui-lang.` },
      );
      continue;
    }
    invalid += 1;
    // The renderer silently drops invalid nodes. Losing a control or its
    // output can turn a valid-looking partial page into a dead interaction.
    if (invalid >= 2) return useless ? { dropped: `not useful: ${useless}` } : null;
    messages.push(
      { role: "assistant", content: raw },
      { role: "user", content: `The program has problems:\n- ${errors.join("\n- ")}\n\nWrite the whole corrected program. Output only openui-lang.` },
    );
  }
}

async function generateGadget(input: {
  model: string;
  signal: AbortSignal;
  brief: string;
}): Promise<unknown | null> {
  const [{ gadgetHostApiReference }, { gadgetBindingCatalog }, { validateGadgetPackage }] = await Promise.all([
    import("../hermes/gadget-runtime.ts"),
    import("../hermes/gadget-bindings.ts"),
    import("../hermes/gadget-validator.ts"),
  ]);
  const messages: ChatMessage[] = [
    { role: "system", content: gadgetPrompt(gadgetHostApiReference(), JSON.stringify(gadgetBindingCatalog())) },
    { role: "user", content: input.brief },
  ];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    input.signal.throwIfAborted();
    const raw = await complete({ model: input.model, timeoutMs: GENERATION_TIMEOUT_MS, messages, signal: input.signal });
    let errors: string[];
    try {
      const candidate = extractJson(raw);
      const { validation, value } = validateGadgetPackage(candidate);
      if (validation.valid && value) return value;
      errors = validation.errors;
    } catch (error) {
      errors = [`The output is not one valid JSON object (${error instanceof Error ? error.message : "parse error"}).`];
    }
    messages.push(
      { role: "assistant", content: raw },
      { role: "user", content: `The gadget was rejected:\n- ${errors.slice(0, 12).join("\n- ")}\n\nOutput the whole corrected JSON object only.` },
    );
  }
  return null;
}

const delay = (ms: number) => new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

async function runForMessage(conversationId: number, clientMessageId: string, waitMs: number, signal: AbortSignal): Promise<{
  runId: string;
  runtimeSessionId: number;
} | null> {
  // A gadget built from the question can be ready before the agent's run is
  // dispatched; the run is what owns the artifact, so wait for it briefly.
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (signal.aborted) return null;
    const row = db.prepare(`
      SELECT r.id AS run_id, s.id AS session_id
      FROM hermes_runs r JOIN hermes_runtime_sessions s ON s.id = r.runtime_session_id
      WHERE s.conversation_id = ? AND json_valid(r.dispatch_json)
        AND json_extract(r.dispatch_json, '$.clientMessageId') = ?
      ORDER BY r.started_at DESC LIMIT 1
    `).get(conversationId, clientMessageId) as { run_id: string; session_id: number } | undefined;
    if (row) return { runId: row.run_id, runtimeSessionId: row.session_id };
    if (Date.now() >= deadline) return null;
    await delay(1000);
  }
}

async function publishGeneratedGadget(input: {
  conversation: ConversationRow;
  signal: AbortSignal;
  messageId: number;
  clientMessageId: string;
  pkg: unknown;
}): Promise<string | null> {
  const run = await runForMessage(input.conversation.id, input.clientMessageId, 120_000, input.signal);
  if (!run) return null;
  const [{ getRuntimeSessionById, runtimeExternalSessionId }, { publishGadget }, { renderArtifact }] = await Promise.all([
    import("../hermes/runtime-store.ts"),
    import("../hermes/gadget-service.ts"),
    import("../hermes/artifact-store.ts"),
  ]);
  const session = getRuntimeSessionById(run.runtimeSessionId);
  const hermesSessionId = session ? runtimeExternalSessionId(session) : null;
  if (!session || !hermesSessionId || input.signal.aborted) return null;
  const { artifact } = publishGadget({
    userId: input.conversation.user_id,
    runtimeSessionId: session.id,
    hermesSessionId,
    conversationId: input.conversation.id,
    clusterId: input.conversation.surface === "garden_chat" ? input.conversation.default_garden_id : null,
    runId: run.runId,
    assistantMessageId: input.messageId,
    surface: input.conversation.surface as "dashboard_terminal" | "garden_chat",
    package: input.pkg,
  });
  // Publishing stores the source as a draft; rendering validates it and makes
  // it ready. Without this the gadget never mounts its frame.
  const rendered = await renderArtifact({ artifact, runId: run.runId, assistantMessageId: input.messageId });
  await trustPrivateStorage(rendered.id);
  return rendered.status === "ready" ? rendered.id : null;
}

/**
 * A generated gadget saving to its own private, undoable store is what makes
 * it usable (ticking a habit saves it). Those two action kinds are marked
 * auto-approvable by the binding itself; everything else still asks.
 */
async function trustPrivateStorage(artifactId: string): Promise<void> {
  const { setAutoApprovalRule } = await import("../hermes/gadget-store.ts");
  setAutoApprovalRule({ artifactId, actionKindTag: "storage.set", actionKindLabel: "Save gadget data", enabled: true });
  setAutoApprovalRule({ artifactId, actionKindTag: "storage.delete", actionKindLabel: "Delete gadget data", enabled: true });
}

/** Finish a gadget that was published but never rendered (an earlier build did that). */
export async function ensureGadgetRendered(artifactId: string): Promise<void> {
  const { renderArtifact, getArtifactById } = await import("../hermes/artifact-store.ts");
  const row = getArtifactById(artifactId);
  if (!row || row.kind !== "gadget" || row.status !== "draft") return;
  await renderArtifact({ artifact: row, runId: row.originating_run_id, assistantMessageId: row.originating_message_id });
  await trustPrivateStorage(row.id);
}

interface Job {
  stop: AbortController;
  messageId?: number;
  done?: Promise<void>;
  answered: boolean;
  resolveAnswer: () => void;
  answer: Promise<void>;
}

const jobs = (holder as typeof holder & { __bbInteractiveJobs?: Map<string, Job> }).__bbInteractiveJobs ??= new Map<string, Job>();
let generating = 0;
const generationWaiters: Array<() => void> = [];

async function withGenerationSlot<T>(work: () => Promise<T>): Promise<T> {
  // Two generations at most, so a burst of chats cannot crowd the model.
  if (generating >= 2) await new Promise<void>((resolve) => generationWaiters.push(resolve));
  generating += 1;
  try {
    return await work();
  } finally {
    generating -= 1;
    generationWaiters.shift()?.();
  }
}

function newJob(answered: boolean): Job {
  let resolveAnswer = () => {};
  const answer = new Promise<void>((resolve) => { resolveAnswer = resolve; });
  if (answered) resolveAnswer();
  return { answered, resolveAnswer, answer, stop: new AbortController() };
}

async function waitForAnswer(job: Job): Promise<boolean> {
  if (job.answered) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 15 * 60_000);
    timer.unref?.();
  });
  try {
    return await Promise.race([job.answer.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function messageRow(conversationId: number, clientMessageId: string) {
  return db.prepare(`
    SELECT id, content, status, metadata, sources, order_index FROM conversation_message_reads
    WHERE conversation_id = ? AND client_message_id = ? AND role = 'assistant'
  `).get(conversationId, clientMessageId) as {
    id: number; content: string; status: string; metadata: string | null; sources: string | null; order_index: number;
  } | undefined;
}

/**
 * A retry or recovery turn replaces the attempt it follows, and the chat shows
 * the companion of the newest answer only. So the companion already built for
 * the attempt moves forward with it instead of being rebuilt or lost.
 */
function inheritCompanion(
  conversationId: number,
  clientMessageId: string,
  message: { id: number; order_index: number },
): Omit<InteractiveProgress, "updatedAt"> | null {
  // Only attempts at the same request: stop at the person's own message. A
  // recovery after a widget-less failure otherwise walked past it and showed
  // the previous question's widget under the new one (2026-12-16, a motor
  // neuron tracker under "list every nerve ending").
  const request = db.prepare(`
    SELECT MAX(order_index) AS order_index FROM conversation_message_reads
    WHERE conversation_id = ? AND role = 'user' AND order_index < ?
      AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.internalAgentContinuation'), 0) <> 1
      AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.goalContinuation'), 0) <> 1
      AND json_type(CASE WHEN json_valid(metadata) THEN metadata END, '$.chatCoordination') IS NULL
  `).get(conversationId, message.order_index) as { order_index: number | null } | undefined;
  const earlier = db.prepare(`
    SELECT metadata FROM conversation_message_reads
    WHERE conversation_id = ? AND role = 'assistant' AND order_index < ? AND order_index > ?
    ORDER BY order_index DESC LIMIT 8
  `).all(conversationId, message.order_index, request?.order_index ?? -1) as Array<{ metadata: string | null }>;
  for (const row of earlier) {
    let metadata: Record<string, unknown> = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch { continue; }
    const stored = metadata.interactiveAnswer as Partial<InteractiveProgress> | undefined;
    if (stored?.status !== "ready" || !stored.kind) continue;
    const progress: Omit<InteractiveProgress, "updatedAt"> = {
      status: "ready",
      kind: stored.kind,
      ...(stored.artifactId ? { artifactId: stored.artifactId } : {}),
      ...(stored.resourceId ? { resourceId: stored.resourceId } : {}),
      reason: "inherited",
    };
    const resource = stored.resourceId
      ? normalizeGenerativeUiResources(metadata.uiResources).find((item) => item.id === stored.resourceId)
      : undefined;
    try {
      if (resource) attachResource(message.id, resource, storedStatus(progress));
      else patchMetadata(message.id, { interactiveAnswer: storedStatus(progress) });
    } catch {
      // The live record below still carries it for this session.
    }
    setProgress(progressKey(conversationId, clientMessageId), progress);
    return progress;
  }
  return null;
}

function storedStatus(progress: Omit<InteractiveProgress, "updatedAt">): Record<string, unknown> {
  return {
    status: progress.status,
    ...(progress.kind ? { kind: progress.kind } : {}),
    ...(progress.reason ? { reason: progress.reason } : {}),
    ...(progress.resourceId ? { resourceId: progress.resourceId } : {}),
    ...(progress.artifactId ? { artifactId: progress.artifactId } : {}),
    ...(progress.usefulness ? { usefulness: progress.usefulness } : {}),
    ...(progress.timings && Object.keys(progress.timings).length ? { timings: progress.timings } : {}),
  };
}

/**
 * The model that checks a companion before it is shown: the one the user
 * answers with (their main model), which is the strongest they have chosen.
 * Companions are built with the fallback model, as background work is; the
 * check is where a wrong drawing has to be caught. BREADBOARD_VIEW_CHECK_MODEL
 * names another model, or "same" to check with the builder's model.
 */
export function checkModelForUser(userId: number, buildModel: string): string {
  const override = process.env.BREADBOARD_VIEW_CHECK_MODEL?.trim();
  if (override) return override.toLowerCase() === "same" ? buildModel : override;
  try {
    return normalizeAssistantModelId(getHermesUserSettings(userId).defaultModel) ?? buildModel;
  } catch {
    return buildModel;
  }
}

/**
 * Which model writes a view: the user's main model, for every view (the
 * user's choice, 2026-12-01). The fallback model was tried for views of
 * numbers and for drawings: its drawings were rejected by the check, and its
 * view of a learning-rate what-if came out invalid twice in the app, so in
 * both cases the reader got nothing. `asked` and `value` stay in the
 * signature for the QA scripts; BREADBOARD_VIEW_BUILD_MODEL=fallback restores
 * the fallback for views of numbers.
 */
export function builderFor(value: ViewValue | undefined, asked: boolean, fallback: string, main: string): string {
  if (process.env.BREADBOARD_VIEW_BUILD_MODEL?.trim().toLowerCase() !== "fallback") return main;
  return asked || value === "mechanism" || value === "figure" ? main : fallback;
}

async function runJob(conversationId: number, clientMessageId: string, job: Job): Promise<void> {
  const { signal } = job.stop;
  const key = progressKey(conversationId, clientMessageId);
  const conversation = db.prepare(`
    SELECT id, public_id, user_id, surface, default_garden_id, hook_id FROM conversations WHERE id = ?
  `).get(conversationId) as ConversationRow | undefined;
  const first = messageRow(conversationId, clientMessageId);
  // When the answer was there to work from, and when each later step ended.
  let answerReadyAt = 0;
  const timings: Record<string, number> = {};
  const mark = (step: string) => {
    if (!answerReadyAt) return;
    let name = step;
    for (let n = 2; name in timings; n += 1) name = `${step}_${n}`;
    timings[name] = Math.round((Date.now() - answerReadyAt) / 100) / 10;
  };
  const finish = (status: InteractiveStatus, extra: Partial<InteractiveProgress> = {}) => {
    if (signal.aborted) return;
    setProgress(key, { status, ...extra });
    if (!first) return;
    try {
      patchMetadata(first.id, { interactiveAnswer: storedStatus({ status, ...extra, timings }) });
    } catch {
      // The progress record still answers the chat for this session.
    }
  };
  if (!conversation || !first) return finish("none", { reason: "missing" });
  const model = selectedModelForUser(conversation.user_id) || DEFAULT_MODEL;
  const checkModel = checkModelForUser(conversation.user_id, model);
  const { question, transcript } = conversationContext(conversationId, first.order_index);

  const recent = recentCompanionBefore(conversationId, first.order_index);
  // The decision is made by the user's main model. It is a small call, and the
  // small fallback model made it badly: asked three times each, it gave "none"
  // for a learning-rate what-if and for refraction every time and found a
  // portrait of a named person once in three, where the main model chose the
  // view or the photo all nine times (2026-12-01).
  const decide = (answer?: string) => decideCompanion({
    model: checkModel, signal, question, transcript, answer, recentView: recent.view, recentPhotos: recent.photos,
    // Figure subjects are only worth keeping when there are documents to find them in.
    gardens: Boolean(process.env.QUARTZ_CONTENT_PATH) && gardensInScope(conversation, `${question}\n${answer ?? ""}`).length > 0,
  });

  let decision: CompanionDecision;
  // Whether the router has read the answer yet (it names photos from it).
  let sawAnswer = job.answered;
  // A turn whose question rules a view out can still earn photos, which need
  // the answer's names anyway: it is routed once, after the answer.
  const early = job.answered ? null : deferCompanion(question, !transcript.trim());
  // A ready picture in the text needs neither a model call nor a scan of
  // the Garden. Warm the figure index only for speculative work.
  if (!early && !job.answered) {
    void gardenSearchFor(conversation, `${question}\n${transcript}`)?.().catch(() => []);
  }
  if (early) {
    decision = { kind: "none", reason: early };
  } else {
    try {
      decision = await decide(job.answered ? first.content : undefined);
    } catch {
      return finish("none", { reason: "router_failed" });
    }
  }
  // Not `!job.answered`: an answer saved while the question-only look was still
  // in flight has not been read by the router either, and skipping the second
  // look then dropped the companion of every quickly answered turn.
  if (signal.aborted) return;
  if (decision.kind === "none" && !sawAnswer) {
    // A vague question ("what is this? I don't get it") often turns out to be
    // visual once the answer exists, so look once more when it does. The
    // status leaves "routing" so the main agent's turn is not held up for it.
    setProgress(key, { status: "waiting" });
    const answered = await waitForAnswer(job);
    if (signal.aborted) return;
    const message = answered ? messageRow(conversationId, clientMessageId) : undefined;
    if (!message || message.status !== "complete") {
      return finish("none", { reason: answered ? "answer_failed" : "answer_never_finished" });
    }
    const gate = interactiveGate(question, message.content);
    if (!gate.ok) return finish("none", { reason: gate.reason ?? "not_helpful" });
    if (agentVisualFor(message.id)) return finish("none", { reason: "agent_visual" });
    if (normalizeGenerativeUiResources(readMetadata(message.id).uiResources).length) {
      return finish("none", { reason: "answer_has_cards" });
    }
    try {
      decision = await decide(message.content);
      sawAnswer = true;
    } catch {
      return finish("none", { reason: "router_failed" });
    }
    // Too late to build a gadget alongside the answer.
    if (decision.kind === "gadget") decision = { kind: "none", reason: "gadget_late" };
  }
  if (decision.kind === "none") return finish("none", { reason: decision.reason ?? "not_helpful" });

  if (decision.kind === "gadget") {
    // A tool the user keeps does not depend on the answer's wording, so it is
    // built alongside the answer instead of after it.
    setProgress(key, { status: "generating", kind: "gadget" });
    try {
      const answer = job.answered ? messageRow(conversationId, clientMessageId)?.content ?? "" : "";
      const pkg = await withGenerationSlot(() => generateGadget({ model, signal, brief: briefFor(transcript, question, answer, []) }));
      const artifactId = pkg && !signal.aborted ? await publishGeneratedGadget({ conversation, signal, messageId: first.id, clientMessageId, pkg }) : null;
      if (artifactId) return finish("ready", { kind: "gadget", artifactId });
    } catch (error) {
      if (signal.aborted) return;
      console.error("[interactive-answers] gadget failed", error);
    }
    if (signal.aborted) return;
    decision = { kind: "view", value: "explore", does: "use the tool the user asked for" };
  }

  // Views and photo strips are made from the answer's facts, so they wait for it.
  let kind: InteractiveKind = decision.kind === "photos" ? "photos" : "view";
  // Only announce a requested view to the main agent before the text lands.
  // Once generation starts, the chat shows progress for every kind.
  const announce = kind === "view" && asksToSee(question);
  if (!job.answered) setProgress(key, announce ? { status: "waiting", kind } : { status: "waiting" });
  const answered = await waitForAnswer(job);
  if (signal.aborted) return;
  if (!answered) return finish("none", { reason: "answer_never_finished" });
  answerReadyAt = Date.now();
  const message = messageRow(conversationId, clientMessageId);
  if (!message || message.status !== "complete") return finish("none", { reason: "answer_failed" });
  // The agent already drew this answer's picture with its own in-chat
  // visualizer: a second view under it would only repeat it.
  if (agentVisualFor(message.id)) return finish("none", { reason: "agent_visual" });
  if (hasChatPlot(message.content)) return finish("none", { reason: "inline_plot" });
  // The answer already carries its own cards (products, a playlist, search
  // results): they are its companion. A photo strip of the same products
  // under three product cards was one more thing to scroll past.
  if (normalizeGenerativeUiResources(readMetadata(message.id).uiResources).length) {
    return finish("none", { reason: "answer_has_cards" });
  }
  // Both the photo route and an automatic view's document fallback can pick
  // the exact image the agent already embedded. Leave the original in place.
  const shownImages = answerImageUrls(message.content);
  if (shownImages.size && (decision.kind === "photos" || !announce)) {
    return finish("none", { reason: "answer_has_images" });
  }
  const imageContext = `${question}\n${message.content}\n${message.sources ?? ""}\n${transcript}`;
  const attach = (program: string, placeAfter: string | undefined, extra: Partial<InteractiveProgress> = {}) => {
    const resource: OpenUiAnswerResource = {
      schemaVersion: 1,
      kind: "openui-answer",
      renderer: "openui-answer",
      id: `openui:gen-${message.id}`,
      title: programTitle(program, question.slice(0, 80)),
      createdAt: new Date().toISOString(),
      actions: [],
      data: { program, ...(placeAfter ? { placeAfter } : {}) },
    };
    mark("shown");
    attachResource(message.id, resource, storedStatus({ status: "ready", kind, resourceId: resource.id, ...extra, timings }));
    setProgress(key, { status: "ready", kind, resourceId: resource.id, ...extra });
  };

  // A figure drawn because no existing picture was found.
  let drawnFallback = false;
  if (decision.kind === "photos") {
    setProgress(key, { status: "generating", kind: "photos" });
    try {
      // Subjects chosen from the question alone are checked against the answer;
      // the router names them from the answer itself once it can read it.
      let subjects = decision;
      if (!sawAnswer) {
        // Having read the answer, the router may find nothing worth a picture after all.
        const again = await decide(message.content);
        subjects = again.kind === "photos" ? again : { kind: "none" };
        mark("decided");
      }
      const names = photoNames(subjects.photos ?? [], question, message.content);
      const figures = subjects.figures ?? [];
      if (!names.length && !figures.length) return finish("none", { reason: "no_photo_subjects" });
      const candidates = await findPhotos({
        names, figures,
        gardenSearch: gardenSearchFor(conversation, imageContext),
        webSearch: photoSearchFor(conversation),
      });
      mark("pictures_found");
      const found = candidates.length ? await relevantPhotos(model, question, message.content, candidates) : [];
      mark("pictures_picked");
      if (found.length) {
        // Pictures sit under the opening paragraph, where the reader meets the subject.
        attach(photosProgram(found), firstParagraphAnchor(message.content));
        return;
      }
      // No existing picture shows it. When the subject is something a
      // textbook draws, one drawn figure can still help, and it goes through
      // the same review as any view: shown only if it is judged useful.
      const wantsDrawing = asksToSee(question) || saysConfused(question) || /\blook(?:s)? like\b/i.test(question);
      if (names.length || !figures.length || !wantsDrawing) return finish("none", { reason: candidates.length ? "photos_not_relevant" : "no_photos_found" });
      decision = { kind: "view", value: "figure", does: `see this drawn: ${figures.join("; ")}` };
      kind = "view";
      drawnFallback = true;
    } catch (error) {
      console.error("[interactive-answers] photos failed", error);
      return finish("none", { reason: "photos_failed" });
    }
  }

  // The reader's own documents come first. When a view was not asked for and
  // a figure in the Gardens in scope shows the same thing, that figure is the
  // companion: it is theirs, in their course's notation, and it is there at
  // once. Only when nothing matches is the view drawn.
  //
  // Finding candidate figures takes a fraction of a second (the Garden's
  // figures are indexed); choosing among them is a model call of several
  // seconds. So the choice runs while the view is being built instead of
  // before it: measured in the app, waiting for it first added about ten
  // seconds to every view on a subject the documents merely mention.
  let documentFigure: Promise<PhotoCandidate[]> | null = null;
  if (decision.kind === "view" && !drawnFallback && !announce && (decision.figures ?? []).length) {
    try {
      const subjects = figureSubjects(decision.figures ?? [], question, message.content);
      const gardenSearch = gardenSearchFor(conversation, imageContext);
      if (subjects.length && gardenSearch) {
        const candidates = await findPhotos({ names: [], figures: subjects, gardenSearch });
        mark("figures_found");
        if (candidates.length) {
          documentFigure = relevantPhotos(model, question, message.content, candidates)
            .then((found) => { mark("figures_picked"); return found; }, () => []);
        }
      }
    } catch (error) {
      console.error("[interactive-answers] document figure lookup failed", error);
    }
  }

  let sources: string[] = [];
  try {
    const parsed = message.sources ? JSON.parse(message.sources) : [];
    if (Array.isArray(parsed)) sources = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    // Sources are a nicety for the brief, never a reason to stop.
  }
  setProgress(key, { status: "generating", kind: "view" });
  try {
    const pictures = picturesFor(question, transcript, message.content, sources, shownImages);
    const brief = briefFor(transcript, question, message.content, sources, decision, pictures);
    const pictureUrls = pictures.map((line) => line.split(" — ")[0]);
    mark("build_started");
    let figureChosen = false;
    const building = withGenerationSlot(() => generateView({
      key, model: builderFor(decision.value, asksToSee(question), model, checkModel), checkModel, brief, pictureUrls, value: decision.value, onStep: mark, superseded: () => figureChosen,
      ...(asksToSee(question) ? { askedReader: { question, answer: message.content } } : { secondOpinion: { question, answer: message.content } }),
    }));
    if (documentFigure) {
      // The choice among the documents' figures is back long before the view:
      // when one fits, it is the companion and the view is not shown.
      const found = await documentFigure;
      if (found.length) {
        figureChosen = true;
        building.catch(() => undefined);
        kind = "photos";
        attach(photosProgram(found), firstParagraphAnchor(message.content));
        return;
      }
    }
    const generated = await building;
    if (!generated) return finish("failed", { kind: "view", reason: "invalid_program" });
    // Found wrong beyond repair, or correct but adding nothing: the answer stands on its own.
    if ("dropped" in generated) {
      return finish("none", {
        reason: generated.dropped.startsWith("not useful") ? "not_useful" : "review_dropped",
        ...(generated.usefulness ? { usefulness: generated.usefulness } : {}),
      });
    }
    // Only a paragraph that really is in the answer, and not its last one:
    // after the last paragraph is where the view goes anyway.
    attach(generated.program, paragraphAnchor(message.content, generated.placeAfter), generated.usefulness ? { usefulness: generated.usefulness } : {});
  } catch (error) {
    console.error("[interactive-answers] view failed", error);
    finish("failed", { kind: "view", reason: "generation_failed" });
  }
}

/** What the answer just before this one carries: a generated view, or a strip of pictures. */
function recentCompanionBefore(conversationId: number, orderIndex: number): { view: boolean; photos: boolean } {
  try {
    const row = db.prepare(`
      SELECT metadata FROM conversation_message_reads
      WHERE conversation_id = ? AND role = 'assistant' AND order_index < ?
      ORDER BY order_index DESC LIMIT 1
    `).get(conversationId, orderIndex) as { metadata: string | null } | undefined;
    const stored = (row?.metadata ? JSON.parse(row.metadata) : {})?.interactiveAnswer;
    const ready = stored?.status === "ready";
    return { view: ready && stored?.kind === "view", photos: ready && stored?.kind === "photos" };
  } catch {
    return { view: false, photos: false };
  }
}

/**
 * The model's pick of the found pictures that actually show what the question
 * is about (PHOTO_SELECT_PROMPT). Matching words got a picture this far; a
 * figure of the same word from another course, or a web image that shares a
 * name, is what this removes. When the check cannot run, only Wikipedia's own
 * picture of a named thing is trusted.
 */
export async function relevantPhotos(model: string, question: string, answer: string, candidates: PhotoCandidate[]): Promise<PhotoCandidate[]> {
  if (!needsRelevanceCheck(candidates)) return candidates.slice(0, 6);
  try {
    const reply = await complete({
      model,
      timeoutMs: ROUTER_TIMEOUT_MS,
      reasoningEffort: "low",
      messages: [
        { role: "system", content: PHOTO_SELECT_PROMPT },
        { role: "user", content: photoSelectionBrief(question, answer, candidates) },
      ],
    });
    return selectedPhotos(reply, candidates);
  } catch {
    return candidates.filter((candidate) => candidate.from === "wikipedia").slice(0, 6);
  }
}

const GARDEN_LINK = /\/gardens?\/([a-z0-9][a-z0-9-]{0,80})(?=[/?#)\s"']|$)/gi;
const GARDEN_ASSET = /\/([a-z0-9][a-z0-9-]{0,80})\/assets\//gi;

/**
 * The Gardens whose documents may illustrate this turn: the Garden the chat
 * is in, and Gardens the answer or its sources link to, limited to ones this
 * user can read. Not every Garden the user has: a figure from another course
 * that happens to share a word is the wrong picture, and reading all of them
 * takes a minute.
 */
export function gardensInScope(conversation: ConversationRow, text: string): Array<{ slug: string; name: string }> {
  try {
    const readable = db.prepare(`
      SELECT c.id, c.slug, c.name FROM clusters c
      WHERE c.user_id = ?
         OR (c.visibility = 'organization' AND c.organization_id IN (SELECT organization_id FROM organization_members WHERE user_id = ?))
    `).all(conversation.user_id, conversation.user_id) as Array<{ id: number; slug: string; name: string }>;
    const linked = new Set([...text.matchAll(GARDEN_LINK), ...text.matchAll(GARDEN_ASSET)]
      .sort((a, b) => a.index - b.index).map((match) => match[1].toLowerCase()));
    const priority = [...linked];
    return readable
      .filter((garden) => garden.id === conversation.default_garden_id || linked.has(garden.slug.toLowerCase()))
      .sort((a, b) => Number(b.id === conversation.default_garden_id) - Number(a.id === conversation.default_garden_id)
        || priority.indexOf(a.slug.toLowerCase()) - priority.indexOf(b.slug.toLowerCase()))
      .slice(0, 3)
      .map(({ slug, name }) => ({ slug, name }));
  } catch {
    return [];
  }
}

/** Figure search over the Gardens in scope, in the shape findPhotos reads. Undefined when none is in scope. */
function gardenSearchFor(conversation: ConversationRow, text: string): GardenSearch | undefined {
  const contentPath = process.env.QUARTZ_CONTENT_PATH;
  const gardens = contentPath ? gardensInScope(conversation, text) : [];
  if (!contentPath || !gardens.length) return undefined;
  return gardenFigureSearch(contentPath, gardens);
}

/**
 * Every figure of the given Gardens' documents, from each Garden's saved
 * figure index (garden-figure-index.ts). Exported for the usefulness eval.
 */
export function gardenFigureSearch(contentPath: string, gardens: Array<{ slug: string; name: string }>): GardenSearch {
  return async () => (await Promise.all(gardens.map(async (garden) => {
    try {
      // The index is shared by everyone who can read the Garden; its name is this reader's.
      return (await gardenFigures({ contentPath, garden })).map((figure) => ({ ...figure, gardenName: garden.name }));
    } catch {
      return [] as GardenFigure[];
    }
  }))).flat();
}

/** Breadboard's web image search for this conversation, in the shape findPhotos reads. */
function photoSearchFor(conversation: ConversationRow): PhotoSearch {
  return async (query) => {
    const { searchImages } = await import("../hermes/image-search-service.ts");
    const result = await searchImages(
      { query, count: 4, safe: "medium" },
      { scope: { userId: conversation.user_id, gardenId: null, conversationId: conversation.public_id } },
    );
    return result.display.items;
  };
}

function eligibleConversation(conversationId: number): boolean {
  const conversation = db.prepare(`
    SELECT id, user_id, surface, hook_id FROM conversations WHERE id = ?
  `).get(conversationId) as { id: number; user_id: number; surface: string; hook_id: string | null } | undefined;
  if (!conversation || conversation.hook_id) return false;
  if (!["dashboard_terminal", "garden_chat"].includes(conversation.surface)) return false;
  return interactiveAnswersEnabled(conversation.user_id);
}

function start(conversationId: number, clientMessageId: string, messageId?: number): Promise<void> {
  const key = progressKey(conversationId, clientMessageId);
  const job = newJob(messageId !== undefined);
  job.messageId = messageId;
  jobs.set(key, job);
  setProgress(key, { status: "routing" });
  job.done = runJob(conversationId, clientMessageId, job)
    .catch((error) => {
      if (job.stop.signal.aborted) return;
      console.error("[interactive-answers] job failed", error);
      const failed = { status: "failed", reason: "job_failed" } as const;
      setProgress(key, failed);
      if (job.messageId && db.open) patchMetadata(job.messageId, { interactiveAnswer: failed });
    })
    .finally(() => { if (jobs.get(key) === job) jobs.delete(key); });
  return job.done;
}

/** A failed or stopped turn must not occupy a waiting slot until timeout.
 * Keep already published companions available to a retry. */
export function stopInteractiveAnswer(input: { conversationId: number; clientMessageId: string }): void {
  const key = progressKey(input.conversationId, input.clientMessageId);
  const job = jobs.get(key);
  if (!job || job.answered || !db.open || state.progress.get(key)?.status === "ready") return;
  const message = messageRow(input.conversationId, input.clientMessageId);
  if (!message || (message.status !== "failed" && message.status !== "aborted")) return;
  job.stop.abort();
  job.resolveAnswer();
  jobs.delete(key);
  const status = { status: "none", reason: "answer_failed" } as const;
  setProgress(key, status);
  patchMetadata(message.id, { interactiveAnswer: status });
}

/**
 * Called when a turn is reserved, before the agent answers. Routing from the
 * question means a gadget can be built while the answer is written, and the
 * chat knows what is coming before the answer ends.
 */
export function beginInteractiveAnswer(input: { conversationId: number; clientMessageId: string }): void {
  const key = progressKey(input.conversationId, input.clientMessageId);
  if (jobs.has(key) || state.progress.has(key)) return;
  // A skipped turn is recorded as such, so the chat stops asking at once.
  const skip = (reason: string) => setProgress(key, { status: "none", reason });
  if (input.clientMessageId.startsWith("goal:")) return skip("goal_turn");
  if (!eligibleConversation(input.conversationId)) return skip("not_eligible");
  const message = messageRow(input.conversationId, input.clientMessageId);
  if (!message) return;
  // The asynchronous reservation import can land after Stop or the final save.
  if (message.status === "aborted" || message.status === "failed") return skip("answer_failed");
  // A retry or hand-back repeats a question that already has its companion;
  // building another would put a second tracker under the same request.
  let metadata: Record<string, unknown> = {};
  try { metadata = message.metadata ? JSON.parse(message.metadata) : {}; } catch { /* treat as empty */ }
  if (metadata.internalAgentContinuation || metadata.goalContinuation || metadata.deliveryChannel) {
    if (inheritCompanion(input.conversationId, input.clientMessageId, message)) return;
    return skip("continuation");
  }
  if (message.status === "complete") return; // scheduleInteractiveAnswer owns the saved answer.
  const { question } = conversationContext(input.conversationId, message.order_index);
  const gate = questionGate(question);
  if (!gate.ok) return skip(gate.reason ?? "gate");
  if (jobs.size >= MAX_JOBS) return skip("busy");
  void start(input.conversationId, input.clientMessageId);
}

/**
 * What the companion for a turn turned out to be, for the main agent's
 * instruction. Routing starts at reservation, which is well before the
 * instruction is assembled, so this is usually already known; otherwise it
 * waits at most `waitMs` and answers null rather than slow the turn down.
 */
export async function companionKindForTurn(
  conversationId: number,
  clientMessageId: string,
  waitMs = 1_500,
): Promise<"gadget" | "view" | null> {
  const key = progressKey(conversationId, clientMessageId);
  const began = Date.now();
  const deadline = began + waitMs;
  for (;;) {
    const progress = state.progress.get(key);
    // A photo strip needs nothing from the main agent, so it is not announced to it.
    if (progress?.kind) return progress.kind === "photos" ? null : progress.kind;
    if (progress && progress.status !== "routing") return null;
    // Routing is started from the reservation through a dynamic import, so
    // the record can lag a moment; a turn that never gets one is not waited on.
    if (!progress && !jobs.has(key) && Date.now() - began > 300) return null;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The note that keeps the main agent from building the same gadget twice. */
export const COMPANION_GADGET_NOTE =
  "A working interactive gadget for this request is already being built and will appear directly under your reply. " +
  "Do not build another gadget, interactive visualizer, or HTML artifact for it. Answer in text: briefly say what the gadget lets the user do, and add anything useful it doesn't cover.";

/**
 * Called once an answer is saved. A job begun with the question continues with
 * the answer; otherwise (a turn reserved elsewhere) the whole flow runs now.
 */
export async function scheduleInteractiveAnswer(input: { conversationId: number; clientMessageId: string }): Promise<void> {
  const key = progressKey(input.conversationId, input.clientMessageId);
  const job = jobs.get(key);
  const message = messageRow(input.conversationId, input.clientMessageId);
  let progress = state.progress.get(key);
  // The attempt a retry replaced may have finished its companion meanwhile.
  if (!job && progress?.reason === "continuation" && message) {
    progress = inheritCompanion(input.conversationId, input.clientMessageId, message) ? state.progress.get(key) : progress;
  }
  if (job || progress) {
    if (job) {
      job.messageId = message?.id;
      job.answered = true;
      job.resolveAnswer();
    }
    // The final save replaced the metadata; keep what is already known.
    if (message && progress) {
      try { patchMetadata(message.id, { interactiveAnswer: storedStatus(progress) }); } catch { /* live record covers it */ }
    }
    return job?.done;
  }
  if (!message || message.status !== "complete") return;
  let metadata: Record<string, unknown> = {};
  try { metadata = message.metadata ? JSON.parse(message.metadata) : {}; } catch { /* treat as empty */ }
  const stored = metadata.interactiveAnswer as { scheduling?: boolean } | undefined;
  if (stored && !stored.scheduling) return;
  const skip = (reason: string) => {
    const status = { status: "none", reason } as const;
    setProgress(key, status);
    if (stored?.scheduling) patchMetadata(message.id, { interactiveAnswer: status });
  };
  if (input.clientMessageId.startsWith("goal:") || !eligibleConversation(input.conversationId) ||
      metadata.goalContinuation || metadata.internalAgentContinuation || metadata.deliveryChannel) return skip("not_eligible");
  if (normalizeGenerativeUiResources(metadata.uiResources).length) return skip("answer_has_cards");
  if (agentVisualFor(message.id)) return skip("agent_visual");
  const { question } = conversationContext(input.conversationId, message.order_index);
  const gate = interactiveGate(question, message.content);
  if (!gate.ok) return skip(gate.reason ?? "gate");
  if (jobs.size >= MAX_JOBS) return skip("busy");
  return start(input.conversationId, input.clientMessageId, message.id);
}
