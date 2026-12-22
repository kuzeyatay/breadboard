import type Database from "better-sqlite3";

const trackedChanges = [
  ["semantic_chunks", "id, garden_slug, content_hash"],
  ["semantic_embedding_cache", "content_hash, model, vector_json, vector_blob"],
].flatMap(([table, columns]) => ["INSERT", "DELETE", "UPDATE"].map(event => ({
  table, name: `semantic_revision_${table}_${event}`,
  operation: event === "UPDATE" ? "UPDATE OF " + columns : event,
})));
const rowIdTrigger = "semantic_revision_semantic_chunks_ROWID";
const triggerNames = [...trackedChanges.map(c => c.name), rowIdTrigger];

// The worker closes its read-only connection after each job. SQLite's
// data_version is connection-local and changes even on ordinary chat writes.
// Invalidate only when the mapping to a vector or the vector itself changes.
// The random generation distinguishes replacement databases at the same path.
export function ensureVectorRevision(database: Database.Database) {
  if (database.readonly) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS semantic_vector_revision (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), generation TEXT NOT NULL, revision INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO semantic_vector_revision VALUES (1, hex(randomblob(16)), 0);
  `);
  for (const {table, name, operation} of trackedChanges) {
    database.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${operation} ON ${table}
      BEGIN UPDATE semantic_vector_revision SET revision=revision+1 WHERE singleton=1; END`);
  }
  // UPDATE OF rowid alone misses SQL that uses its oid or _rowid_ alias.
  database.exec(`CREATE TRIGGER IF NOT EXISTS ${rowIdTrigger}
    AFTER UPDATE ON semantic_chunks WHEN OLD.rowid IS NOT NEW.rowid
    BEGIN UPDATE semantic_vector_revision SET revision=revision+1 WHERE singleton=1; END`);
}

const ROWS = 256;
const MAX_BYTES = 96 * 1024 * 1024;
const MAX_ID_LENGTH = 128;
const EXACT_LIMIT = 4096;
export const VECTOR_RESULT_LIMIT = 60;

interface Block {
  // The TS scan can reuse text IDs. Native batches carry rowids pinned
  // to this generation, schema and semantic revision.
  ids: (string | number)[];
  matrix: Int8Array;
  scales: Float64Array;
  errors: Float64Array;
}

/**
 * One worker-local, bounded index. Store IDs and rounded directions only.
 * The rounded score is never a search result. Cauchy-Schwarz bounds the
 * error of a dot product with a unit query by the length of the rounding
 * error. If a candidate could equal or beat the 60th best lower bound,
 * the caller must score its original vector, preserving ties and order.
 */
export class VectorHints {
  private byGarden = new Map<string, Block[]>();
  private bytes = 0;
  readonly dimension: number;
  readonly snapshot?: {version: string; schema: number};

  constructor(dimension: number, snapshot?: {version: string; schema: number}) {
    this.dimension = dimension;
    this.snapshot = snapshot;
  }

  missing(slugs: string[]) {
    return [...new Set(slugs)].filter(slug => !this.byGarden.has(slug));
  }

