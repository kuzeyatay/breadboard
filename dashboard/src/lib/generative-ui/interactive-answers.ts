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
import {
  DIAGRAM_IN_CHAT_SKILL,
  INTERACTIVE_VISUALIZER_IN_CHAT_SKILL,
  INTERACTIVE_VISUALIZER_SKILL,
} from "../hermes/interactive-visualizer-skills.ts";
import { DEFAULT_MODEL } from "../ai-models.ts";
import { localChatmockBaseUrl, normalizeChatmockBaseUrl } from "../chatmock-server.ts";
import { selectedModelForUser } from "../selected-model.ts";
import { getHermesUserSettings } from "../hermes/runtime-store.ts";
import { OPENUI_SYSTEM_PROMPT } from "../openui/generated/system-prompt.ts";
import { extractJson, extractPlacement, extractProgram, interactiveGate, openUiProgramRenders, paragraphAnchor, programTitle, questionGate, validateOpenUiProgram } from "./openui-program.ts";
import {
  normalizeGenerativeUiResources,
  type GenerativeUiResource,
  type OpenUiAnswerResource,
} from "./contracts.ts";

export type InteractiveKind = "view" | "gadget";
export type InteractiveStatus = "routing" | "waiting" | "generating" | "ready" | "none" | "failed";

export interface InteractiveProgress {
  status: InteractiveStatus;
  kind?: InteractiveKind;
  /** The program streamed so far (views only). */
  partial?: string;
  resourceId?: string;
  artifactId?: string;
  reason?: string;
  updatedAt: number;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  client_message_id: string | null;
  content: string;
  status: string;
  metadata: string | null;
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
const GENERATION_TIMEOUT_MS = 150_000;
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
  state.progress.set(key, { ...next, updatedAt: Date.now() });
  const cutoff = Date.now() - PROGRESS_TTL_MS;
  for (const [entry, value] of state.progress) if (value.updatedAt < cutoff) state.progress.delete(entry);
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
    const response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}` },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        stream: Boolean(input.onDelta),
        ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}),
      }),
      signal: controller.signal,
    });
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

const ROUTER_PROMPT = `You decide whether a chat turn gets an interactive companion next to the answer. Reply with exactly one word: NONE, VIEW or GADGET.

GADGET — the user wants a small tool to keep and come back to, that remembers what they enter between visits or works with their saved Breadboard notes or memory: a tracker, a habit or workout log, a budget they fill in over time, a study deck that saves progress, a checklist they will reuse. Asking to make or build such a tool is a strong signal.
VIEW — a self-contained interactive page built from the answer adds something text cannot: numbers to adjust (calculators, loans, conversions, scaling a recipe), options to compare side by side, data worth a chart, a plan to tick through, steps with drawings, a quiz or practice, a timeline, a small game. Also a concept with spatial or numeric structure that the user is trying to understand — a margin or distance, a boundary, a function or curve, a geometric idea, a probability, a process with moving parts — where points to drag or a slider to move makes it click. A user saying they don't get it, asking "what is this", or asking to see or visualize it is a strong signal. An answer that says "picture", "imagine", "think of it as" or describes a number line, axis, graph or shape is a strong signal.
NONE — conversation, short facts, opinions, prose advice, programming or code help, writing or editing text, summaries, emotional topics, error messages, or anything text covers fully.

Choose NONE when the companion would only repeat the text.`;

const VIEW_ADDENDUM = `

## Breadboard companion views
You are building the interactive companion for an answer Breadboard already gave as text. The text stays directly above your page, so do not restate it: build what text cannot do — inputs that recompute, charts, side-by-side comparisons, steps to tick, a quiz, a game.
- Use only facts, figures, names and places from the conversation and the answer. Never invent prices, statistics, ratings, URLs or coordinates. When a needed number is missing, make it an input with a sensible default the user can change.
- Use MapView only with coordinates stated in the conversation; otherwise leave the map out.
- No Query or Mutation statements and no tool calls: the page must work entirely from its own $variables.
- Keep it compact and fast: one clear Title, at most about 60 statements.
- When the answer describes something to picture (a box or region in a space, a number line, points, a curve, a layout, a mechanism), draw it: an Svg whose shapes are sized and placed from the same values the controls change, so the picture moves with them, or a Chart for a curve or trend. Numbers alone do not show the picture the answer talks about.
- Show the real thing the explanation goes with, beside the controls rather than instead of them:
  - Every page that explains something gets at least one picture.
  - When the brief lists PICTURES, use the most fitting one with Image("<that exact url>", "<what it shows>", 1.78, "lg", "contain") and a short caption under it, such as a frame of the video the user is asking about. Never use any other URL.
  - For a place, dish, product, animal, person, artwork or device, use SearchImage("<the exact thing in 2 to 4 words>").
  - For a concept from a field (math, physics, biology, engineering, machine learning, …), add one reference figure with SearchImage("<concept> diagram", 1.5, "lg", "contain"). The word diagram finds a drawing rather than a photo. Put the figure next to, not in place of, the Svg you draw yourself.
