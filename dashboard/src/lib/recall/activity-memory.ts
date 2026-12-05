// Memory of what the user saw on screen, in two stages.
//
// Short-term: the last hours of Recall capture, kept as activity segments —
// one per stretch of time in one window ("Breadboard — Signals and systems,
// 14:05–14:20") with the text that was on screen in it, de-duplicated and
// stripped of window chrome. A turn reads a compact timeline of the last few
// hours and the passages that match what was asked, so "explain the part
// about convolution I was just reading" or "what was that video earlier"
// work without the user pasting anything.
//
// The pipeline that runs behind it, in the background and only on new data:
//   1. sync:        Recall frames since the last sync → segments (no model).
//   2. digest:      each finished hour of segments → one background-model call
//                   that says what the user was doing and reading, with the
//                   specifics (topics, titles, names, numbers).
//   3. consolidate: once a day is more than a day old, its digests become
//                   dated long-term notes (one call per day), and the raw
//                   short-term text of that day is deleted. Long-term notes
//                   are searched by history recall with the chat notes, so
//                   memory is not only what was said in chats.
//
// Without a background model, steps 2–3 still run: the day's windows and
// times become plain notes, so nothing silently disappears.
//
// Privacy follows Recall's own settings, checked on every read and write:
// the feature switch, capture on, agent access on, and the excluded windows
// (re-applied here, as service.ts does for search). Secret-shaped lines are
// dropped before anything is stored. Breadboard's own chat screens are
// skipped: those chats are already long-term memory.

import type Database from "better-sqlite3";
import BetterSqlite3 from "better-sqlite3";
import { externalRuntimeFilesystem } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import db from "../db.ts";
import { getRecallConfig } from "./config.ts";
import { getRecallSettings } from "./settings.ts";
import { isExcluded } from "./policy.ts";
import { isSensitiveMemoryText } from "../conversations/memory.ts";
import type { NotesCompletion } from "../conversations/history-notes.ts";

const { lstatSync } = externalRuntimeFilesystem;

/** How far back short-term memory reaches in a turn's timeline. */
export const SHORT_TERM_HOURS = 3;
/** First sync on a new install reads at most this far back. */
const FIRST_SYNC_HOURS = 24;
/** A gap longer than this ends a segment even in the same window. */
const SEGMENT_GAP_MS = 3 * 60_000;
/** Returning to a window within this time continues the same visit. */
const VISIT_GAP_MS = 30 * 60_000;
const PIECE_CHARACTERS = 280;
const CHROME_LINE_CHARACTERS = 300;
const MAX_FRAMES_PER_SYNC = 6_000;
const MAX_FRAMES_READ_PER_SEGMENT = 40;
const SEGMENT_TEXT_CHARACTERS = 8_000;
const FRAME_TEXT_CHARACTERS = 40_000;
const DIGEST_INPUT_CHARACTERS = 14_000;
const MIN_SEGMENT_SECONDS = 20;
const DAY_MS = 86_400_000;

export interface ActivitySegment {
  id: number;
  startedAt: string;
  endedAt: string;
  app: string;
  window: string;
  text: string;
}

export interface ActivityNote {
  id: number;
  day: string;
  content: string;
}

const sql = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ");
const fromSql = (stamp: string) => new Date(stamp.replace(" ", "T") + "Z");

