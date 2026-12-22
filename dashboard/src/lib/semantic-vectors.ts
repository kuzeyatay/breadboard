import type Database from "better-sqlite3";
import { setImmediate as yieldToRequests } from "node:timers/promises";
import type { ChunkRow } from "./semantic-retrieval.ts";
import { VECTOR_RESULT_LIMIT, type VectorHints } from "./semantic-vector-hints.ts";

type StoredVector = { vector_blob?: Uint8Array | null; vector_json?: string | null };

/** A stored vector, from whichever column holds it. */
export function decodeVector(row: StoredVector): ArrayLike<number> {
  const blob = row.vector_blob;
  if (blob && blob.byteLength >= 4) {
    // Copy: a Buffer from SQLite may share a pool and need not be 4-byte aligned.
    const bytes = new Uint8Array(blob.byteLength - (blob.byteLength % 4));
    bytes.set(blob.subarray(0, bytes.byteLength));
    return new Float32Array(bytes.buffer);
  }
  return legacyVector(row.vector_json);
}

// Only borrow while scoring a row. A view returned to the user of storedVector
// could otherwise pin a pooled Buffer, or share mutable data with another read.
function scoringVector(row: StoredVector): ArrayLike<number> {
  const blob = row.vector_blob;
  return blob && blob.byteLength >= 4 && blob.byteOffset % 4 === 0
    ? new Float32Array(blob.buffer, blob.byteOffset, Math.floor(blob.byteLength / 4))
    : decodeVector(row);
}

export function legacyVector(json?: string | null): number[] {
  if (!json) return [];
  try {
    const vector = JSON.parse(json);
    return Array.isArray(vector) && vector.every(Number.isFinite) ? vector : [];
  } catch { return []; }
}

export function cosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  return cosineWithNorm(left, right, norm(left));
}

/** Reuse the query magnitude, keeping the original floating-point order. */
export function vectorScorer(query: ArrayLike<number>) {
  const queryNorm = norm(query);
  return (vector: ArrayLike<number>) => cosineWithNorm(query, vector, queryNorm);
}

function norm(vector: ArrayLike<number>) {
  let squared = 0;
  for (let i = 0; i < vector.length; i++) squared += vector[i] * vector[i];
  return Math.sqrt(squared);
}

function cosineWithNorm(left: ArrayLike<number>, right: ArrayLike<number>, leftNorm: number) {
  if (left.length !== right.length) return 0;
  let dot = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    rightNorm += right[index] * right[index];
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (leftNorm * Math.sqrt(rightNorm));
}

// Finish each SQLite statement before yielding so other requests can write or
// close their transactions while a large Garden is being scored.
export async function* gardenChunkBatches<T extends { id: string }>(read: (after: string, limit: number) => T[]) {
  const size = 128;
  let after = '';
  for (;;) {
    const rows = read(after, size);
    yield rows;
    if (rows.length < size) return;
    after = rows[rows.length - 1].id;
    await yieldToRequests();
  }
}

export interface VectorQuery { gardens: string[]; model: string; queryVector: number[] }

