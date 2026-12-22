// The engine's connections to the real app: where signals come from, which
// models answer, how a subject is researched and how a message leaves.
//
// The cheap questions go to the background model the owner selected in
// Settings (`selectedModelForUser`), never to a model named in code. Research
// is a real agent turn on their main model, unattended and without standing
// approval, so looking into something can never change anything on the PC.

import { wakeAgentRuntime } from "../agent-runtime/wake.ts";
import { NO_MODEL_SENTINEL } from "../ai-models.ts";
import { createReadStream } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

import { describeRepository, repositoryRecentCommits } from "../code-index/repository-digest.ts";
import { getMemoryProfile } from "../conversations/memory-profile.ts";
import { standingDurableMemories } from "../conversations/memory.ts";
import {
  appendConversationAssistantMessage,
  createConversation,
  deleteConversation,
  getConversationMessageByClientId,
} from "../conversations/store.ts";
import { startConversationTurn } from "../conversations/turn-service.ts";
import db from "../db.ts";
import { startSessionEventPump, waitForSessionEventPump } from "../hermes/event-stream.ts";
import { requireEnabled } from "../hermes/route-core.ts";
import { getRuntimeRun } from "../hermes/run-store.ts";
import { getHermesUserSettings } from "../hermes/runtime-store.ts";
import { resolveConversationRuntime } from "../hermes/session-service.ts";
import { readUsageUsedPercent } from "../hermes/usage-limit-meter.ts";
import { usageLimitProvider } from "../hermes/usage-limit-wait.ts";
import { sendOwnerText } from "../hermes/messaging-service.ts";
import { BREADBOARD_USE_SKILL } from "../hermes/breadboard-use-intent.ts";
import { executeBreadboardAction } from "../hermes/breadboard-use.ts";
import { isExcluded } from "../recall/policy.ts";
import { getRecallSettings } from "../recall/settings.ts";
import { connectionReader, readRecommendationEvidence } from "../recommendations/sources.ts";
import type { RecommendationSource } from "../recommendations/types.ts";
import { dashboardDataDir } from "../runtime-paths.ts";
import { readUsageSlice, type UsageSlice } from "../screen-time/model.ts";
import { getScreenTimeSettings } from "../screen-time/store.ts";
import { selectedModelForUser } from "../selected-model.ts";
import { telegramFeatureEnabled } from "../telegram/config.ts";
import { whatsAppFeatureEnabled } from "../whatsapp/config.ts";
import { primaryPhoneTarget } from "../messaging/primary-target.ts";
import { ownerEventMessageId } from "../messaging/event-id.ts";
import { ensurePrimaryConversation } from "../conversations/primary.ts";
import { getTelegramStore } from "../telegram/instance.ts";
import { hasBotToken } from "../telegram/credentials.ts";
import { writeForOwner } from "../telegram/owner-thread.ts";
import { checkOwnerMessage } from "../telegram/voice-writer.ts";
import type { InitiativeDeps, Signal } from "./engine.ts";
import { EXTRA_SOURCES, localDay, ownerChatSql, sourceEnabled, sourcesRestricted, type InitiativeSource } from "./gate.ts";
import { connectedFinding, connectedLeads, connectedWriterInput, connectedWriterSystem, connectedMorning,
  CONNECTED_MORNING } from "./connected-opportunities.ts";
import { readConnectedWork } from "./connected-work.ts";
import { gardenDrafts } from "./connected-context.ts";
import { enabledTools, possibleToolTopic, toolIdea } from "./connected-tools.ts";
import { ownerMorningActivity, todayAgenda } from "./morning.ts";
import { agenda } from "../calendar/agent-query.ts";
import { getCalendarStore } from "../calendar/instance.ts";
import { editedFinding, readerInput, READER_SYSTEM } from "./reader.ts";
import {
  clockTime,
  dailyRhythm,
  PLACES_LOOKBACK_DAYS,
  renderPlaces,
  summarizePlaces,
  type DailyRhythm,
  type WorkPlace,
} from "./places.ts";
import {
  askBackgroundJson,
  briefPrompt,
  JUDGE_SYSTEM,
  judgeUserContent,
  initiativeMessageNote,
  parseBrief,
  parseJudge,
  parseResearch,
  parseScout,
  researchPrompt,
  sourceInstructions,
  SCOUT_SYSTEM,
  scoutUserContent,
} from "./minds.ts";
import { getInitiativeStore } from "./instance.ts";
import { recentRecallSignals } from "./recall.ts";
import { initiativeSignals, routineFailureSignal } from "./opportunities.ts";
import { retryingModelFetch } from "./model-request.ts";
import { DISCOVERY_PLANNER, researchDiscovery, publicDiscoveryTools } from "./discovery.ts";
import { offerSuggestionCall } from "./calls.ts";

