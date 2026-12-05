// Dated notes and a short summary for each chat, from one background call.
//
// History recall (history-recall.ts) reads raw messages, which is enough to
// find a fact and not always enough to use it: "how many rare items do I own"
// needs four numbers said in passing across four chats, each inside a long
// question about something else. Nod (n8n) answers this with reflection — a
// small model reads the owner's messages and writes one dated fact per entry,
// resolving "yesterday" against the message date — and Mastra's observational
// memory and mem0 do the same. These notes are searched next to the messages
// and shown with their dates.
//
// The same call keeps a two-sentence summary of the chat, which is what the
// sidebar's hover card shows. Before this the card read the rolling-summary
// keyword dump, which exists only after 28 messages, so most chats said "No
// saved memory yet" and the rest showed bookkeeping like "[message 812; order 4]".
//
// Cost: one call to the user's background model per completed turn that adds
// user messages, batched, single-flight per chat, nothing on the local CPU
// beyond an FTS insert. Temporary chats are never read.

import type Database from "better-sqlite3";
import db from "../db.ts";
import { NO_MODEL_SENTINEL, DEFAULT_MODEL } from "../ai-models.ts";
import { selectedModelForUser } from "../selected-model.ts";
import { localChatmockBaseUrl } from "../chatmock-server.ts";
import { durableMemoryExclusionReason, isSensitiveMemoryText } from "./memory.ts";

const MAX_MESSAGES_PER_CALL = 24;
const USER_CHARACTERS = 3_000;
const ASSISTANT_CHARACTERS = 700;
const MAX_NOTES_PER_CALL = 30;
const NOTE_CHARACTERS = 300;
const SUMMARY_CHARACTERS = 420;
const TIMEOUT_MS = 60_000;

export interface HistoryNote {
  id: number;
  conversationId: number;
  title: string;
  /** Date the note's event happened, when known; else when it was said. */
  eventDate: string | null;
  saidAt: string;
  content: string;
}

export type NotesCompletion = (prompt: { system: string; user: string }) => Promise<string>;