export async function readVectorCandidates(database: Database.Database, { gardens, model, queryVector }: VectorQuery, isolatedReader = false, hints?: VectorHints): Promise<ChunkRow[]> {
  if (!queryVector.length || !gardens.length) return [];
  const scoreVector = vectorScorer(queryVector);
  const gardenOrder = new Map([...new Set(gardens)].map((garden, index) => [garden, index]));
  type VectorRow = { id: string; garden_slug: string; content_hash: string; vector_json: string | null; vector_blob: Uint8Array | null };
  type Match = { id: string; garden: string; hash: string; score: number; gardenOrder: number };
  const best: Match[] = [];
  const compare = (a: Match, b: Match) => b.score - a.score || a.gardenOrder - b.gardenOrder ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const consider = (row: VectorRow, collect?: ReturnType<VectorHints["collect"]>) => {
    if (!row.vector_blob && !row.vector_json) return;
    const vector = scoringVector(row);
    collect?.add(row.garden_slug, row.id, vector);
    const score = scoreVector(vector);
    if (!(score > 0) || (best.length === VECTOR_RESULT_LIMIT && score < best[VECTOR_RESULT_LIMIT - 1].score)) return;
    const match = { id: row.id, garden: row.garden_slug, hash: row.content_hash, score, gardenOrder: gardenOrder.get(row.garden_slug)! };
    if (best.length === VECTOR_RESULT_LIMIT && compare(match, best[VECTOR_RESULT_LIMIT - 1]) >= 0) return;
    best.push(match);
    best.sort(compare);
    if (best.length > VECTOR_RESULT_LIMIT) best.pop();
  };
  const columns = "c.id, c.garden_slug, c.content_hash, e.vector_json, e.vector_blob";
  const ids = [...gardenOrder.keys()];
  const possible = isolatedReader && hints?.candidates(ids, queryVector);
  if (possible) {
    const exact = (key: "id" | "rowid") => database.prepare(`SELECT ${columns} FROM semantic_chunks c CROSS JOIN semantic_embedding_cache e
      ON e.content_hash=c.content_hash AND e.model=? WHERE c.${key}=? AND c.garden_slug=?`);
    const byId = exact("id");
    const byRow = possible.some(hit=>typeof hit.id === "number") ? exact("rowid") : undefined;
    for (const {id, slug} of possible) {
      const row = (typeof id === "number" ? byRow! : byId).get(model, id, slug) as VectorRow | undefined;
      if (row) consider(row);
    }
  } else if (isolatedReader) {
    const scope = ids.map(() => "?").join(", ");
    const inScope = database.prepare(`SELECT count(*) FROM semantic_chunks WHERE garden_slug IN (${scope})`).pluck().get(...ids) as number;
    if (!inScope) return [];
    const total = database.prepare("SELECT count(*) FROM semantic_chunks").pluck().get() as number;
    // A broad search on the Windows index spent its entire deadline seeking
    // between large rows in both tables. Scan the blobs in storage order and
    // join only the authorized chunk identities. Small scopes use indexed lookups.
    const broad = inScope * 4 >= total;
    // Newer libraries can join the two existing covering indexes by rowid.
    // Keep passage text off the scan, including when many scores tie. Readers
    // of an older library must never build an index on the request path.
    const indexed = broad && total >= 2_048 && database.prepare(`
      SELECT count(*) FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'semantic_chunks'
        AND name IN ('idx_semantic_chunks_garden_id', 'idx_semantic_chunks_content_hash')
    `).pluck().get() === 2;
    const sql = indexed ? `
      WITH scoped AS MATERIALIZED (
        SELECT rowid AS entry, id, garden_slug FROM semantic_chunks INDEXED BY idx_semantic_chunks_garden_id
         WHERE garden_slug IN (${scope})
      )
      SELECT c.id, c.garden_slug, h.content_hash, e.vector_json, e.vector_blob
      FROM semantic_embedding_cache e NOT INDEXED
      CROSS JOIN semantic_chunks h INDEXED BY idx_semantic_chunks_content_hash ON h.content_hash = e.content_hash
      CROSS JOIN scoped c ON c.entry = h.rowid WHERE e.model = ?` : broad ? `
      WITH scoped AS MATERIALIZED (
        SELECT id, garden_slug, content_hash FROM semantic_chunks NOT INDEXED WHERE garden_slug IN (${scope})
      )
      SELECT ${columns} FROM semantic_embedding_cache e NOT INDEXED
      CROSS JOIN scoped c ON c.content_hash = e.content_hash WHERE e.model = ?` : `
      SELECT ${columns} FROM semantic_chunks c CROSS JOIN semantic_embedding_cache e
      ON e.content_hash = c.content_hash WHERE c.garden_slug IN (${scope}) AND e.model = ?`;
    const collect = hints?.collect(ids, inScope);
    for (const row of database.prepare(sql).iterate(...ids, model)) consider(row as VectorRow,collect);
    collect?.finish();
  } else {
    // When the caller owns the connection, release each statement before yielding.
    const candidates = database.prepare(`SELECT ${columns} FROM semantic_chunks c LEFT JOIN semantic_embedding_cache e
      ON e.content_hash = c.content_hash AND e.model = ?
      WHERE c.garden_slug = ? AND c.id > ? ORDER BY c.id LIMIT ?`);
    for (const garden of gardenOrder.keys()) {
      const batches = gardenChunkBatches((after, size) => candidates.all(model, garden, after, size) as VectorRow[]);
      for await (const batch of batches) {
        for (const row of batch) consider(row);
      }
    }
  }
  const chunkById = database.prepare('SELECT * FROM semantic_chunks WHERE id = ? AND garden_slug = ? AND content_hash = ?');
  return best.map(({ id, garden, hash }) => chunkById.get(id, garden, hash) as ChunkRow | undefined)
    .filter((row): row is ChunkRow => row !== undefined);
}