- Values computed from a control are plain statements: \`share = $amount / 12\`, never \`$share = …\`. A $variable holds only what a control changes, with a literal default.
- The page is shown inside the answer, right after the paragraph it illustrates. First write one line \`PLACE AFTER: "<the first eight words of that paragraph, copied exactly>"\`, then the program starting with root = . Output nothing else.`;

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
      SET metadata = json_patch(COALESCE((SELECT metadata FROM conversation_message_reads WHERE id = conversation_messages.id), '{}'), ?)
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

async function route(model: string, question: string, transcript: string, answer?: string): Promise<"none" | InteractiveKind> {
  // A one-word decision needs no thinking budget: low effort halves the wait.
  // One retry, because a router that times out while the main agent holds the
  // model would otherwise drop the companion (recorded as router_failed).
  const ask = () => complete({
    model,
    timeoutMs: ROUTER_TIMEOUT_MS,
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
    raw = await ask();
  }
  // The first word decides; a router that answers in prose is not a VIEW
  // just because the word "view" appears somewhere in it.
  const word = raw.trim().toUpperCase().match(/^\W*(NONE|VIEW|GADGET)\b/)?.[1]
    ?? (raw.trim().length <= 12 ? raw.trim().toUpperCase().match(/\b(NONE|VIEW|GADGET)\b/)?.[1] : undefined);
  return word === "VIEW" ? "view" : word === "GADGET" ? "gadget" : "none";
}

const YOUTUBE_ID = /(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^\s)]*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/g;
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\((https:\/\/[^\s)]+)\)/g;
const IMAGE_URL = /^https:\/\/\S+\.(?:png|jpe?g|webp|gif)(?:\?\S*)?$/i;

/**
 * Real pictures the conversation already points at, for the view to show
 * beside its explanation: a frame of a video the user linked, images in the
 * answer, image sources. The model may use only these URLs (or searched ones),
 * so a picture is never invented.
 */
export function picturesFor(question: string, transcript: string, answer: string, sources: string[]): string[] {
  const pictures: string[] = [];
  const add = (url: string, label: string) => {
    if (pictures.length < 6 && !pictures.some((line) => line.startsWith(`${url} `))) pictures.push(`${url} — ${label}`);
  };
  for (const [text, whose] of [[question, "the video the user is asking about"], [transcript, "a video from earlier in the chat"], [answer, "a video the answer cites"]] as const) {
    for (const match of text.matchAll(YOUTUBE_ID)) add(`https://i.ytimg.com/vi/${match[1]}/hqdefault.jpg`, `a frame of ${whose}`);
  }
  for (const text of [answer, transcript]) {
    for (const match of text.matchAll(MARKDOWN_IMAGE)) add(match[2], match[1].trim() || "an image from the conversation");
  }
  for (const source of sources) if (IMAGE_URL.test(source.trim())) add(source.trim(), "an image source the answer used");
  return pictures;
}