export function ensureActivityMemorySchema(database: Database.Database = db): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS activity_memory_segments (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      app TEXT NOT NULL,
      window TEXT NOT NULL,
      frames INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS activity_memory_segments_user_time ON activity_memory_segments(user_id, started_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS activity_memory_segments_fts USING fts5(window, text, tokenize = 'porter unicode61');
    CREATE TABLE IF NOT EXISTS activity_memory_digests (
      user_id INTEGER NOT NULL,
      hour TEXT NOT NULL,
      summary TEXT NOT NULL,
      PRIMARY KEY (user_id, hour)
    );
    CREATE TABLE IF NOT EXISTS activity_memory_notes (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS activity_memory_notes_user_day ON activity_memory_notes(user_id, day);
    CREATE VIRTUAL TABLE IF NOT EXISTS activity_memory_notes_fts USING fts5(content, tokenize = 'porter unicode61');
    CREATE TABLE IF NOT EXISTS activity_memory_lines (
      user_id INTEGER NOT NULL,
      app TEXT NOT NULL,
      key TEXT NOT NULL,
      windows TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      PRIMARY KEY (user_id, app, key)
    );
    CREATE TABLE IF NOT EXISTS activity_memory_state (
      user_id INTEGER PRIMARY KEY,
      synced_through TEXT,
      consolidated_through TEXT
    );
  `);
}

/** Recall may be read into memory for this user right now. */
export function activityMemoryAllowed(userId: number): boolean {
  if (process.env.BREADBOARD_ACTIVITY_MEMORY === "off") return false;
  try {
    const config = getRecallConfig();
    const settings = getRecallSettings(userId);
    return config.enabled && settings.captureEnabled && settings.agentAccess;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 1. sync

interface Frame {
  timestamp: string;
  app: string | null;
  window: string | null;
  text: string | null;
}

/** Breadboard's own chat and settings screens: already memory as chats. */
function ownChatScreen(app: string, window: string): boolean {
  return /breadboard/i.test(app) && /^(terminal|settings|chat)\b.*breadboard$|^breadboard$/i.test(window.trim());
}

function skippedWindow(app: string, window: string): boolean {
  return !window.trim() || ownChatScreen(app, window) ||
    /^(open|open file|save as|unlockingwindow|task switching|start|search)$/i.test(window.trim());
}

/**
 * A frame's text as lines of at most ~PIECE_CHARACTERS. Accessibility text
 * often runs a whole panel together on one line, which would otherwise be
 * one unmatchable blob. Long lines break at sentence ends, then at spaces.
 */
export function pieces(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.length <= PIECE_CHARACTERS) {
      out.push(line);
      continue;
    }
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      let rest = sentence;
      while (rest.length > PIECE_CHARACTERS) {
        const cut = rest.lastIndexOf(" ", PIECE_CHARACTERS);
        const at = cut > PIECE_CHARACTERS / 2 ? cut : PIECE_CHARACTERS;
        out.push(rest.slice(0, at));
        rest = rest.slice(at).trimStart();
      }
      if (rest) out.push(rest);
    }
  }
  return out;
}

const norm = (line: string) => line.toLowerCase().replace(/\s+/g, " ").trim();

/** Lines worth remembering: sentences and headings, not buttons and menus. */
function usefulLine(line: string): boolean {
  const text = line.trim();
  if (text.length < 18) return false;
  const words = text.split(/\s+/).length;
  if (words < 3) return false;
  if (/^(https?:\/\/|www\.)\S+$/.test(text)) return false;
  return !isSensitiveMemoryText(text);
}

interface OpenSegment {
  start: number;
  end: number;
  app: string;
  window: string;
  frames: Frame[];
}

/** Group frames into segments: same app and window, no long gap. */
export function segmentFrames(frames: Frame[], excluded: readonly string[]): OpenSegment[] {
  const segments: OpenSegment[] = [];
  let current: OpenSegment | null = null;
  for (const frame of frames) {
    const at = Date.parse(frame.timestamp);
    if (!Number.isFinite(at)) continue;
    const app = (frame.app ?? "").replace(/\.exe$/i, "");
    const window = (frame.window ?? "").trim();
    if (skippedWindow(app, window) || isExcluded({ appName: frame.app, windowName: frame.window }, excluded)) {
      current = null;
      continue;
    }
    if (current && current.app === app && current.window === window && at - current.end <= SEGMENT_GAP_MS) {
      current.end = at;
      current.frames.push(frame);
      continue;
    }
    current = { start: at, end: at, app, window, frames: [frame] };
    segments.push(current);
  }
  return segments;
}

/**
 * A segment's text: the distinct useful lines of its frames, in the order
 * first seen, without lines that appear across many windows (app chrome).
 */
export function segmentText(segment: OpenSegment, chrome: ChromeTest = () => false): string {
  const step = Math.max(1, Math.floor(segment.frames.length / MAX_FRAMES_READ_PER_SEGMENT));
  const seen = new Set<string>();
  const kept: string[] = [];
  let size = 0;
  const title = norm(segment.window);
  for (let index = 0; index < segment.frames.length && size < SEGMENT_TEXT_CHARACTERS; index += step) {
    const text = (segment.frames[index]!.text ?? "").slice(0, FRAME_TEXT_CHARACTERS);
    for (const raw of pieces(text)) {
      const line = raw.replace(/\s+/g, " ").trim();
      const key = norm(line);
      if (!key || seen.has(key) || chrome(segment.app, key) || key === title || !usefulLine(line)) continue;
      seen.add(key);
      kept.push(line);
      size += line.length + 1;
      if (size >= SEGMENT_TEXT_CHARACTERS) break;
    }
  }
  return kept.join("\n").slice(0, SEGMENT_TEXT_CHARACTERS);
}

/**
 * Lines an app shows in three or more different windows — menus, toolbars,
 * sidebars, usage meters — learned across syncs and forgotten after a few
 * days. Only short lines are tracked: page content is rarely short and
 * identical across pages.
 */
function learnChrome(userId: number, segments: OpenSegment[], database: Database.Database): ChromeTest {
  const read = database.prepare("SELECT windows FROM activity_memory_lines WHERE user_id = ? AND app = ? AND key = ?").pluck();
  const write = database.prepare(`
    INSERT INTO activity_memory_lines (user_id, app, key, windows, seen_at) VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, app, key) DO UPDATE SET windows = excluded.windows, seen_at = excluded.seen_at
  `);
  const chrome = new Set<string>();
  const newlyChrome = new Set<string>();
  const sampled = new Set<string>();
  for (const segment of segments) {
    if (sampled.has(`${segment.app}\u0000${segment.window}`)) continue;
    sampled.add(`${segment.app}\u0000${segment.window}`);
    const sample = segment.frames[Math.floor(segment.frames.length / 2)]!;
    const keys = new Set(pieces((sample.text ?? "").slice(0, FRAME_TEXT_CHARACTERS)).map(norm)
      .filter((key) => key && key.length <= CHROME_LINE_CHARACTERS));
    for (const key of keys) {
      const windows = ((read.get(userId, segment.app, key) as string | undefined) ?? "").split("\u0001").filter(Boolean);
      if (windows.length >= 3) {
        chrome.add(key);
        continue;
      }
      if (windows.includes(segment.window)) continue;
      windows.push(segment.window);
      write.run(userId, segment.app, key, windows.join("\u0001"));
      if (windows.length >= 3) {
        chrome.add(key);
        newlyChrome.add(`${segment.app}\u0000${key}`);
      }
    }
  }
  // A line recognized as chrome only now was stored as content in the
  // visits that came first; take it out of those too.
  if (newlyChrome.size && segments.length) {
    const since = sql(new Date(segments[0]!.start - 3 * DAY_MS));
    const rows = database.prepare("SELECT id, app, window, text FROM activity_memory_segments WHERE user_id = ? AND ended_at >= ?")
      .all(userId, since) as Array<{ id: number; app: string; window: string; text: string }>;
    const update = database.prepare("UPDATE activity_memory_segments SET text = ? WHERE id = ?");
    const ftsDelete = database.prepare("DELETE FROM activity_memory_segments_fts WHERE rowid = ?");
    const ftsInsert = database.prepare("INSERT INTO activity_memory_segments_fts (rowid, window, text) VALUES (?, ?, ?)");
    for (const row of rows) {
      const lines = row.text.split("\n");
      const kept = lines.filter((line) => !newlyChrome.has(`${row.app}\u0000${norm(line)}`));
      if (kept.length === lines.length) continue;
      const text = kept.join("\n");
      update.run(text, row.id);
      ftsDelete.run(row.id);
      ftsInsert.run(row.id, row.window, text);
    }
  }
  database.prepare("DELETE FROM activity_memory_lines WHERE user_id = ? AND seen_at < datetime('now', '-4 days')").run(userId);
  // Chrome met in frames other than the sampled ones is found by lookup.
  const known = database.prepare(
    "SELECT 1 FROM activity_memory_lines WHERE user_id = ? AND app = ? AND key = ? AND windows LIKE '%' || char(1) || '%' || char(1) || '%'",
  ).pluck();
  return (app, key) => chrome.has(key) || (key.length <= CHROME_LINE_CHARACTERS && Boolean(known.get(userId, app, key)));
}

type ChromeTest = (app: string, key: string) => boolean;

function openRecallDatabase(): BetterSqlite3.Database | null {
  const directory = getRecallConfig().dataDir;
  const file = path.join(directory, "db.sqlite");
  if (lstatSync(path.join(directory, "db.sqlite.quarantine.json"), { throwIfNoEntry: false })) return null;
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  return new BetterSqlite3(file, { readonly: true, fileMustExist: true, timeout: 0 });
}

const syncing = new Set<number>();

/**
 * Read Recall frames captured since the last sync into segments. Cheap: one
 * indexed range read of Recall's database and line splitting; no model.
 * `frames` is for tests. Returns the number of segments written or extended.
 */
export function syncActivityMemory(
  userId: number,
  options: { database?: Database.Database; frames?: Frame[]; now?: Date } = {},
): number {
  const database = options.database ?? db;
  if (!options.frames && !activityMemoryAllowed(userId)) return 0;
  if (syncing.has(userId)) return 0;
  syncing.add(userId);
  let recall: BetterSqlite3.Database | null = null;
  try {
    ensureActivityMemorySchema(database);
    const now = options.now ?? new Date();
    const state = database.prepare("SELECT synced_through FROM activity_memory_state WHERE user_id = ?")
      .pluck().get(userId) as string | null | undefined;
    // The watermark is Recall's own stamp of the last frame read, compared as text.
    const since = state ?? new Date(now.getTime() - FIRST_SYNC_HOURS * 3_600_000).toISOString().slice(0, 19);
    let frames = options.frames;
    if (!frames) {
      recall = openRecallDatabase();
      if (!recall) return 0;
      // Recall stores UTC ISO stamps; compare on the text prefix the index covers.
      frames = recall.prepare(`
        SELECT timestamp, app_name AS app, window_name AS window,
               coalesce(nullif(full_text, ''), accessibility_text, '') AS text
          FROM frames
         WHERE timestamp > ? AND (focused IS NULL OR focused = 1)
         ORDER BY timestamp
         LIMIT ${MAX_FRAMES_PER_SYNC}
      `).all(since) as Frame[];
    }
    if (!frames.length) return 0;
    const excluded = getRecallSettings(userId).excludedWindows;
    const segments = segmentFrames(frames, excluded);
    const insert = database.prepare(`
      INSERT INTO activity_memory_segments (user_id, started_at, ended_at, app, window, frames, text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const extend = database.prepare("UPDATE activity_memory_segments SET ended_at = ?, frames = ?, text = ? WHERE id = ?");
    const ftsDelete = database.prepare("DELETE FROM activity_memory_segments_fts WHERE rowid = ?");
    const ftsInsert = database.prepare("INSERT INTO activity_memory_segments_fts (rowid, window, text) VALUES (?, ?, ?)");
    let written = 0;
    const throughFrame = frames.at(-1)!.timestamp;
    database.transaction(() => {
      const chrome = learnChrome(userId, segments, database);
      // One visit per window: going back to a window within VISIT_GAP_MS
      // (switching between a document and a chat, say) continues its visit
      // instead of starting a new one.
      const firstAt = segments[0] ? sql(new Date(segments[0].start - VISIT_GAP_MS)) : sql(now);
      const visits = new Map<string, { id: number; end: number; frames: number; text: string }>();
      for (const row of database.prepare(`
        SELECT id, ended_at AS endedAt, app, window, frames, text
          FROM activity_memory_segments WHERE user_id = ? AND ended_at >= ? ORDER BY ended_at
      `).all(userId, firstAt) as Array<{ id: number; endedAt: string; app: string; window: string; frames: number; text: string }>) {
        visits.set(`${row.app}\u0000${row.window}`, { id: row.id, end: fromSql(row.endedAt).getTime(), frames: row.frames, text: row.text });
      }
      const changed = new Set<number>();
      for (const segment of segments) {
        const text = segmentText(segment, chrome);
        const key = `${segment.app}\u0000${segment.window}`;
        const visit = visits.get(key);
        if (visit && segment.start - visit.end <= VISIT_GAP_MS) {
          visit.end = Math.max(visit.end, segment.end);
          visit.frames += segment.frames.length;
          visit.text = mergeText(visit.text, text);
          extend.run(sql(new Date(visit.end)), visit.frames, visit.text, visit.id);
          changed.add(visit.id);
          continue;
        }
        // A glance (a few seconds in a window) with nothing on it is noise.
        if ((segment.end - segment.start) / 1000 < MIN_SEGMENT_SECONDS && text.length < 200) continue;
        const info = insert.run(userId, sql(new Date(segment.start)), sql(new Date(segment.end)),
          segment.app, segment.window, segment.frames.length, text);
        const id = Number(info.lastInsertRowid);
        visits.set(key, { id, end: segment.end, frames: segment.frames.length, text });
        changed.add(id);
      }
      for (const id of changed) {
        const row = database.prepare("SELECT window, text FROM activity_memory_segments WHERE id = ?").get(id) as { window: string; text: string };
        ftsDelete.run(id);
        ftsInsert.run(id, row.window, row.text);
      }
      written = changed.size;
      database.prepare(`
        INSERT INTO activity_memory_state (user_id, synced_through) VALUES (?, ?)
        ON CONFLICT(user_id) DO UPDATE SET synced_through = excluded.synced_through
      `).run(userId, throughFrame);
    })();
    return written;
  } catch (error) {
    console.warn("[activity-memory] sync skipped", error instanceof Error ? error.message : String(error));
    return 0;
  } finally {
    try { recall?.close(); } catch { /* already closed */ }
    syncing.delete(userId);
  }
}

function mergeText(before: string, after: string): string {
  const seen = new Set(before.split("\n").map(norm));
  const added = after.split("\n").filter((line) => line && !seen.has(norm(line)));
  return [before, ...added].filter(Boolean).join("\n").slice(0, SEGMENT_TEXT_CHARACTERS);
}

// ------------------------------------------------------- 2. hourly digests

const DIGEST_SYSTEM = [
  "You keep a person's short-term memory of what they did on their computer.",
  "You get the windows they had open during one hour, with the time and the text that was on screen.",
  "Write what they were doing and reading, as a few short dated lines, most important first. Be specific: the document, page, video or site, its topic, and the particular facts, names, numbers or questions on screen that they would want to recall later.",
  "Skip window chrome, ads, and anything that looks like a password, key, or private message content from other people.",
  "Return only JSON: {\"lines\": [\"14:05–14:20 Read the Garden page 'Signals and systems' about ...\", ...]} with at most 8 lines.",
].join("\n");

function hourOf(stamp: string): string {
  return stamp.slice(0, 13) + ":00:00";
}

/** Local wall-clock time of a stored UTC stamp: the user reads their own day. */
export function clock(stamp: string): string {
  const date = fromSql(stamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function parseLines(text: string, key: string): string[] {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const list = parsed[key];
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => typeof item === "string" ? item : typeof item === "object" && item && "content" in item
        ? `${(item as { date?: string }).date ? (item as { date?: string }).date + ": " : ""}${String((item as { content: unknown }).content)}`
        : "")
      .map((line) => line.trim().slice(0, 400))
      .filter((line) => line && !isSensitiveMemoryText(line));
  } catch {
    return [];
  }
}

/** Digest finished hours that have segments and no digest yet. */
export async function digestActivityHours(
  userId: number,
  complete: NotesCompletion,
  options: { database?: Database.Database; now?: Date; maxCalls?: number } = {},
): Promise<number> {
  const database = options.database ?? db;
  ensureActivityMemorySchema(database);
  const now = options.now ?? new Date();
  // An hour is finished once nothing in it can still be extended.
  const openHour = hourOf(sql(new Date(now.getTime() - SEGMENT_GAP_MS)));
  const hours = database.prepare(`
    SELECT DISTINCT substr(s.started_at, 1, 13) || ':00:00' AS hour
      FROM activity_memory_segments s
     WHERE s.user_id = ? AND substr(s.started_at, 1, 13) || ':00:00' < ?
       AND NOT EXISTS (SELECT 1 FROM activity_memory_digests d WHERE d.user_id = s.user_id AND d.hour = substr(s.started_at, 1, 13) || ':00:00')
     ORDER BY hour DESC
     LIMIT ?
  `).pluck().all(userId, openHour, options.maxCalls ?? 3) as string[];
  let done = 0;
  for (const hour of hours) {
    const segments = segmentsBetween(userId, hour, sql(new Date(fromSql(hour).getTime() + 3_600_000)), database);
    if (!segments.length) continue;
    const perSegment = Math.max(600, Math.floor(DIGEST_INPUT_CHARACTERS / segments.length));
    const user = segments.map((segment) =>
      `## ${clock(segment.startedAt)}–${clock(segment.endedAt)} ${segment.app} — ${segment.window}\n${segment.text.slice(0, perSegment)}`,
    ).join("\n\n").slice(0, DIGEST_INPUT_CHARACTERS + 2_000);
    let lines: string[] = [];
    try {
      lines = parseLines(await complete({ system: DIGEST_SYSTEM, user: `Hour starting ${clock(hour)} local time on ${hour.slice(0, 10)}.\n\n${user}` }), "lines");
    } catch {
      lines = [];
    }
    // No model, or nothing parsed: the windows themselves are the digest.
    if (!lines.length) lines = plainLines(segments);
    database.prepare("INSERT OR REPLACE INTO activity_memory_digests (user_id, hour, summary) VALUES (?, ?, ?)")
      .run(userId, hour, lines.join("\n"));
    done += 1;
  }
  return done;
}

function plainLines(segments: ActivitySegment[]): string[] {
  return segments
    .filter((segment) => fromSql(segment.endedAt).getTime() - fromSql(segment.startedAt).getTime() >= 60_000 || segment.text.length > 400)
    .slice(0, 12)
    .map((segment) => `${clock(segment.startedAt)}–${clock(segment.endedAt)} ${segment.app}: ${segment.window}`);
}

function segmentsBetween(userId: number, from: string, to: string, database: Database.Database): ActivitySegment[] {
  return database.prepare(`
    SELECT id, started_at AS startedAt, ended_at AS endedAt, app, window, text
      FROM activity_memory_segments
     WHERE user_id = ? AND started_at >= ? AND started_at < ?
     ORDER BY started_at
  `).all(userId, from, to) as ActivitySegment[];
}

// ------------------------------------------------- 3. consolidate to long-term

const CONSOLIDATE_SYSTEM = [
  "You move a person's short-term memory of one day on their computer into long-term memory.",
  "You get that day's hourly notes of what they did and read. Write the things worth remembering weeks later: what they worked on, studied or read (with titles and topics), decisions, plans, purchases or bookings they looked at, people and projects involved, and specific facts they looked up.",
  "Merge repeats, drop trivia (idle browsing, window switching, ads). Each note stands alone and names the thing (no 'it', 'this page').",
  "Return only JSON: {\"notes\": [\"Studied Fourier transform properties in the Garden page 'Signals and systems' (convolution theorem, Parseval).\", ...]} with at most 15 notes.",
].join("\n");

/**
 * Days whose end is more than a day ago leave short-term memory: their
 * digests become long-term notes and their raw segments are deleted.
 */
export async function consolidateActivityDays(
  userId: number,
  complete: NotesCompletion | null,
  options: { database?: Database.Database; now?: Date; maxCalls?: number } = {},
): Promise<number> {
  const database = options.database ?? db;
  ensureActivityMemorySchema(database);
  const now = options.now ?? new Date();
  // A day (UTC) is consolidated once its last moment is a full day old.
  const cutoffDay = sql(new Date(now.getTime() - 2 * DAY_MS)).slice(0, 10);
  const days = database.prepare(`
    SELECT DISTINCT substr(started_at, 1, 10) FROM activity_memory_segments
     WHERE user_id = ? AND substr(started_at, 1, 10) <= ?
     ORDER BY 1 LIMIT ?
  `).pluck().all(userId, cutoffDay, options.maxCalls ?? 2) as string[];
  let done = 0;
  for (const day of days) {
    // Any hour of the day not digested yet is digested first (plainly if no model).
    const next = `${day} 23:59:59`;
    if (complete) await digestActivityHours(userId, complete, { database, now: fromSql(next), maxCalls: 24 });
    else await digestActivityHours(userId, async () => "", { database, now: fromSql(next), maxCalls: 24 });
    const digests = database.prepare(`
      SELECT hour, summary FROM activity_memory_digests WHERE user_id = ? AND substr(hour, 1, 10) = ? ORDER BY hour
    `).all(userId, day) as Array<{ hour: string; summary: string }>;
    const text = digests.map((digest) => digest.summary).join("\n");
    let notes: string[] = [];
    if (complete && text.trim()) {
      try {
        notes = parseLines(await complete({ system: CONSOLIDATE_SYSTEM, user: `Day: ${day}\n\n${text.slice(0, 16_000)}` }), "notes");
      } catch {
        notes = [];
      }
    }
    // A failed call keeps the day in short-term memory for the next pass,
    // unless it is old enough that waiting would lose nothing more.
    if (!notes.length && complete && text.trim() && day > sql(new Date(now.getTime() - 7 * DAY_MS)).slice(0, 10)) {
      if (!(await modelReachable(complete))) continue;
    }
    if (!notes.length) notes = digests.flatMap((digest) => digest.summary.split("\n")).filter(Boolean).slice(0, 20);
    const insert = database.prepare("INSERT INTO activity_memory_notes (user_id, day, content) VALUES (?, ?, ?)");
    const fts = database.prepare("INSERT INTO activity_memory_notes_fts (rowid, content) VALUES (?, ?)");
    database.transaction(() => {
      for (const note of notes) {
        const info = insert.run(userId, day, note);
        fts.run(Number(info.lastInsertRowid), note);
      }
      const ids = database.prepare("SELECT id FROM activity_memory_segments WHERE user_id = ? AND substr(started_at, 1, 10) = ?")
        .pluck().all(userId, day) as number[];
      const dropFts = database.prepare("DELETE FROM activity_memory_segments_fts WHERE rowid = ?");
      for (const id of ids) dropFts.run(id);
      database.prepare("DELETE FROM activity_memory_segments WHERE user_id = ? AND substr(started_at, 1, 10) = ?").run(userId, day);
      database.prepare("DELETE FROM activity_memory_digests WHERE user_id = ? AND substr(hour, 1, 10) = ?").run(userId, day);
      database.prepare(`
        INSERT INTO activity_memory_state (user_id, consolidated_through) VALUES (?, ?)
        ON CONFLICT(user_id) DO UPDATE SET consolidated_through = max(coalesce(consolidated_through, ''), excluded.consolidated_through)
      `).run(userId, day);
    })();
    done += 1;
  }
  return done;
}

async function modelReachable(complete: NotesCompletion): Promise<boolean> {
  try {
    return Boolean((await complete({ system: "Reply with {\"ok\":true}.", user: "ping" })).trim());
  } catch {
    return false;
  }
}

// ------------------------------------------------------------- scheduling

const pipeline = globalThis as typeof globalThis & {
  __breadboardActivityMemory?: Map<number, ReturnType<typeof setTimeout>>;
  __breadboardActivityMemoryRunning?: Set<number>;
};

/** Run the whole pipeline once for a user, in the background. */
export async function runActivityMemoryPipeline(
  userId: number,
  complete: NotesCompletion | null,
  options: { database?: Database.Database; now?: Date } = {},
): Promise<void> {
  const running = (pipeline.__breadboardActivityMemoryRunning ??= new Set());
  if (running.has(userId) || !activityMemoryAllowed(userId)) return;
  running.add(userId);
  try {
    syncActivityMemory(userId, options);
    if (complete) await digestActivityHours(userId, complete, options);
    await consolidateActivityDays(userId, complete, options);
  } catch (error) {
    console.warn("[activity-memory] pipeline skipped", error instanceof Error ? error.message : String(error));
  } finally {
    running.delete(userId);
  }
}

/**
 * Keep a user's activity memory moving while the dashboard runs: now, then
 * every 15 minutes. Called after each turn; repeated calls only keep one timer.
 */
export function scheduleActivityMemory(userId: number): void {
  if (!activityMemoryAllowed(userId)) return;
  const timers = (pipeline.__breadboardActivityMemory ??= new Map());
  if (timers.has(userId)) return;
  const tick = async () => {
    if (!activityMemoryAllowed(userId)) {
      timers.delete(userId);
      return;
    }
    const [{ backgroundNotesCompletion, historyNotesEnabled }, { memoryExtractionEnabled }] = await Promise.all([
      import("../conversations/history-notes.ts"),
      import("../mem0/conversation-extraction.ts"),
    ]);
    // Model digests follow the same Settings → Memory switch as chat notes;
    // without it the windows and times still move to long-term memory.
    const withModel = historyNotesEnabled() && memoryExtractionEnabled(userId);
    await runActivityMemoryPipeline(userId, withModel ? backgroundNotesCompletion(userId) : null)
      .catch(() => undefined);
    const timer = setTimeout(tick, 15 * 60_000);
    timer.unref?.();
    timers.set(userId, timer);
  };
  const first = setTimeout(tick, 5_000);
  first.unref?.();
  timers.set(userId, first);
}

// ------------------------------------------------------------------ reads

function ftsMatch(terms: string[]): string {
  return terms.map((term) => `"${term.replace(/"/g, "")}"`).join(" OR ");
}

/** Long-term notes consolidated from screen activity, best match first. */
export function searchActivityNotes(
  userId: number,
  terms: string[],
  database: Database.Database = db,
  limit = 20,
  span?: { from: string; to: string } | null,
): ActivityNote[] {
  if (!terms.length) return [];
  try {
    ensureActivityMemorySchema(database);
    return database.prepare(`
      SELECT n.id, n.day, n.content FROM activity_memory_notes_fts f
        JOIN activity_memory_notes n ON n.id = f.rowid
       WHERE activity_memory_notes_fts MATCH ? AND n.user_id = ?
         ${span ? "AND n.day >= ? AND n.day <= ?" : ""}
       ORDER BY f.rank LIMIT ${limit}
    `).all(ftsMatch(terms), userId, ...(span ? [span.from, span.to] : [])) as ActivityNote[];
  } catch {
    return [];
  }
}

/** Short-term segments whose window or text match, newest first. */
export function searchActivitySegments(
  userId: number,
  terms: string[],
  database: Database.Database = db,
  limit = 4,
  since?: string,
  until?: string,
): ActivitySegment[] {
  if (!terms.length) return [];
  try {
    ensureActivityMemorySchema(database);
    // Best text matches first, then nudged toward the most recent: "the part
    // I was reading" is usually the latest place the words were on screen.
    const rows = database.prepare(`
      SELECT s.id, s.started_at AS startedAt, s.ended_at AS endedAt, s.app, s.window, s.text
        FROM activity_memory_segments_fts f
        JOIN activity_memory_segments s ON s.id = f.rowid
       WHERE activity_memory_segments_fts MATCH ? AND s.user_id = ?
         ${since ? "AND s.ended_at >= ?" : ""} ${until ? "AND s.started_at <= ?" : ""}
       ORDER BY bm25(activity_memory_segments_fts, 4.0, 1.0) LIMIT ${limit * 3}
    `).all(ftsMatch(terms), userId, ...(since ? [since] : []), ...(until ? [until] : [])) as ActivitySegment[];
    const latest = rows.reduce((max, row) => row.endedAt > max ? row.endedAt : max, "");
    const age = (row: ActivitySegment) => (fromSql(latest).getTime() - fromSql(row.endedAt).getTime()) / 3_600_000;
    return rows
      .map((row, rank) => ({ row, score: rank + age(row) / 2 }))
      .sort((left, right) => left.score - right.score)
      .slice(0, limit)
      .map(({ row }) => row);
  } catch {
    return [];
  }
}

export function recentActivitySegments(
  userId: number,
  database: Database.Database = db,
  hours = SHORT_TERM_HOURS,
  now = new Date(),
): ActivitySegment[] {
  try {
    ensureActivityMemorySchema(database);
    return database.prepare(`
      SELECT id, started_at AS startedAt, ended_at AS endedAt, app, window, text
        FROM activity_memory_segments
       WHERE user_id = ? AND ended_at >= ? AND started_at <= ?
       ORDER BY started_at
    `).all(userId, sql(new Date(now.getTime() - hours * 3_600_000)), sql(now)) as ActivitySegment[];
  } catch {
    return [];
  }
}

export function recentActivityDigests(
  userId: number,
  database: Database.Database = db,
  since: string,
  until = sql(new Date()),
): Array<{ hour: string; summary: string }> {
  try {
    ensureActivityMemorySchema(database);
    return database.prepare("SELECT hour, summary FROM activity_memory_digests WHERE user_id = ? AND hour >= ? AND hour <= ? ORDER BY hour")
      .all(userId, since, until) as Array<{ hour: string; summary: string }>;
  } catch {
    return [];
  }
}

/** Remove everything activity memory holds for a user (Settings → Memory). */
export function clearActivityMemory(userId: number, database: Database.Database = db): void {
  ensureActivityMemorySchema(database);
  database.transaction(() => {
    database.prepare("DELETE FROM activity_memory_segments_fts WHERE rowid IN (SELECT id FROM activity_memory_segments WHERE user_id = ?)").run(userId);
    database.prepare("DELETE FROM activity_memory_notes_fts WHERE rowid IN (SELECT id FROM activity_memory_notes WHERE user_id = ?)").run(userId);
    database.prepare("DELETE FROM activity_memory_segments WHERE user_id = ?").run(userId);
    database.prepare("DELETE FROM activity_memory_notes WHERE user_id = ?").run(userId);
    database.prepare("DELETE FROM activity_memory_digests WHERE user_id = ?").run(userId);
    // Keep the sync watermark: cleared history is not read back in.
  })();
}
