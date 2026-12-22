// Meaning search over the user's chat history, beside the keyword index.
//
// history-recall.ts finds a message by its words. "What kitchen appliance did
// I buy?" misses "I just got a smoker today"; a vector from a small local
// model (bge-small, ONNX on the CPU inside ChatMock) can find it. Agent Zero
// reports about two LongMemEval points from adding this to lexical search.
//
// Two things are embedded:
//  - dated notes (history-notes.ts): one fact each, so a fact said in passing
//    inside a long message about something else gets a vector of its own;
//  - messages: whole turns (opt-in, see VECTOR_KINDS; they measured worse).
//
// Cost is kept off the turn and spread out:
//  - Each item is embedded once, in the background, newest first, a small
//    batch at a time with a pause between batches, one user at a time. A long
//    history fills over minutes instead of pinning the CPU on first use.
//  - A turn embeds only its own question (~50 ms) and gives up after a short
//    timeout; recall then runs on words alone, as it did before.
//  - Vectors live in SQLite as float32 and in memory as int8 (384 bytes per
//    item), loaded once per user and kept in step with new rows.
//
// On by default wherever local embeddings are; BREADBOARD_EMBEDDINGS=off or
// BREADBOARD_HISTORY_VECTORS=off turns it off.

import type Database from "better-sqlite3";
import db from "../db.ts";
import { embedTexts, embeddingSettings } from "../embeddings.ts";

/** Texts → vectors. Injectable so tests and the benchmark can cache or fake it. */
export type EmbedFunction = (texts: string[], options?: { timeoutMs?: number }) => Promise<number[][]>;
export type VectorKind = "note" | "message";
// Notes only by default. On a LongMemEval sample (84 questions, 2026-12-05)
// note vectors lifted retrieval from 88.9% to 90.3% (all evidence found);
// adding message vectors dropped it back to 88.9%: whole turns are long and
// topical, so they outrank the turn that holds the aside. Notes are also far
// fewer than messages, so the background fill costs a fraction of the CPU.
// BREADBOARD_HISTORY_VECTORS=all embeds messages too.
export const VECTOR_KINDS: VectorKind[] =
  /^all$/i.test(process.env.BREADBOARD_HISTORY_VECTORS?.trim() ?? "") ? ["note", "message"] : ["note"];

const TEXT_CHARACTERS = 1_500; // bge-small reads ~512 tokens; the rest is not seen
const FILL_BATCH = 16;
const FILL_PAUSE_MS = 3_000;
const FAILURE_BACKOFF_MS = 10 * 60_000;
const QUERY_TIMEOUT_MS = 1_500;
const DEFAULT_CANDIDATES = 80;

function off(env: NodeJS.ProcessEnv): boolean {
  const value = (env.BREADBOARD_HISTORY_VECTORS ?? "").trim().toLowerCase();
  return value === "off" || value === "0" || value === "false";
}

export function historyVectorsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !off(env) && Boolean(embeddingSettings(env).model);
}

/** The model the stored vectors were made with; a change re-embeds. */
function vectorModel(): string {
  return embeddingSettings().model;
}

export function defaultEmbed(): EmbedFunction {
  const settings = embeddingSettings();
  return async (texts, options = {}) => (await embedTexts(texts, settings, { timeoutMs: options.timeoutMs })).vectors;
}