function briefFor(transcript: string, question: string, answer: string, sources: string[]): string {
  const pictures = picturesFor(question, transcript, answer, sources);
  return [
    transcript ? `EARLIER CONVERSATION\n${transcript}` : "",
    `USER ASKED\n${question.slice(0, 4000)}`,
    answer ? `ANSWER BREADBOARD GAVE (your companion goes under it)\n${answer.slice(0, 12000)}` : "",
    sources.length ? `SOURCES\n${sources.slice(0, 12).join("\n")}` : "",
    pictures.length ? `PICTURES (real images you may show with Image)\n${pictures.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

async function generateView(input: {
  key: string;
  model: string;
  brief: string;
}): Promise<{ program: string; placeAfter?: string } | null> {
  const messages: ChatMessage[] = [
    { role: "system", content: OPENUI_SYSTEM_PROMPT + VIEW_ADDENDUM },
    { role: "user", content: input.brief },
  ];
  let last = "";
  let placeAfter: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await complete({
      model: input.model,
      timeoutMs: GENERATION_TIMEOUT_MS,
      // Medium keeps a view to ~15 s on a fast model; the user's max effort
      // made the companion arrive long after the answer.
      reasoningEffort: "medium",
      messages,
      onDelta: (text) => setProgress(input.key, { status: "generating", kind: "view", partial: extractProgram(text) }),
    });
    const program = extractProgram(raw);
    const check = validateOpenUiProgram(program);
    if (check.ok) return { program, placeAfter: extractPlacement(raw) };
    last = program;
    placeAfter = extractPlacement(raw) ?? placeAfter;
    messages.push(
      { role: "assistant", content: raw },
      { role: "user", content: `The program has problems:\n- ${check.errors.join("\n- ")}\n\nWrite the whole corrected program. Output only openui-lang.` },
    );
  }
  // A program that still parses to a root renders; its bad nodes are dropped.
  return last && openUiProgramRenders(last) ? { program: last, placeAfter } : null;
}

async function generateGadget(input: {
  model: string;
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
    const raw = await complete({ model: input.model, timeoutMs: GENERATION_TIMEOUT_MS, messages });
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

async function runForMessage(conversationId: number, clientMessageId: string, waitMs: number): Promise<{
  runId: string;
  runtimeSessionId: number;
} | null> {
  // A gadget built from the question can be ready before the agent's run is
  // dispatched; the run is what owns the artifact, so wait for it briefly.
  const deadline = Date.now() + waitMs;
  for (;;) {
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
  messageId: number;
  clientMessageId: string;
  pkg: unknown;
}): Promise<string | null> {
  const run = await runForMessage(input.conversation.id, input.clientMessageId, 120_000);
  if (!run) return null;
  const [{ getRuntimeSessionById, runtimeExternalSessionId }, { publishGadget }, { renderArtifact }] = await Promise.all([
    import("../hermes/runtime-store.ts"),
    import("../hermes/gadget-service.ts"),
    import("../hermes/artifact-store.ts"),
  ]);
  const session = getRuntimeSessionById(run.runtimeSessionId);
  const hermesSessionId = session ? runtimeExternalSessionId(session) : null;
  if (!session || !hermesSessionId) return null;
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
  return { answered, resolveAnswer, answer };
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
  const earlier = db.prepare(`
    SELECT metadata FROM conversation_message_reads
    WHERE conversation_id = ? AND role = 'assistant' AND order_index < ?
    ORDER BY order_index DESC LIMIT 8
  `).all(conversationId, message.order_index) as Array<{ metadata: string | null }>;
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
  };
}

async function runJob(conversationId: number, clientMessageId: string, job: Job): Promise<void> {
  const key = progressKey(conversationId, clientMessageId);
  const conversation = db.prepare(`
    SELECT id, public_id, user_id, surface, default_garden_id, hook_id FROM conversations WHERE id = ?
  `).get(conversationId) as ConversationRow | undefined;
  const first = messageRow(conversationId, clientMessageId);
  const finish = (status: InteractiveStatus, extra: Partial<InteractiveProgress> = {}) => {
    setProgress(key, { status, ...extra });
    if (!first) return;
    try {
      patchMetadata(first.id, { interactiveAnswer: storedStatus({ status, ...extra }) });
    } catch {
      // The progress record still answers the chat for this session.
    }
  };
  if (!conversation || !first) return finish("none", { reason: "missing" });
  const model = selectedModelForUser(conversation.user_id) || DEFAULT_MODEL;
  const { question, transcript } = conversationContext(conversationId, first.order_index);

  let kind: "none" | InteractiveKind;
  try {
    kind = await route(model, question, transcript, job.answered ? first.content : undefined);
  } catch {
    return finish("none", { reason: "router_failed" });
  }
  if (kind === "none" && !job.answered) {
    // A vague question ("what is this? I don't get it") often turns out to be
    // visual once the answer exists — so look once more when it does. The
    // status leaves "routing" so the main agent's turn is not held up for it.
    setProgress(key, { status: "waiting" });
    const answered = await Promise.race([job.answer.then(() => true), delay(15 * 60_000).then(() => false)]);
    const message = answered ? messageRow(conversationId, clientMessageId) : undefined;
    if (!message || message.status !== "complete" || !interactiveGate(question, message.content).ok) {
      return finish("none", { reason: "not_helpful" });
    }
    try {
      kind = await route(model, question, transcript, message.content);
    } catch {
      return finish("none", { reason: "router_failed" });
    }
    // Too late to build a gadget alongside the answer; a view fits after it.
    if (kind === "gadget") kind = "view";
  }
  if (kind === "none") return finish("none", { reason: "not_helpful" });

  if (kind === "gadget") {
    // A tool the user keeps does not depend on the answer's wording, so it is
    // built alongside the answer instead of after it.
    setProgress(key, { status: "generating", kind: "gadget" });
    try {
      const answer = job.answered ? messageRow(conversationId, clientMessageId)?.content ?? "" : "";
      const pkg = await withGenerationSlot(() => generateGadget({ model, brief: briefFor(transcript, question, answer, []) }));
      const artifactId = pkg ? await publishGeneratedGadget({ conversation, messageId: first.id, clientMessageId, pkg }) : null;
      if (artifactId) return finish("ready", { kind: "gadget", artifactId });
    } catch (error) {
      console.error("[interactive-answers] gadget failed", error);
    }
    kind = "view";
  }

  // A view is drawn from the answer's facts, so it waits for the answer.
  if (!job.answered) setProgress(key, { status: "waiting", kind: "view" });
  const answered = await Promise.race([job.answer.then(() => true), delay(15 * 60_000).then(() => false)]);
  if (!answered) return finish("none", { reason: "answer_never_finished" });
  const message = messageRow(conversationId, clientMessageId);
  if (!message || message.status !== "complete") return finish("none", { reason: "answer_failed" });
  // The agent already drew this answer's picture with its own in-chat
  // visualizer: a second view under it would only repeat it.
  if (agentVisualFor(message.id)) return finish("none", { reason: "agent_visual" });
  let sources: string[] = [];
  try {
    const parsed = message.sources ? JSON.parse(message.sources) : [];
    if (Array.isArray(parsed)) sources = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    // Sources are a nicety for the brief, never a reason to stop.
  }
  setProgress(key, { status: "generating", kind: "view", partial: "" });
  try {
    const brief = briefFor(transcript, question, message.content, sources);
    const generated = await withGenerationSlot(() => generateView({ key, model, brief }));
    if (!generated) return finish("failed", { kind: "view", reason: "invalid_program" });
    const { program } = generated;
    // Only a paragraph that really is in the answer, and not its last one:
    // after the last paragraph is where the view goes anyway.
    const placeAfter = paragraphAnchor(message.content, generated.placeAfter);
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
    attachResource(message.id, resource, { status: "ready", kind: "view", resourceId: resource.id });
    setProgress(key, { status: "ready", kind: "view", resourceId: resource.id });
  } catch (error) {
    console.error("[interactive-answers] view failed", error);
    finish("failed", { kind: "view", reason: "generation_failed" });
  }
}

function eligibleConversation(conversationId: number): boolean {
  const conversation = db.prepare(`
    SELECT id, user_id, surface, hook_id FROM conversations WHERE id = ?
  `).get(conversationId) as { id: number; user_id: number; surface: string; hook_id: string | null } | undefined;
  if (!conversation || conversation.hook_id) return false;
  if (!["dashboard_terminal", "garden_chat"].includes(conversation.surface)) return false;
  return interactiveAnswersEnabled(conversation.user_id);
}

function start(conversationId: number, clientMessageId: string, answered: boolean): void {
  const key = progressKey(conversationId, clientMessageId);
  const job = newJob(answered);
  jobs.set(key, job);
  setProgress(key, { status: "routing" });
  void runJob(conversationId, clientMessageId, job)
    .catch((error) => console.error("[interactive-answers] job failed", error))
    .finally(() => { if (jobs.get(key) === job) jobs.delete(key); });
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
  // A retry or hand-back repeats a question that already has its companion;
  // building another would put a second tracker under the same request.
  let metadata: Record<string, unknown> = {};
  try { metadata = message.metadata ? JSON.parse(message.metadata) : {}; } catch { /* treat as empty */ }
  if (metadata.internalAgentContinuation || metadata.goalContinuation || metadata.deliveryChannel) {
    if (inheritCompanion(input.conversationId, input.clientMessageId, message)) return;
    return skip("continuation");
  }
  const { question } = conversationContext(input.conversationId, message.order_index);
  const gate = questionGate(question);
  if (!gate.ok) return skip(gate.reason ?? "gate");
  if (jobs.size >= MAX_JOBS) return skip("busy");
  start(input.conversationId, input.clientMessageId, false);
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
    if (progress?.kind) return progress.kind;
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
export function scheduleInteractiveAnswer(input: { conversationId: number; clientMessageId: string }): void {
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
      job.answered = true;
      job.resolveAnswer();
    }
    // The final save replaced the metadata; keep what is already known.
    if (message && progress) {
      try { patchMetadata(message.id, { interactiveAnswer: storedStatus(progress) }); } catch { /* live record covers it */ }
    }
    return;
  }
  if (!message || message.status !== "complete") return;
  if (input.clientMessageId.startsWith("goal:")) return;
  if (!eligibleConversation(input.conversationId)) return;
  let metadata: Record<string, unknown> = {};
  try { metadata = message.metadata ? JSON.parse(message.metadata) : {}; } catch { /* treat as empty */ }
  if (metadata.interactiveAnswer || metadata.goalContinuation || metadata.internalAgentContinuation || metadata.deliveryChannel) return;
  if (normalizeGenerativeUiResources(metadata.uiResources).some((item) => item.kind === "openui-answer")) return;
  const { question } = conversationContext(input.conversationId, message.order_index);
  if (!interactiveGate(question, message.content).ok) return;
  if (jobs.size >= MAX_JOBS) return;
  start(input.conversationId, input.clientMessageId, true);
}