  collect(slugs: string[], count: number) {
    const d = this.dimension;
    const needed = this.missing(slugs);
    if (!needed.length || d <= 0 || d > 4096 || count * (d+96) + this.bytes > MAX_BYTES) return;
    const blocks = new Map(needed.map(slug => [slug, [] as Block[]]));
    let bytes = 0, overflow = false;
    const reserve = (group: Block[], id: string | number) => {
      let block = group.at(-1);
      if (!block || block.ids.length === ROWS) {
        // Include room for references and strings in addition to the matrix.
        bytes += ROWS * (d + 96);
        if (bytes + this.bytes > MAX_BYTES) { overflow = true; return; }
        block = {ids: [], matrix: new Int8Array(d * ROWS), scales: new Float64Array(ROWS), errors: new Float64Array(ROWS)};
        group.push(block);
      }
      if (typeof id === "string") bytes += 2 * id.length;
      if (bytes + this.bytes > MAX_BYTES) { overflow = true; return; }
      block.ids.push(id);
      return block;
    };
    return {
      addPacked: (slug: string, id: number, scale: number, error: number, direction: Int8Array) => {
        const group = blocks.get(slug);
        if (!group || overflow || direction.length !== d || !Number.isSafeInteger(id)
            || !(scale > 0 && scale <= 1) || !(error >= 1e-9 && error <= 1)) return false;
        const block = reserve(group,id);
        if (!block) return false;
        const i = block.ids.length-1;
        block.scales[i] = scale;
        block.errors[i] = error;
        block.matrix.set(direction,i*d);
        return true;
      },
      add: (slug: string, id: string, v: ArrayLike<number>) => {
        const group = blocks.get(slug);
        if (!group || overflow || v.length !== d) return;
        if (typeof id !== "string" || id.length > MAX_ID_LENGTH) { overflow = true; return; }
        let sum = 0, max = 0;
        for (let j = 0; j < d; j++) {
          sum += v[j] * v[j];
          max = Math.max(max, Math.abs(v[j]));
        }
        if (!max && !sum) return;
        if (!(sum > 1e-200 && sum < 1e200)) { overflow = true; return; }
        const block = reserve(group,id);
        if (!block) return;
        const i = block.ids.length-1;
        const step = max / 127, factor = 127 / max, magnitude = Math.sqrt(sum);
        block.scales[i] = step / magnitude;
        let squaredError = 0;
        for (let j = 0; j < d; j++) {
          // Shift [-127,127] above zero so truncation gives the nearest
          // byte in one pass. Measure the actual error, including ties.
          const value = Math.trunc(v[j] * factor + 127.5) - 127;
          block.matrix[i*d+j] = value;
          const diff = v[j] - value * step;
          squaredError += diff * diff;
        }
        // Include double-precision accumulation error at the maximum dimension.
        block.errors[i] = Math.sqrt(squaredError) / magnitude + 1e-9;
      },
      finish: () => {
        if (overflow) return false;
        for (const [slug, group] of blocks) this.byGarden.set(slug,group);
        this.bytes += bytes;
        return true;
      },
    };
  }

  candidates(slugs: string[], query: number[]) {
    const d = this.dimension;
    if (query.length !== d || !slugs.every(slug => this.byGarden.has(slug))) return;
    const magnitude = Math.sqrt(query.reduce((sum,n) => sum + n*n, 0));
    if (!(magnitude > 1e-100 && magnitude < 1e100)) return;
    const unit = Float64Array.from(query, n => n / magnitude);
    const lower: number[] = [];
    const ranges: { slug: string; block: Block; upper: Float64Array }[] = [];
    let cutoff = 0;
    for (const slug of slugs) {
      for (const block of this.byGarden.get(slug)!) {
        const upper = new Float64Array(block.ids.length);
        ranges.push({slug, block, upper});
        for (let i=0; i<upper.length; i++) {
          let dot = 0;
          const base = i*d;
          for (let j=0; j<d; j++) dot += unit[j] * block.matrix[base+j];
          const score = dot * block.scales[i];
          upper[i] = score + block.errors[i];
          const bound = score - block.errors[i];
          if (bound <= cutoff) continue;
          lower.push(bound);
          lower.sort((a,b) => a-b);
          if (lower.length > VECTOR_RESULT_LIMIT) lower.shift();
          if (lower.length === VECTOR_RESULT_LIMIT) cutoff = lower[0];
        }
      }
    }
    const result: { slug: string; id: string | number }[] = [];
    for (const {slug, block, upper} of ranges) {
      for (let i=0; i<upper.length; i++) {
        if (upper[i] < cutoff) continue;
        // A broad tie is faster as a sequential read. Never cap a tie.
        if (result.length >= EXACT_LIMIT) return;
        result.push({slug, id:block.ids[i]});
      }
    }
    return result;
  }
}

// Only the isolated, serial search worker calls this, inside its read
// transaction. Older databases without the revision triggers scan normally.
let cached: { key: string; hints: VectorHints } | undefined;
export function snapshotHints(database: Database.Database, model: string, dimension: number) {
  if (!database.inTransaction || database.memory || !database.readonly) return;
  const ready = database.prepare(`SELECT count(*) FROM sqlite_schema WHERE
    (type='table' AND name='semantic_vector_revision') OR
    (type='trigger' AND name IN (${triggerNames.map(()=>"?").join(",")}))`).pluck().get(...triggerNames);
  if (ready !== triggerNames.length + 1) { cached = undefined; return; }
  const version = database.prepare("SELECT generation || ':' || revision FROM semantic_vector_revision WHERE singleton=1").pluck().get();
  if (!version || typeof version !== "string") return;
  // Dropping and restoring a trigger between two reads must invalidate
  // directions that might have been modified while tracking was absent.
  const schema = database.pragma("schema_version", {simple:true});
  if (typeof schema !== "number") return;
  const key = JSON.stringify([database.name, model, dimension, version, schema]);
  if (cached?.key !== key) cached = { key, hints: new VectorHints(dimension,{version,schema}) };
  return cached.hints;
}
