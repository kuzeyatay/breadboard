// Memory the model can search again while it answers.
//
// The recall block placed in the prompt (history-recall.ts) is one search,
// made from the request's words before the model has thought about it. A
// question that spans several chats ("how many ... in total"), one whose
// answer sits under words the request does not use, or one about the order
// of events often needs a second look: search again with other words or a
// date range, or open one earlier chat in full. Nod (n8n) gives its agent
// the same kind of memory tool; these are Breadboard's, over the same index,
// the same scope rules, and the same privacy filters.
//
//  - search_memory: chats, dated notes, and long-term screen-activity notes.
//  - read_chat:     one earlier chat in full (the user's words kept, long replies shortened).
//  - recent_screen: short-term memory, what was on screen in the last two days.

import type Database from "better-sqlite3";
import db from "../db.ts";
import {
  historySearchTerms,
  readHistoryChat,
  recallHistory,
  renderPassages,
  type HistoryRecallQuery,
  type TimeWindow,
} from "./history-recall.ts";
import { screenMemoryForTurn, clock, searchActivitySegments } from "../recall/activity-memory.ts";
import { permitted } from "../personal-context/resolve.ts";
import { excerpt } from "./history-recall.ts";
import type { EmbedFunction } from "./history-vectors.ts";

export const MEMORY_TOOL_NAMES = ["search_memory", "read_chat", "recent_screen"] as const;
export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number];

interface FunctionSpec {
  name: MemoryToolName;
  description: string;
  parameters: Record<string, unknown>;
}

const SPECS: FunctionSpec[] = [
  {
    name: "search_memory",
    description: "Search the user's earlier chats with you and their long-term memory notes. Use other words than last time: synonyms, the specific thing (\"dog\" not \"pet\"), or the words the user would have used when it happened. Optionally limit to a date range.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in words the earlier messages would contain." },
        after: { type: "string", description: "Only from this date on (YYYY-MM-DD). Optional." },
        before: { type: "string", description: "Only up to this date (YYYY-MM-DD). Optional." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_chat",
    description: "Read one earlier chat in full, by the number shown as [chat N] in memory results. Use it when a passage is cut off or the answer needs the rest of that conversation.",
    parameters: {
      type: "object",
      properties: { chat: { type: "integer", description: "The chat number N from [chat N]." } },
      required: ["chat"],
      additionalProperties: false,
    },
  },
  {
    name: "recent_screen",
    description: "Search short-term memory: the text that was on the user's screen in the last two days (pages, documents, videos they had open), captured by Recall.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Words that were on screen." } },
      required: ["query"],
      additionalProperties: false,
    },
  },
];

/** Chat Completions `tools` entries. `screen` adds the short-term tool. */
export function memoryToolsForChat(screen = false): Array<{ type: "function"; function: FunctionSpec }> {
  return SPECS.filter((spec) => screen || spec.name !== "recent_screen").map((spec) => ({ type: "function", function: spec }));
}

/** Responses API `tools` entries. */
export function memoryToolsForResponses(screen = false): Array<{ type: "function"; name: string; description: string; parameters: Record<string, unknown>; strict: false }> {
  return SPECS.filter((spec) => screen || spec.name !== "recent_screen")
    .map((spec) => ({ type: "function", name: spec.name, description: spec.description, parameters: spec.parameters, strict: false }));
}

export const MEMORY_TOOLS_GUIDE = [
  "# memory_tools",
  "You can search the user's memory again before answering: search_memory (earlier chats and long-term notes), read_chat (one earlier chat in full)" +
    ", and, when offered, recent_screen (what was on their screen lately).",
  "Use them when the request depends on the user's past and the memory above does not settle it:",
  "- A total, count, or list across chats (\"how many\", \"in total\", \"all the\"): items are often mentioned in passing in chats about something else, so the memory above is rarely complete. Always search again first, with the specific kinds of item (e.g. for clothing to return: blazer, boots, jeans, dry cleaning, exchange), then count each distinct item once.",
  "- A date, duration, or order of events: search for each event by name to find when each happened.",
  "- An answer that could be under other words, a passage that is cut off (read_chat), or a newer update that may exist.",
  "- Nothing relevant above: search with other words before saying you do not know.",
  "Skip them when the memory above already answers the request, or the request is not about the user's past. At most a few calls; then answer.",
].join("\n");

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SEARCH_BUDGET = 9_000;
const READ_BUDGET = 16_000;