function ensureTable(database: Database.Database): void {
  // PRAGMA data_version advances for unrelated workers too. Two small
  // counters count only committed vector writes, including older clients
  // and SQL run on a different connection. They contain no account data.
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversation_history_vectors (
      kind TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      model TEXT NOT NULL,
      stamp TEXT NOT NULL,
      vector BLOB NOT NULL,
      PRIMARY KEY (kind, item_id)
    );
    CREATE INDEX IF NOT EXISTS conversation_history_vectors_user ON conversation_history_vectors(user_id, kind, model);
    CREATE TABLE IF NOT EXISTS conversation_history_vector_versions (
      kind TEXT PRIMARY KEY, version INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS history_vector_insert AFTER INSERT ON conversation_history_vectors BEGIN
      INSERT INTO conversation_history_vector_versions VALUES (NEW.kind, 1)
        ON CONFLICT(kind) DO UPDATE SET version = version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS history_vector_delete AFTER DELETE ON conversation_history_vectors BEGIN
      INSERT INTO conversation_history_vector_versions VALUES (OLD.kind, 1)
        ON CONFLICT(kind) DO UPDATE SET version = version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS history_vector_update AFTER UPDATE ON conversation_history_vectors BEGIN
      INSERT INTO conversation_history_vector_versions VALUES (OLD.kind, 1)
        ON CONFLICT(kind) DO UPDATE SET version = version + 1;
      INSERT INTO conversation_history_vector_versions SELECT NEW.kind, 1 WHERE NEW.kind <> OLD.kind
        ON CONFLICT(kind) DO UPDATE SET version = version + 1;
    END;
  `);
}

function hasNotes(database: Database.Database): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_history_notes'").get());
}

function unit(vector: ArrayLike<number>): Float32Array {
  let norm = 0;
  for (let index = 0; index < vector.length; index += 1) norm += vector[index]! * vector[index]!;
  const scale = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  return Float32Array.from(vector, (value) => value * scale);
}

// Readable chats only: the same surfaces and exclusions recall reads.
const READABLE = `c.temporary = 0 AND c.buzz_room_id IS NULL AND c.surface IN ('dashboard_terminal', 'garden_chat')`;

function pendingItems(database: Database.Database, kind: VectorKind, userId: number, model: string, limit: number) {
  if (kind === "note") {
    if (!hasNotes(database)) return [];
    return database.prepare(`
      SELECT n.id, substr(n.content, 1, ${TEXT_CHARACTERS}) AS content, n.created_at AS stamp
        FROM conversation_history_notes n
        JOIN conversations c ON c.id = n.conversation_id
        LEFT JOIN conversation_history_vectors v ON v.kind = 'note' AND v.item_id = n.id
       WHERE c.user_id = ? AND ${READABLE}
         AND (v.item_id IS NULL OR v.model <> ? OR v.stamp <> n.created_at)
       ORDER BY n.id DESC
       LIMIT ?
    `).all(userId, model, limit) as Array<{ id: number; content: string; stamp: string }>;
  }
  return database.prepare(`
    SELECT m.id, substr(m.content, 1, ${TEXT_CHARACTERS}) AS content, coalesce(m.updated_at, m.created_at) AS stamp
      FROM conversation_messages m
      JOIN conversations c ON c.id = m.conversation_id
      LEFT JOIN conversation_history_vectors v ON v.kind = 'message' AND v.item_id = m.id
     WHERE c.user_id = ? AND ${READABLE} AND m.status <> 'pending' AND m.content <> ''
       AND (v.item_id IS NULL OR v.model <> ? OR v.stamp <> coalesce(m.updated_at, m.created_at))
     ORDER BY m.id DESC
     LIMIT ?
  `).all(userId, model, limit) as Array<{ id: number; content: string; stamp: string }>;
}

/**
 * Embed up to `limit` of the user's notes and messages that have no vector
 * yet (or an outdated one): notes first, newest first. Returns how many were
 * written.
 */
export async function fillHistoryVectors(
  userId: number,
  options: { database?: Database.Database; embed?: EmbedFunction; model?: string; limit?: number; kinds?: VectorKind[] } = {},
): Promise<number> {
  const database = options.database ?? db;
  const model = options.model ?? vectorModel();
  if (!model) return 0;
  ensureTable(database);
  const limit = options.limit ?? FILL_BATCH;
  const items: Array<{ kind: VectorKind; id: number; content: string; stamp: string }> = [];
  for (const kind of options.kinds ?? VECTOR_KINDS) {
    if (items.length >= limit) break;
    items.push(...pendingItems(database, kind, userId, model, limit - items.length).map((row) => ({ kind, ...row })));
  }
  if (!items.length) return 0;
  const embed = options.embed ?? defaultEmbed();
  const vectors = await embed(items.map((item) => item.content));
  const write = database.prepare(`
    INSERT INTO conversation_history_vectors(kind, item_id, user_id, model, stamp, vector) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, item_id) DO UPDATE SET user_id = excluded.user_id, model = excluded.model,
      stamp = excluded.stamp, vector = excluded.vector
  `);
  database.transaction(() => {
    items.forEach((item, index) => {
      const vector = unit(vectors[index]!);
      write.run(item.kind, item.id, userId, model, item.stamp, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
    });
  })();
  return items.length;
}

// One background filler for the whole app: users wait their turn, so several
// active users never multiply the load.
const queued = new Set<number>();
let filling = false;
let failedAt = 0;

/** Fill the user's missing vectors in the background, gently. Safe to call on every turn. */
export function scheduleHistoryVectors(userId: number): void {
  if (!historyVectorsEnabled() || Date.now() - failedAt < FAILURE_BACKOFF_MS) return;
  queued.add(userId);
  if (filling) return;
  filling = true;
  void (async () => {
    try {
      while (queued.size) {
        const next = queued.values().next().value as number;
        let written = FILL_BATCH;
        while (written === FILL_BATCH) {
          written = await fillHistoryVectors(next);
          if (written) await new Promise((resolve) => setTimeout(resolve, FILL_PAUSE_MS).unref?.());
        }
        queued.delete(next);
      }
    } catch {
      // ChatMock not running, or no local model: retry later, words still work.
      failedAt = Date.now();
      queued.clear();
    } finally {
      filling = false;
    }
  })();
}

// A query may still be awaiting its embedding when a newer search reads a
// committed batch. Each entry owns its IDs and an immutable prefix of the
// matrix. A later append may write past that prefix, never into it.
interface Loaded {
  model: string;
  version: number;
  rows: number;
  lastRowId: number;
  ids: Float64Array;
  matrix: Int8Array;
  dimension: number;
}
const loaded = new WeakMap<Database.Database, Map<string, Loaded>>();
function load(
  database: Database.Database, userId: number, kind: VectorKind, model: string, version: number, cacheable: boolean,
): Loaded | null {
  const key = `${userId}:${kind}`;
  const cached = cacheable ? loaded.get(database)?.get(key) : undefined;
  if (cached?.model === model && cached.version === version) return cached.ids.length ? cached : null;

  const scope = "FROM conversation_history_vectors WHERE user_id = ? AND kind = ? AND model = ?";
  const count = database.prepare("SELECT count(*) " + scope).pluck().get(userId, kind, model) as number;
  // A single write can add at most one row to this scope. If the count grew
  // by exactly the write count, every write added a row. A change to an old
  // vector, a deletion or a write for another user forces a full refresh.
  const append = cached?.model === model && count > cached.rows && Number.isSafeInteger(cached.lastRowId)
    && Number.isSafeInteger(version) && count - cached.rows === version - cached.version;

  function read(prior?: Loaded): Loaded {
    // Stream one row at a time. Holding on to all the float blobs as well
    // would cost four times the final matrix before per-row copies.
    const ids = new Float64Array(count);
    let dimension = prior?.dimension ?? 0;
    let index = prior?.ids.length ?? 0;
    let seen = prior?.rows ?? 0;
    let lastRowId = prior?.lastRowId ?? 0;
    let matrix = prior?.matrix ?? new Int8Array(0);
    if (prior) {
      ids.set(prior.ids);
      if (count * dimension > matrix.length) {
        // Only a growing matrix needs space for future background batches.
        // Leave at most 1/8 extra, capped at 128 KiB per active index.
        const spare = Math.min(Math.floor(count / 8), Math.floor(131_072 / dimension));
        matrix = new Int8Array((count + spare) * dimension);
        matrix.set(prior.matrix.subarray(0, index * dimension));
      }
    }
    const sql = "SELECT item_id AS id, vector, rowid AS position " + scope
      + (prior ? " AND rowid > ?" : "") + " ORDER BY rowid";
    const rows = database.prepare(sql).iterate(userId, kind, model, ...(prior ? [prior.lastRowId] : []));
    for (const { id, vector: blob, position } of rows as Iterable<{ id: number; vector: Buffer; position: number }>) {
      seen++;
      lastRowId = position;
      if (!blob.byteLength || blob.byteLength % 4) continue;
      if (!dimension) {
        dimension = blob.byteLength / 4;
        matrix = new Int8Array(count * dimension);
      }
      if (blob.byteLength !== dimension * 4) continue;
      const vector = blob.byteOffset % 4 === 0
        ? new Float32Array(blob.buffer, blob.byteOffset, dimension)
        : new Float32Array(Uint8Array.from(blob).buffer);
      ids[index] = id;
      for (let d = 0; d < dimension; d++) matrix[index * dimension + d] = Math.round(vector[d]! * 127);
      index++;
    }
    // An explicit older rowid or a move between scopes can insert before
    // our cursor. Rebuild in row order to preserve exact tie breaking.
    if (prior && seen !== count) return read();
    return { model, version, rows: count, lastRowId, ids: ids.subarray(0, index), matrix, dimension };
  }
  const entry = read(append ? cached : undefined);
  if (cacheable) {
    const map = loaded.get(database) ?? new Map<string, Loaded>();
    map.set(key, entry);
    loaded.set(database, map);
  }
  return entry.ids.length ? entry : null;
}

function nearest(index: Loaded, probe: Float32Array, limit: number): number[] {
  const { ids, matrix, dimension } = index;
  const top: Array<{ id: number; score: number }> = [];
  for (let row = 0; row < ids.length; row += 1) {
    let score = 0;
    const offset = row * dimension;
    for (let d = 0; d < dimension; d += 1) score += probe[d]! * matrix[offset + d]!;
    if (top.length < limit) {
      top.push({ id: ids[row]!, score });
      if (top.length === limit) top.sort((a, b) => b.score - a.score);
    } else if (score > top[limit - 1]!.score) {
      top[limit - 1] = { id: ids[row]!, score };
      for (let at = limit - 1; at > 0 && top[at]!.score > top[at - 1]!.score; at -= 1) {
        [top[at], top[at - 1]] = [top[at - 1]!, top[at]!];
      }
    }
  }
  return top.sort((a, b) => b.score - a.score).map((entry) => entry.id);
}

export type VectorMatches = Record<VectorKind, number[]>;

/**
 * The user's notes and messages closest in meaning to `query`, best first.
 * Empty lists when nothing is embedded yet, embeddings are off, or the query
 * cannot be embedded in time.
 */
export async function vectorHistorySearch(
  userId: number,
  query: string,
  options: { database?: Database.Database; embed?: EmbedFunction; model?: string; limit?: number } = {},
): Promise<VectorMatches> {
  const none: VectorMatches = { note: [], message: [] };
  const database = options.database ?? db;
  if (!options.embed && !historyVectorsEnabled()) return none;
  const model = options.model ?? vectorModel();
  if (!query.trim()) return none;
  if (!loaded.has(database)) ensureTable(database);
  // Keep the version, row count and both kinds in one committed snapshot.
  // Never publish the contents of an outer transaction. If it rolls back,
  // another write can reuse the same version number.
  const cacheable = !database.inTransaction;
  const indexes = database.transaction(() => {
    const versions = database.prepare("SELECT kind, version FROM conversation_history_vector_versions")
      .all() as { kind: VectorKind; version: number }[];
    return (["note", "message"] as const).map(kind => [
      kind, load(database, userId, kind, model, versions.find(row => row.kind === kind)?.version ?? 0, cacheable),
    ] as const).filter((entry): entry is readonly [VectorKind, Loaded] => entry[1] !== null);
  }).deferred();
  if (!indexes.length) return none;
  const embed = options.embed ?? defaultEmbed();
  let raw: number[] | undefined;
  try {
    raw = (await embed([query.slice(0, TEXT_CHARACTERS)], { timeoutMs: QUERY_TIMEOUT_MS }))[0];
  } catch {
    return none;
  }
  if (!raw) return none;
  const probe = unit(raw);
  const limit = options.limit ?? DEFAULT_CANDIDATES;
  for (const [kind, index] of indexes) {
    if (probe.length === index.dimension) none[kind] = nearest(index, probe, limit);
  }
  return none;
}

/** Drop vectors of notes and messages that no longer exist (a deleted chat or message). */
export function purgeHistoryVectors(database: Database.Database = db): number {
  ensureTable(database);
  let removed = database.prepare(`
    DELETE FROM conversation_history_vectors
     WHERE kind = 'message' AND NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.id = conversation_history_vectors.item_id)
  `).run().changes;
  if (hasNotes(database)) {
    removed += database.prepare(`
      DELETE FROM conversation_history_vectors
       WHERE kind = 'note' AND NOT EXISTS (SELECT 1 FROM conversation_history_notes n WHERE n.id = conversation_history_vectors.item_id)
    `).run().changes;
  }
  if (removed) loaded.delete(database);
  return removed;
}

/** Forget every stored vector (memory reset). */
export function clearHistoryVectors(userId: number, database: Database.Database = db): void {
  ensureTable(database);
  database.prepare("DELETE FROM conversation_history_vectors WHERE user_id = ?").run(userId);
  loaded.get(database)?.delete(`${userId}:note`);
  loaded.get(database)?.delete(`${userId}:message`);
}