export { getInitiativeStore };

/** Which owner switch governs each kind of evidence. */
const SOURCE_OF: Record<RecommendationSource, InitiativeSource> = {
  gmail: "mail",
  outlook: "mail",
  calendar: "calendar",
  recall: "recall",
  "screen-time": "recall",
  garden: "projects",
  chat: "chats",
  task: "tasks",
  memory: "memory",
  schedule: "tasks",
  hook: "tasks",
  connection: "projects",
};

function initiativeChannel(userId: number): "telegram" | "whatsapp" | null {
  if (telegramFeatureEnabled() && hasBotToken() && primaryPhoneTarget(userId, "telegram")) return "telegram";
  if (whatsAppFeatureEnabled() && primaryPhoneTarget(userId, "whatsapp")) return "whatsapp";
  return null;
}

/**
 * Whether the owner typed something lately. A routine firing, a goal
 * continuing or Breadboard's own research is a "user" row too, and counting
 * those kept it silent all day while nobody was there.
 */
function ownerActive(userId: number, minutes: number): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE c.user_id = ? AND m.role = 'user' AND m.created_at > datetime('now', ?)
       AND c.temporary = 0 AND c.scheduled_chat_job_id IS NULL AND c.hook_id IS NULL
       AND ${ownerChatSql()}
     LIMIT 1
  `).get(userId, `-${minutes} minutes`));
}

/** The owner's places, from screen time. */
async function readWorkPlaces(userId: number, now = Date.now()): Promise<WorkPlace[]> {
  return summarizePlaces(await readUsageSlices(userId, now), { now });
}

/** A quick arrival check needs only this morning and the preceding night. */
export async function readRhythm(userId: number, now = Date.now(), days = PLACES_LOOKBACK_DAYS, usage?: UsageSlice[]): Promise<DailyRhythm | null> {
  const { sources } = getInitiativeStore().settings(userId);
  const since = now - days * 86_400_000;
  const slices = sources.recall === false ? [] : usage ?? await readUsageSlices(userId, now, since).catch(() => []);
  const ownerActivity = sources.chats === false ? [] : ownerMorningActivity(db, userId, since);
  return slices.length || ownerActivity.length ? dailyRhythm(slices, { now, days, ownerActivity }) : null;
}

/** Screen time for the lookback window, honouring its switch and exclusions. */
async function readUsageSlices(userId: number, now = Date.now(), since = now - PLACES_LOOKBACK_DAYS * 86_400_000): Promise<UsageSlice[]> {
  const settings = await getScreenTimeSettings(userId);
  if (!settings.enabled || !settings.useForSuggestions) return [];
  const recall = getRecallSettings(userId);
  if (!recall.agentAccess) return [];
  const excluded = [...settings.excluded, ...recall.excludedWindows];
  const directory = path.join(dashboardDataDir(), "screen-time", String(userId));
  const slices: UsageSlice[] = [];
  // Files are named by UTC date.
  for (let day = Math.floor(since / 86_400_000) * 86_400_000; day <= now; day += 86_400_000) {
    const file = path.join(directory, `${new Date(day).toISOString().slice(0, 10)}.jsonl`);
    if (!fs.existsSync(file)) continue;
    const stream = createReadStream(file, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line || line.length > 12_000) continue;
        let slice: UsageSlice | null;
        try {
          slice = readUsageSlice(JSON.parse(line));
        } catch {
          continue;
        }
        if (!slice || slice.end < since) continue;
        if (
          isExcluded({ appName: slice.app, windowName: slice.title }, excluded) ||
          isExcluded({ appName: slice.process, windowName: slice.title }, excluded)
        ) continue;
        slices.push(slice);
      }
    } catch { /* A file being written is read again next pass. */ } finally {
      lines.close();
      stream.destroy();
    }
  }
  // Reading several days can take long enough for an exclusion or access
  // setting to change. Apply the same boundary as screen-time suggestions.
  const latest = getRecallSettings(userId);
  if (!latest.agentAccess || JSON.stringify(latest.excludedWindows) !== JSON.stringify(recall.excludedWindows) ||
      JSON.stringify(await getScreenTimeSettings(userId)) !== JSON.stringify(settings)) return [];
  return slices;
}

/** The routines the owner set up: standing commitments, in their own words. */
function ownerRoutines(userId: number, recentFailuresOnly = false): Array<{
  id: number;
  title: string;
  prompt: string;
  schedule: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}> {
  try {
    return (db.prepare(`
      SELECT id, title, prompt, cron_expression, last_run_at, last_status, last_error
        FROM scheduled_chat_jobs
       WHERE user_id = ? AND enabled = 1
         AND (? = 0 OR (last_status = 'failed'
          AND (lease_expires_at IS NULL OR datetime(lease_expires_at) <= datetime('now'))
          AND (missed_due_at IS NULL OR datetime(next_run_at) > datetime(missed_due_at, '+1 day'))
          AND datetime(last_run_at) BETWEEN datetime('now', '-3 days') AND datetime('now')))
       ORDER BY last_run_at DESC, id DESC LIMIT 12
    `).all(userId, Number(recentFailuresOnly)) as Array<Record<string, unknown>>).map((row) => ({
      id: Number(row.id),
      title: String(row.title ?? ""),
      prompt: String(row.prompt ?? ""),
      schedule: String(row.cron_expression ?? ""),
      lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
      lastStatus: row.last_status ? String(row.last_status) : null,
      lastError: row.last_error ? String(row.last_error) : null,
    }));
  } catch {
    return [];
  }
}

/**
 * What they have actually been doing in Breadboard lately: each recent chat
 * with its Garden and the last few things they typed in it. The first message
 * alone said "explain this" for a whole afternoon of studying.
 */
function recentWork(userId: number, days = 7): string[] {
  try {
    const chats = db.prepare(`
      SELECT c.id AS id, c.title AS title, c.surface AS surface, g.name AS garden,
             MAX(m.created_at) AS last_at, COUNT(*) AS typed
        FROM conversations c
        JOIN conversation_messages m ON m.conversation_id = c.id
        LEFT JOIN clusters g ON g.id = c.default_garden_id
       WHERE c.user_id = ? AND c.temporary = 0 AND c.scheduled_chat_job_id IS NULL
         AND c.buzz_room_id IS NULL AND c.hook_id IS NULL
         AND (c.default_garden_id IS NULL OR (g.user_id = c.user_id AND COALESCE(g.memory_scope, '') <> 'garden_only'))
         AND m.role = 'user' AND m.created_at > datetime('now', ?)
         AND ${ownerChatSql()}
       GROUP BY c.id
       ORDER BY last_at DESC
       LIMIT 14
    `).all(userId, `-${days} days`) as Array<{
      id: number; title: string | null; surface: string; garden: string | null; last_at: string; typed: number;
    }>;
    const lastTyped = db.prepare(`
      SELECT m.content, date(m.created_at, 'localtime') AS day FROM conversation_messages m
        JOIN conversations c ON c.id=m.conversation_id
       WHERE m.conversation_id = ? AND m.role = 'user' AND ${ownerChatSql()}
         AND m.created_at > datetime('now', ?)
       ORDER BY m.order_index DESC LIMIT 3
    `);
    return chats.map((chat) => {
      const said = (lastTyped.all(chat.id, `-${days} days`) as Array<{ content: string | null; day: string }>)
        .flatMap(row => {
          const text = String(row.content ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
          return text ? [`${row.day} "${text}"`] : [];
        })
        .reverse();
      const where = chat.garden ? ` in the Garden "${chat.garden}"` : "";
      return `- "${(chat.title ?? "Untitled").slice(0, 90)}"${where}, ${chat.typed} messages: ${said.join(" / ")}`;
    });
  } catch {
    return [];
  }
}

async function allowanceUsedPercent(userId: number): Promise<number | null> {
  const settings = getHermesUserSettings(userId);
  const providers = new Set(
    [settings.defaultModel, settings.fallbackModel]
      .filter((model) => model && model !== NO_MODEL_SENTINEL)
      .map((model) => usageLimitProvider(model).id),
  );
  const readings = await Promise.all([...providers].map((provider) => readUsageUsedPercent(provider)));
  const known = readings.filter((reading): reading is number => reading !== null);
  return known.length ? Math.max(...known) : null;
}

async function signals(userId: number, settings: { sources: Partial<Record<InitiativeSource, boolean>> }): Promise<Signal[]> {
  const allowed = (source: InitiativeSource) => settings.sources[source] !== false;
  let evidence: Awaited<ReturnType<typeof readRecommendationEvidence>> = [];
  try {
    // The full thread reader replaces snippets and keeps private messages
    // separate from public research and generic scouting.
    const sources = sourceEnabled(settings.sources, "mailFiles") ? { ...settings.sources, mail:false } : settings.sources;
    evidence = await readRecommendationEvidence(userId, {}, { recall: allowed("recall"), initiative: true, sources });
  } catch {
    evidence = [];
  }
  const found = initiativeSignals(evidence.filter(item => allowed(SOURCE_OF[item.source] ?? "projects")));
  if (allowed("projects")) {
    // A connected repository moving is a signal in its own right: the id
    // carries the head commit, so each new commit is weighed once.
    for (const repository of connectedRepositories(userId)) {
      if (!repository.head) continue;
      found.push({
        id: `repo:${repository.path}@${repository.head.sha}`,
        source: "repository",
        title: `${repository.name}: ${repository.head.subject}`,
        summary: `Latest commit in ${repository.name} (${repository.head.date}).${
          repository.readme ? ` About the project: ${repository.readme.excerpt.slice(0, 300)}` : ""
        }`,
        timestamp: repository.head.date,
      });
    }
  }
  // The scout only sees 24 new signals. A failed check the owner requested
  // should still reach it on a busy day.
  const failures = allowed("tasks")
    ? ownerRoutines(userId, true).flatMap(routine => routineFailureSignal(routine, Date.now()) ?? [])
    : [];
  if (allowed("recall")) {
    // The places their work lives, weighed afresh once a week, so a new
    // course, client or tracker gets thought about soon after it appears.
    const week = Math.floor(Date.now() / (7 * 86_400_000));
    try {
      for (const place of (await readWorkPlaces(userId)).slice(0, 8)) {
        found.push({
          id: `place:${place.name}@${week}`,
          source: "place",
          title: `They keep returning to ${place.name}`,
          summary: `${place.daysSeen} days of the last ${PLACES_LOOKBACK_DAYS}. Pages: ${place.titles.slice(0, 4).join("; ")}`,
          timestamp: new Date(place.lastSeenAt).toISOString(),
        });
      }
    } catch { /* Screen time is optional. */ }
  }
  return [...failures, ...(allowed("recall") ? recentRecallSignals(userId) : []), ...found];
}

/** Name, version and the dependencies that say how a project is built and shipped. */
function packageFacts(repositoryPath: string): string {
  for (const relative of ["package.json", "desktop/package.json", "app/package.json"]) {
    try {
      // A connected repository is only known at run time. Unmarked, the build
      // traced every file in this repo for it, and the desktop trace check
      // rejected the bundle (dashboard/patches/*.patch).
      const manifest = JSON.parse(fs.readFileSync(
        /* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ repositoryPath, relative), "utf8",
      )) as Record<string, unknown>;
      const dependencies = Object.keys({
        ...(manifest.dependencies as Record<string, unknown> | undefined),
        ...(manifest.devDependencies as Record<string, unknown> | undefined),
      });
      const telling = dependencies.filter((name) =>
        /^(electron|electron-builder|electron-updater|@electron\/|next$|react$|tauri|@tauri|vite$|expo|better-sqlite3|playwright)/.test(name));
      const build = manifest.build && typeof manifest.build === "object"
        ? ` Packaging config keys: ${Object.keys(manifest.build as object).slice(0, 14).join(", ")}.`
        : "";
      if (!telling.length && !build) continue;
      return `${relative}: ${String(manifest.name ?? "")} ${String(manifest.version ?? "")}. Built with ${telling.slice(0, 12).join(", ") || "unspecified tooling"}.${build}`;
    } catch { /* Not every project has one. */ }
  }
  return "";
}

function connectedRepositories(userId: number) {
  try {
    const rows = db.prepare(
      "SELECT DISTINCT repo_path FROM clusters WHERE user_id = ? AND COALESCE(memory_scope, '') <> 'garden_only' AND repo_path IS NOT NULL AND repo_path <> '' LIMIT 6",
    ).all(userId) as Array<{ repo_path: string }>;
    return rows.flatMap((row) => {
      try {
        const digest = describeRepository(row.repo_path);
        return digest ? [digest] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/**
 * What Breadboard knows about the owner, as text for the models.
 *
 * Nothing here assumes who they are. It sets out the evidence of how they
 * spend their days (the places they keep going back to, the routines they set
 * up, what they worked on with Breadboard this week, what they keep in code)
 * and the models work out the roles from it: a student, a developer, a
 * freelancer, a parent, usually several at once. The order is by how much a
 * section says about their obligations, because the research and brief turns
 * read only the start of it.
 */
async function ownerModel(userId: number): Promise<string> {
  const settings = getInitiativeStore().settings(userId);
  const allowed = (source: InitiativeSource) => settings.sources[source] !== false;
  const now = Date.now();
  const parts: string[] = [];
  if (allowed("memory")) {
    try {
      const profile = getMemoryProfile(userId).summary.trim();
      if (profile) parts.push(`Profile (from memory):\n${profile.slice(0, 1_500)}`);
    } catch { /* A missing profile leaves the rest. */ }
  }
  if (allowed("recall") || allowed("chats")) {
    const usage = allowed("recall") ? await readUsageSlices(userId, now).catch(() => []) : [];
    try {
      const rhythm = await readRhythm(userId, now, PLACES_LOOKBACK_DAYS, usage);
      if (rhythm?.typicalStartMinutes !== null && rhythm) {
        parts.push(
          `Usual first activity around ${clockTime(rhythm.typicalStartMinutes)} over ${rhythm.daysObserved} recent mornings. Use only for timing. Do not claim to know when they woke up.`,
        );
      }
    } catch { /* Screen time is optional context. */ }
    try {
      const places = renderPlaces(summarizePlaces(usage, { now }), now);
      if (places) {
        parts.push(
          `Where their days go (sites and apps they returned to over the last ${PLACES_LOOKBACK_DAYS} days, best first, with recent page titles). ` +
          "Websites marked with an address are usually ones they are signed in to in Breadboard's own browser:\n" +
          places,
        );
      }
    } catch { /* Screen time is optional context. */ }
  }
  if (allowed("tasks")) {
    const routines = ownerRoutines(userId);
    if (routines.length) {
      parts.push(`Routines they set up (standing commitments, in their words):\n${routines.map((routine) =>
        `- "${routine.title.slice(0, 80)}" (${routine.schedule}): ${routine.prompt.replace(/\s+/g, " ").slice(0, 260)}`,
      ).join("\n")}`);
    }
  }
  if (allowed("chats")) {
    const work = recentWork(userId);
    if (work.length) parts.push(`What they worked on with you this week (newest first, their own words):\n${work.join("\n")}`);
  }
  if (allowed("memory")) {
    try {
      const memories = standingDurableMemories({ userId, currentConversationId: 0 })
        .slice(0, 16)
        .map((memory) => `- ${memory.content.replace(/\s+/g, " ").slice(0, 200)}`);
      if (memories.length) parts.push(`Things they told you to remember:\n${memories.join("\n")}`);
    } catch { /* Memory is optional context. */ }
  }
  if (allowed("projects")) {
    // A code project is one part of someone's life, described briefly: what
    // it is, how it ships and what its owner has been fighting with lately.
    for (const repository of connectedRepositories(userId).slice(0, 2)) {
      const lines = [
        `Code project ${repository.name}${repository.remote ? ` (${repository.remote})` : ""}`,
        repository.readme ? `About: ${repository.readme.excerpt.replace(/\s+/g, " ").slice(0, 300)}` : "",
        packageFacts(repository.path),
      ];
      const commits = repositoryRecentCommits(repository.path, 10);
      if (commits.length) lines.push(`Recent commits (newest first):\n${commits.map((commit) => `  ${commit}`).join("\n")}`);
      parts.push(lines.filter(Boolean).join("\n"));
    }
  }
  return parts.join("\n\n") || "Little is known about them yet.";
}

/**
 * Whether a background turn may act for this owner. The same switch that lets
 * their own Telegram chat act without asking (Settings → Telegram): following
 * up on something they asked to be watched is that chat's work, continued.
 */
function ownerGaveStandingAuthority(userId: number): boolean {
  try {
    const settings = getTelegramStore().settings();
    return settings.ownerUserId === userId && settings.fullAuthority;
  } catch {
    return false;
  }
}

/**
 * One real agent turn with nobody watching: unattended, Super Agent for its
 * tools. By default it has no standing approval, so it can read and search but
 * any action that needs permission simply does not happen. `act` gives it the
 * owner's standing approval, for following up on something they asked for.
 * Returns the answer text.
 */
async function unattendedTurn(
  userId: number,
  title: string,
  prompt: string,
  act = false,
  startInBrowser = true,
): Promise<string | "runtime_off" | null> {
  try {
    if (!await wakeAgentRuntime("initiative")) return "runtime_off";
    requireEnabled();
  } catch {
    return "runtime_off";
  }
  const settings = getHermesUserSettings(userId);
  const model = settings.defaultModel && settings.defaultModel !== NO_MODEL_SENTINEL
    ? settings.defaultModel
    : undefined;
  const conversation = createConversation({
    userId,
    title: title.slice(0, 120),
    surface: "dashboard_terminal",
    scopeKind: "global",
    // A scratch chat: never listed, never titled, never fed to memory.
    temporary: true,
  });
  let dispatched = false;
  try {
    const runtime = await resolveConversationRuntime({
      conversation,
      surface: "dashboard_terminal",
      activeGardenSlug: null,
      activePageSlug: null,
    });
    startSessionEventPump(runtime);
    const start = (text: string, clientMessageId: string) => startConversationTurn({
      conversation,
      clientMessageId,
      text,
      surface: "dashboard_terminal",
      model,
      unattended: true,
      // Breadboard wrote this prompt, quoting the owner as context: no skill
      // may be selected from its wording.
      backgroundTask: true,
      superAgent: true,
      yoloMode: act,
      personalize: settings.composerSwitches.personalize,
    });
    let clientMessageId = `initiative-${conversation.id}-${Date.now()}`;
    let result: Awaited<ReturnType<typeof start>>;
    if (!startInBrowser) {
      result = await start(prompt, clientMessageId);
    } else {
      try {
        result = await start(`/${BREADBOARD_USE_SKILL} ${prompt}`, clientMessageId);
      } catch {
        // The skill may be switched off here; the turn still has its tools.
        clientMessageId = `initiative-${conversation.id}-${Date.now()}-plain`;
        result = await start(prompt, clientMessageId);
      }
    }
    if (!result.accepted) return "turn_not_started";
    dispatched = true;
    await waitForSessionEventPump(runtime);
    const run = getRuntimeRun(result.run.id);
    if (!run || run.status !== "completed") return null;
    const answer = getConversationMessageByClientId(conversation.id, clientMessageId, "assistant");
    return answer && answer.status === "complete" ? answer.content : null;
  } catch {
    return dispatched ? null : "turn_not_started";
  } finally {
    // What matters from the turn is kept in the ledger by the caller; only
    // the scratch chat that produced it goes.
    try {
      deleteConversation(conversation);
    } catch { /* A leftover temporary chat is harmless. */ }
  }
}

async function research(
  userId: number,
  item: Parameters<InitiativeDeps["research"]>[1],
  owner: string,
  alreadyTold: readonly string[],
  readOnly = false,
): ReturnType<InitiativeDeps["research"]> {
  const { sources } = getInitiativeStore().settings(userId);
  const webEnabled = sources.web !== false;
  const browserLead = /https?:\/\/|\b(website|browser|canvas|portal|web|online|site|pricing page)\b/i.test(
    [item.question, item.situation, item.sourceQuote].join(" "),
  );
  const correction = getInitiativeStore().fact(userId, item.key);
  const prompt = researchPrompt(item, owner, new Date(), alreadyTold, readOnly || item.origin === "recheck", correction)
    + (item.origin === "agent" ? "" : "\n" + sourceInstructions(sources));
  const answer = await unattendedTurn(
    userId,
    `Looking into: ${item.title}`,
    webEnabled ? prompt : `${prompt}\nUse only permitted local and connected sources. Web research is switched off.`,
    // Only what the owner asked to be watched may be acted on; what Breadboard
    // thought of by itself is looked into and nothing more.
    !readOnly && item.origin === "agent" && ownerGaveStandingAuthority(userId),
    webEnabled && browserLead,
  );
  return answer === "runtime_off" || answer === "turn_not_started" || answer === null ? answer : parseResearch(answer);
}

const connected: NonNullable<InitiativeDeps["connected"]> = async (userId, settings, context, now) => {
  const { sources } = settings;
  if (!EXTRA_SOURCES.some(key => sourceEnabled(sources,key))) return [];
  try {
    const signal = AbortSignal.timeout(25_000);
    const access = await connectionReader(userId, signal);
    const hint = context.filter(s => s.source === "calendar" || s.source === "task").slice(0, 12).map(s => s.title).join(" ");
    const outlookInbox = () => executeBreadboardAction({ action:"initiative_outlook_inbox" }, "initiative-outlook", userId);
    const observations = await readConnectedWork({ ...access, outlookInbox }, sources, now.getTime(), hint);
    if (sourcesRestricted(sources, getInitiativeStore().settings(userId).sources)) return [];
    const workspace = sources.projects === false ? [] : gardenDrafts(db,userId,now);
    const tools = sourceEnabled(sources,"appIdeas") ? enabledTools(db,userId,access.slugs) : new Set<string>();
    return connectedLeads(observations, [...context,...workspace], now, tools);
  } catch {
    // Offline services cannot block the rest of the morning or other sources.
    return [];
  }
};

/** The day's opening message, written by an agent turn that looked first. */
async function brief(
  userId: number,
  owner: string,
  watching: readonly string[],
  claimCall?: () => boolean,
): ReturnType<InitiativeDeps["brief"]> {
  const now = new Date();
  const settings = getInitiativeStore().settings(userId);
  const { sources } = settings;
  let today: ReturnType<typeof todayAgenda> | undefined;
  if (sources.calendar !== false) {
    try {
      const schedule = agenda(getCalendarStore(), userId, { from: localDay(now), days: 1, limit: 100, includeDescriptions: true }, now);
      today = todayAgenda(schedule.occurrences, now);
    } catch { /* The brief can still use the other permitted sources. */ }
  }
  const agendaSignals = (today ?? []).map((event, index) => ({
    id:String(index), source:"calendar", title:event.title, timestamp:event.start,
    summary:[event.start, event.allDay && "(all day)", event.location, event.detail].filter(Boolean).join(" "),
  }));
  const details = (agendaSignals.length && (sourceEnabled(sources,"mailFiles") || sourceEnabled(sources,"drive"))) ||
    sourceEnabled(sources,"outlookCalendar") || sourceEnabled(sources,"connectedTasks")
    ? connected(userId, { ...settings, sources:{...sources, github:false, outlookWeb:false, teamMessages:false} }, agendaSignals, now) : [];
  const prompt = briefPrompt(owner, watching, now, { today, sources });
  const answer = await unattendedTurn(userId, "Morning brief", prompt, false, false);
  if (answer === "runtime_off" || answer === "turn_not_started" || answer === null) return answer;
  const text = parseBrief(answer);
  if (text === null) return text;
  // The tool-using turn never receives attachment contents. A bounded,
  // tool-free pass can add a verified instruction for today's actual event.
  const lead = (await details).find(item => item.today && item.expiresAt > Date.now());
  if (lead && claimCall && !sourcesRestricted(sources,getInitiativeStore().settings(userId).sources) && claimCall()) {
    const result = await askBackgroundJson({
      model:selectedModelForUser(userId), system:CONNECTED_MORNING,
      user:JSON.stringify({ localTime:now.toString(), originalBrief:text, evidence:lead.record }),
      maxTokens:650, claimRetry:claimCall,
    });
    const revised = connectedMorning(lead,result,text);
    if (revised && !checkOwnerMessage(revised,{ maxChars:850 })) return revised;
  }
  if (!text) return "";
  // The same check every unprompted message passes: no label, no meta talk.
  return checkOwnerMessage(text, { maxChars: 850 }) ? null : text;
}

async function compose(
  userId: number,
  item: Parameters<InitiativeDeps["compose"]>[1],
  finding: Parameters<InitiativeDeps["compose"]>[2],
  claimRetry?: () => boolean,
): Promise<string> {
  const written = await writeForOwner(userId, { ...initiativeMessageNote(item, finding), fetcher: retryingModelFetch(fetch, claimRetry) });
  return written.text;
}

export function initiativeDeps(): InitiativeDeps {
  const store = getInitiativeStore();
  return {
    now: () => new Date(),
    store,
    telegramReady: userId => initiativeChannel(userId) !== null || store.optedInOwners().includes(userId),
    ownerActive,
    allowanceUsedPercent,
    signals,
    connected,
    readConnected: async (userId, lead, now, alreadyTold, claimRetry) => {
      const request = { model:selectedModelForUser(userId), system:connectedWriterSystem(lead),
        user:connectedWriterInput(lead,now,alreadyTold), maxTokens:1100, claimRetry };
      const answer = await askBackgroundJson(request);
      if (!answer) return null;
      const result = connectedFinding(lead,answer);
      if (result || !claimRetry()) return result;
      const revised = await askBackgroundJson({ ...request, system:request.system +
        "\nThe previous draft did not pass. Copy support from the primary record's latest field or its file text, relatedSupport from a related record, and extraSupport for each additional source. Do not switch them. If this isn't possible choose quiet." });
      return revised ? connectedFinding(lead,revised) ?? connectedFinding(lead,{decision:"quiet"}) : null;
    },
    ownerModel,
    scout: async (userId, input, claimRetry) => parseScout(await askBackgroundJson({
      model: selectedModelForUser(userId),
      system: SCOUT_SYSTEM,
      user: scoutUserContent(input),
      claimRetry,
    })),
    research,
    planDiscovery: (userId, input, claimRetry) => askBackgroundJson({
      model: selectedModelForUser(userId), system: DISCOVERY_PLANNER, user: JSON.stringify(input), claimRetry,
    }),
    discover: async (userId, item, owner, prior, now, claimCall) => researchDiscovery(item, owner, prior, now, {
      ...publicDiscoveryTools,
      ask: (system, user) => claimCall() ? askBackgroundJson({
        model: selectedModelForUser(userId), system, user, maxTokens: 1800, claimRetry: claimCall,
      }) : Promise.resolve(null),
    }),
    brief,
    rhythm: (userId) => readRhythm(userId),
    editSuggestion: async (userId, input, claimRetry) => {
      // Look up names only after research, so a tool suggestion cannot steer
      // private project details into web searches or trigger a provider call.
      const {sources} = store.settings(userId);
      const work = (input.item.triggers ?? []).filter(t=>
        t.source==="chat" && sources.chats!==false || t.source==="task" && sources.tasks!==false)
        .map(t=>[t.title,t.quote.split(/Last reply:|File in this chat:/)[0]].join(" "))
        .find(possibleToolTopic);
      let possibleOffer: string | undefined;
      if (work && sourceEnabled(sources,"appIdeas")) {
        const access = await connectionReader(userId,AbortSignal.timeout(1_500)).catch(()=>null);
        const tools = enabledTools(db,userId,access?.slugs ?? new Set<string>());
        if (sourceEnabled(store.settings(userId).sources,"appIdeas")) possibleOffer = toolIdea(tools,work)?.plan;
      }
      const user = readerInput({...input,possibleOffer});
      const model = selectedModelForUser(userId);
      const raw = await askBackgroundJson({ model, system: READER_SYSTEM, user, maxTokens: 1100, claimRetry });
      if (!raw) return null;
      const draft = editedFinding(raw, input.finding);
      if (draft) return draft;
      // One bounded repair for a malformed draft or non-verbatim evidence.
      if (!claimRetry()) return null;
      const repair = await askBackgroundJson({
        model, system: READER_SYSTEM + "\nThe draft failed validation. Copy support exactly from evidence, keep each field short, and make the offer specific. Otherwise choose quiet.",
        user, maxTokens: 1100, claimRetry,
      });
      return repair ? editedFinding(repair, input.finding) ?? { ...input.finding, worthTelling: false } : null;
    },
    judge: async (userId, input, claimRetry) => parseJudge(await askBackgroundJson({
      model: selectedModelForUser(userId),
      system: JUDGE_SYSTEM,
      user: judgeUserContent(input),
      claimRetry,
      maxTokens: 600,
    }), input.readerMessage),
    compose,
    send: async (userId, text, findingId) => {
      const channel = initiativeChannel(userId);
      const eventKey = findingId === null ? `brief:${localDay(new Date())}` : `initiative:${findingId}`;
      const metadata = findingId === null ? { initiativeBrief: true } : { initiativeFindingId: findingId };
      const conversation = ensurePrimaryConversation(userId);
      const clientMessageId = ownerEventMessageId(eventKey);
      if (getConversationMessageByClientId(conversation.id, clientMessageId, "assistant")) return;
      if (findingId !== null) {
        if (store.settings(userId).mode !== "on") throw new Error("Suggestions are paused.");
        if (await offerSuggestionCall(db, userId, findingId)) {
          appendConversationAssistantMessage({ conversation, clientMessageId, surface: "dashboard_terminal", content: text,
            metadata: { ...metadata, initiativeCallDelivered: true } });
          return;
        }
        // The owner can turn suggestions off while the window is ringing.
        if (store.settings(userId).mode !== "on") throw new Error("Suggestions are paused.");
      }
      if (!channel) {
        if (!store.optedInOwners().includes(userId)) throw new Error("Your phone chat is no longer connected.");
        appendConversationAssistantMessage({
          conversation, clientMessageId,
          surface: "dashboard_terminal", content: text, metadata,
        });
        return;
      }
      await sendOwnerText({
        channel,
        userId,
        text,
        kind: "initiative",
        metadata: { ...metadata, phoneEventKey: eventKey },
      });
    },
  };
}