export function ensureHistoryNotesSchema(database: Database.Database = db): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversation_history_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      conversation_id INTEGER NOT NULL,
      source_message_id INTEGER,
      said_at TEXT NOT NULL,
      event_date TEXT,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_history_notes_conversation
      ON conversation_history_notes(conversation_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS conversation_history_notes_fts USING fts5(
      content, tokenize = 'porter unicode61 remove_diacritics 2'
    );
    CREATE TABLE IF NOT EXISTS conversation_history_notes_state (
      conversation_id INTEGER PRIMARY KEY,
      noted_through_order INTEGER NOT NULL DEFAULT -1,
      summary TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

/**
 * The chat's summary for the hover card: its text, "" when the chat was read
 * (or its memory cleared) and has none, or null when it was never read.
 */
export function readChatSummary(conversationId: number, database: Database.Database = db): string | null {
  ensureHistoryNotesSchema(database);
  const row = database.prepare("SELECT summary, noted_through_order AS through FROM conversation_history_notes_state WHERE conversation_id = ?")
    .get(conversationId) as { summary: string; through: number } | undefined;
  // A row that never advanced and says nothing was never actually read.
  if (!row || (row.through < 0 && !row.summary.trim())) return null;
  return row.summary.trim();
}

/** BREADBOARD_HISTORY_NOTES=off turns note-taking off process-wide. */
export function historyNotesEnabled(): boolean {
  return !/^(?:0|off|false)$/i.test(process.env.BREADBOARD_HISTORY_NOTES ?? "");
}

/**
 * Forget a chat's notes and summary. The watermark moves to the chat's last
 * message, so a cleared memory is not rebuilt from the same messages; only
 * what is said afterwards is noted again.
 */
export function clearHistoryNotes(conversationId: number, database: Database.Database = db): void {
  ensureHistoryNotesSchema(database);
  database.transaction(() => {
    const ids = database.prepare("SELECT id FROM conversation_history_notes WHERE conversation_id = ?").pluck().all(conversationId) as number[];
    const remove = database.prepare("DELETE FROM conversation_history_notes_fts WHERE rowid = ?");
    for (const id of ids) remove.run(id);
    database.prepare("DELETE FROM conversation_history_notes WHERE conversation_id = ?").run(conversationId);
    const last = database.prepare("SELECT coalesce(max(order_index), -1) FROM conversation_messages WHERE conversation_id = ?")
      .pluck().get(conversationId) as number;
    database.prepare(`
      INSERT INTO conversation_history_notes_state(conversation_id, noted_through_order, summary) VALUES (?, ?, '')
      ON CONFLICT(conversation_id) DO UPDATE SET noted_through_order = excluded.noted_through_order, summary = '', updated_at = datetime('now')
    `).run(conversationId, last);
  })();
}

const SYSTEM = [
  "You keep a person's memory of their chats with their assistant. You receive a chat's earlier summary and its new messages, each with the date it was sent.",
  "Return JSON only: {\"summary\": string, \"notes\": [{\"date\": \"YYYY-MM-DD\" | null, \"text\": string, \"source\": number}]}.",
  "summary: what this chat is about and where it stands, in at most two plain sentences (no more than 60 words), written for the person (\"You asked…\", \"We compared…\"). Name concrete subjects; no filler, no bookkeeping.",
  "notes: every lasting or checkable fact the PERSON states about themselves and their life in the new messages, one fact per note, including facts mentioned in passing (\"by the way…\"): events they did or will do, purchases and possessions, quantities, prices, durations, places, people and relationships, jobs, studies, health and habits, preferences, plans, and changes to earlier facts.",
  "  - Write each note as a self-contained sentence about \"User\" with names, numbers and titles exactly as said (\"User has 25 rare coins.\", \"User finished reading 'The Nightingale' by Kristin Hannah.\").",
  "  - date: the day the event happened, resolving words like \"today\", \"yesterday\", \"last Saturday\", \"two weeks ago\" against the message's date; the message's date for a current state (\"I have…\"); null for a timeless preference.",
  "  - Also note a key concrete answer the assistant gave that the person may ask about again (a recommendation, a name, a number), as \"Assistant suggested…\".",
  "  - source: the number of the message the fact comes from.",
  "  - Skip general questions, hypotheticals, passwords, keys and other secrets. Return an empty list when there is nothing.",
].join("\n");

function userPrompt(previousSummary: string, title: string, messages: Array<{ n: number; role: string; at: string; content: string }>): string {
  return [
    `Chat title: ${title}`,
    `Earlier summary: ${previousSummary || "(none yet)"}`,
    "New messages:",
    ...messages.map((m) => `[${m.n}] ${m.at.slice(0, 10)} ${m.role === "user" ? "PERSON" : "ASSISTANT"}: ${m.content}`),
  ].join("\n");
}

interface ParsedNotes {
  summary: string;
  notes: Array<{ date: string | null; text: string; source: number | null }>;
}

export function parseNotesResponse(text: string): ParsedNotes | null {
  const match = /\{[\s\S]*\}/.exec(text.replace(/<think>[\s\S]*?<\/think>/gi, ""));
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { summary?: unknown; notes?: unknown };
    const summary = typeof parsed.summary === "string" ? parsed.summary.replace(/\s+/g, " ").trim().slice(0, SUMMARY_CHARACTERS) : "";
    const notes = (Array.isArray(parsed.notes) ? parsed.notes : []).flatMap((note) => {
      if (!note || typeof note !== "object") return [];
      const record = note as { date?: unknown; text?: unknown; source?: unknown };
      if (typeof record.text !== "string") return [];
      const content = record.text.replace(/\s+/g, " ").trim().slice(0, NOTE_CHARACTERS);
      if (!content || isSensitiveMemoryText(content)) return [];
      const date = typeof record.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(record.date) ? record.date : null;
      const source = typeof record.source === "number" && Number.isInteger(record.source) ? record.source : null;
      return [{ date, text: content, source }];
    }).slice(0, MAX_NOTES_PER_CALL);
    return { summary, notes };
  } catch {
    return null;
  }
}

/** The completion used in the product: the user's background model over ChatMock. */
export function backgroundNotesCompletion(userId: number): NotesCompletion {
  return async ({ system, user }) => {
    const background = selectedModelForUser(userId);
    const model = background && background !== NO_MODEL_SENTINEL ? background : DEFAULT_MODEL;
    const response = await fetch(`${localChatmockBaseUrl()}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}` },
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
        temperature: 0.1,
        max_completion_tokens: 2_000,
        stream: false,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`notes model HTTP ${response.status}`);
    const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = payload.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : "";
  };
}