function memoryDate(value: unknown): Date | null {
  if (value == null || value === "") return null;
  const day = typeof value === "string" ? value.trim() : "";
  const date = new Date(`${day}T00:00:00Z`);
  if (!DATE.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error("search_memory dates must be valid calendar dates in YYYY-MM-DD format.");
  }
  return date;
}

function windowOf(after: unknown, before: unknown): TimeWindow | null {
  const from = memoryDate(after);
  const to = memoryDate(before);
  if (from && to && from > to) throw new Error("search_memory after must be on or before the end date.");
  if (!from && !to) return null;
  return {
    from: from ?? new Date(0),
    to: new Date((to ?? new Date("9999-12-30T00:00:00Z")).getTime() + 86_400_000),
  };
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * Run one memory tool call for the chat `input` belongs to. Always returns
 * text for the model (an explanation when nothing matched or the call was
 * malformed), never throws.
 */
export async function runMemoryTool(
  name: string,
  rawArgs: unknown,
  input: HistoryRecallQuery,
  options: { database?: Database.Database; expand?: (query: string) => Promise<string[]>; embed?: EmbedFunction; vectors?: boolean } = {},
): Promise<string> {
  const database = options.database ?? db;
  const args = parseArgs(rawArgs);
  if (!permitted(input)) return "Memory is unavailable for this turn.";
  try {
    if (name === "search_memory") {
      const query = typeof args.query === "string" ? args.query.trim().slice(0, 500) : "";
      if (!query) return "search_memory needs a query.";
      const window = windowOf(args.after, args.before);
      const found = await recallHistory({ ...input, query }, {
        database,
        window,
        budgetCharacters: SEARCH_BUDGET,
        maxRounds: 10,
        maxNotes: 20,
        ...(options.expand ? { expand: options.expand } : {}),
        ...(options.embed ? { embed: options.embed } : {}),
        ...(options.vectors === false ? { vectors: false } : {}),
      });
      if (!found.rounds.length && !found.notes.length) return `Nothing in memory matches "${query}"${window ? " in that date range" : ""}.`;
      const { notesBlock, blocks } = renderPassages(found.rounds, found.notes, true);
      return [notesBlock, blocks.length ? "## Passages" : "", ...blocks].filter(Boolean).join("\n\n");
    }
    if (name === "read_chat") {
      const chat = Number(args.chat);
      if (!Number.isSafeInteger(chat) || chat <= 0) return "read_chat needs the chat number N from [chat N].";
      return readHistoryChat(input, chat, database, READ_BUDGET);
    }
    if (name === "recent_screen") {
      if (!screenMemoryForTurn(input, database)) return "Screen memory is unavailable for this turn.";
      const query = typeof args.query === "string" ? args.query.trim().slice(0, 500) : "";
      if (!query) return "recent_screen needs a query.";
      const terms = historySearchTerms(query);
      const now = input.now ?? new Date();
      const since = new Date(now.getTime() - 48 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
      const until = now.toISOString().slice(0, 19).replace("T", " ");
      const segments = searchActivitySegments(input.userId, terms, database, 4, since, until);
      if (!segments.length) return `Nothing on screen in the last two days matches "${query}".`;
      return segments.map((segment) =>
        `## ${segment.startedAt.slice(0, 10)} ${clock(segment.startedAt)}–${clock(segment.endedAt)} ${segment.app} — ${segment.window}\n${excerpt(segment.text, terms, 2_500)}`,
      ).join("\n\n");
    }
    return `Unknown memory tool ${name}.`;
  } catch (error) {
    return `Memory lookup failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