/**
 * Note the chat's messages that have not been noted yet, in batches, and
 * refresh its summary. Returns how many notes were written. Safe to call
 * repeatedly; a concurrent call for the same chat is a no-op.
 */
export async function updateHistoryNotes(
  conversationId: number,
  options: { database?: Database.Database; complete?: NotesCompletion; maxCalls?: number } = {},
): Promise<number> {
  const database = options.database ?? db;
  if (running.has(conversationId)) return 0;
  running.add(conversationId);
  try {
    ensureHistoryNotesSchema(database);
    const conversation = database.prepare("SELECT id, user_id, title, temporary FROM conversations WHERE id = ?")
      .get(conversationId) as { id: number; user_id: number; title: string; temporary: number } | undefined;
    if (!conversation || conversation.temporary) return 0;
    const complete = options.complete ?? backgroundNotesCompletion(conversation.user_id);
    let written = 0;
    for (let call = 0; call < (options.maxCalls ?? 4); call += 1) {
      // The state row is written only with a result: a row with no summary
      // means "read, nothing to say" to the hover card, which a chat that was
      // merely looked at (no user message yet, a failed call) must not claim.
      const state = (database.prepare("SELECT noted_through_order AS through, summary FROM conversation_history_notes_state WHERE conversation_id = ?")
        .get(conversationId) as { through: number; summary: string } | undefined) ?? { through: -1, summary: "" };
      const rows = database.prepare(`
        SELECT id, role, content, order_index AS orderIndex, created_at AS at FROM conversation_messages
         WHERE conversation_id = ? AND order_index > ? AND status <> 'pending' AND content <> ''
         ORDER BY order_index LIMIT ${MAX_MESSAGES_PER_CALL}
      `).all(conversationId, state.through) as Array<{ id: number; role: string; content: string; orderIndex: number; at: string }>;
      // A reply still streaming is noted with the next turn.
      if (!rows.length || !rows.some((row) => row.role === "user")) break;
      const messages = rows.map((row, index) => ({
        n: index + 1,
        role: row.role,
        at: row.at,
        // A message the user asked to keep out of memory is not read at all.
        content: row.role === "user" && durableMemoryExclusionReason(row.content) === "user_opt_out"
          ? "(kept out of memory)"
          : row.content.replace(/\s+/g, " ").trim().slice(0, row.role === "user" ? USER_CHARACTERS : ASSISTANT_CHARACTERS),
      }));
      const parsed = parseNotesResponse(await complete({ system: SYSTEM, user: userPrompt(state.summary, conversation.title, messages) }));
      if (!parsed) break;
      const through = rows.at(-1)!.orderIndex;
      database.transaction(() => {
        const insert = database.prepare(`
          INSERT INTO conversation_history_notes(user_id, conversation_id, source_message_id, said_at, event_date, content)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        const index = database.prepare("INSERT INTO conversation_history_notes_fts(rowid, content) VALUES (?, ?)");
        for (const note of parsed.notes) {
          const source = note.source !== null ? rows[note.source - 1] : undefined;
          const saidAt = source?.at ?? rows.at(-1)!.at;
          const info = insert.run(conversation.user_id, conversationId, source?.id ?? null, saidAt, note.date, note.text);
          index.run(Number(info.lastInsertRowid), note.text);
          written += 1;
        }
        database.prepare(`
          INSERT INTO conversation_history_notes_state(conversation_id, noted_through_order, summary) VALUES (?, ?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET noted_through_order = excluded.noted_through_order,
            summary = CASE WHEN excluded.summary <> '' THEN excluded.summary ELSE summary END, updated_at = datetime('now')
        `).run(conversationId, through, parsed.summary);
      })();
      if (rows.length < MAX_MESSAGES_PER_CALL) break;
    }
    return written;
  } catch (error) {
    console.warn("[history-notes] skipped", error instanceof Error ? error.message : String(error));
    return 0;
  } finally {
    running.delete(conversationId);
  }
}

const running = new Set<number>();

/**
 * After a completed turn: note this chat, then up to BACKFILL_PER_TURN older
 * chats of the same user that were never noted, most recent first, one call
 * each and one after another. An existing history fills in over a few dozen
 * turns instead of in a burst.
 */
const BACKFILL_PER_TURN = 3;
export function scheduleHistoryNotes(conversationId: number | null | undefined, database: Database.Database = db): void {
  if (conversationId === null || conversationId === undefined) return;
  if (!historyNotesEnabled()) return;
  void (async () => {
    await updateHistoryNotes(conversationId, { database });
    const backlog = database.prepare(`
      SELECT c.id FROM conversations c
       WHERE c.user_id = (SELECT user_id FROM conversations WHERE id = ?) AND c.id <> ? AND c.temporary = 0
         AND c.surface IN ('dashboard_terminal', 'garden_chat') AND c.buzz_room_id IS NULL
         AND EXISTS (SELECT 1 FROM conversation_messages m WHERE m.conversation_id = c.id AND m.role = 'user' AND m.status <> 'pending'
                       AND m.order_index > coalesce((SELECT s.noted_through_order FROM conversation_history_notes_state s WHERE s.conversation_id = c.id), -1))
       ORDER BY c.updated_at DESC LIMIT ${BACKFILL_PER_TURN}
    `).pluck().all(conversationId, conversationId) as number[];
    for (const id of backlog) await updateHistoryNotes(id, { database, maxCalls: 1 });
    purgeHistoryNotes(database);
    const { purgeHistoryIndex } = await import("./history-recall.ts");
    purgeHistoryIndex(database);
    const { purgeHistoryVectors } = await import("./history-vectors.ts");
    purgeHistoryVectors(database);
  })().catch(() => {});
}

/** Drop notes (and their search copies) whose chat no longer exists. */
export function purgeHistoryNotes(database: Database.Database = db): number {
  ensureHistoryNotesSchema(database);
  const gone = database.prepare(`
    SELECT n.id FROM conversation_history_notes n
     WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = n.conversation_id)
  `).pluck().all() as number[];
  if (!gone.length) return 0;
  const removeText = database.prepare("DELETE FROM conversation_history_notes_fts WHERE rowid = ?");
  const removeNote = database.prepare("DELETE FROM conversation_history_notes WHERE id = ?");
  database.transaction(() => {
    for (const id of gone) {
      removeText.run(id);
      removeNote.run(id);
    }
    database.prepare(`DELETE FROM conversation_history_notes_state
      WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = conversation_history_notes_state.conversation_id)`).run();
  })();
  return gone.length;
}

/** Notes matching search words, best first, within the conversations `scopeSql` admits. */
export function searchHistoryNotes(
  match: string,
  scopeSql: string,
  params: Record<string, unknown>,
  database: Database.Database,
  limit = 60,
): HistoryNote[] {
  ensureHistoryNotesSchema(database);
  return database.prepare(`
    SELECT n.id, n.conversation_id AS conversationId, c.title, n.event_date AS eventDate, n.said_at AS saidAt, n.content
      FROM conversation_history_notes_fts f
      JOIN conversation_history_notes n ON n.id = f.rowid
      JOIN conversations c ON c.id = n.conversation_id
     WHERE conversation_history_notes_fts MATCH @match AND ${scopeSql}
     ORDER BY f.rank
     LIMIT ${limit}
  `).all({ ...params, match }) as HistoryNote[];
}
