import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import db from './db.ts';
import { dashboardReadWorker } from './dashboard-read-worker.ts';
import { withSqliteWrite } from './sqlite-concurrency.ts';
import { formulaSymbols, readLexicalCandidates, readLexicalWeights, type LexicalQuery, type TermCounts } from './semantic-lexical.ts';
import { passageSpelling } from './semantic-spelling.ts';
import type { SemanticJob, VectorFillJob } from './semantic-lexical-worker.ts';
import { readMissingVectors } from './semantic-fill-reads.ts';
import { stageGardenIndex, indexChunkBatches, type GardenIndexJob, type IndexChunk } from './semantic-index-store.ts';
import { jsonStrings, readNeighborPassages, type NeighborPassage } from './semantic-graph-read.ts';
import { decodeVector, legacyVector, readVectorCandidates } from './semantic-vectors.ts';
import { ensureVectorRevision } from './semantic-vector-hints.ts';
export { decodeVector, cosineSimilarity } from './semantic-vectors.ts';
import { embedTexts, embeddingSettings } from './embeddings.ts';
import type { ClusterKnowledge, KnowledgeNode } from './knowledge.ts';
import {
  normalizeLookupText,
  resolveConcept,
  type ClaimRecord,
  type ConceptRegistry,
} from './semantic-core.ts';
import { RETRIEVAL_PAGE_TYPES, readGardenClaimStore, readGardenConceptRegistry, readGardenSemanticArtifacts } from './garden-semantics.ts';

const DEFAULT_MAX_CHUNKS = 8;
const indexWriter = dashboardReadWorker<GardenIndexJob, number>(
  'src/lib/semantic-index-worker.ts', 'Garden indexing', 300_000,
);
const DEFAULT_CONTEXT_BUDGET = 18_000;
const RRF_K = 60;
const semanticWorker = dashboardReadWorker<SemanticJob, ReturnType<typeof readLexicalCandidates> & { neighbors?: NeighborPassage[] }>(
  // Leave time to read a reply before the next question. The worker keeps
  // bounded vector hints in memory and closes its database after each job.
  'src/lib/semantic-lexical-worker.ts', 'Semantic search', 45_000, 180_000,
);
// An idle scan must not queue ahead of an interactive search.
const fillReader = dashboardReadWorker<VectorFillJob, ReturnType<typeof readMissingVectors>>(
  'src/lib/semantic-lexical-worker.ts', 'Garden vector maintenance',
);

// Indexing happens inside a chat request, so it gets a budget rather than as
// long as it takes. Both bounds are per garden, per call; whatever is left over
// is picked up by the next question.
const EMBED_CHUNKS_PER_PASS = 256;
const EMBED_BUDGET_MS = 20_000;
// A single batch, not the whole pass: the pass has its own deadline above.
const EMBED_TIMEOUT_MS = 30_000;

export interface EmbeddingProvider {
  model: string;
  embed(texts: string[]): Promise<number[][]>;
}

export interface RetrievalGarden {
  slug: string;
  name: string;
  rootPath: string;
  knowledge?: Pick<ClusterKnowledge, 'nodes'>;
  /**
   * Identity of the Garden's retrieval input (see gardenRetrievalFingerprint).
   * With it, an unchanged Garden is not re-read: reading and re-chunking
   * Telecom 1's 4,387 pages took 10-15 s on every chat turn (2026-11-17).
   */
  fingerprint?: string;
  loadNodes?: (signal?: AbortSignal) => Promise<KnowledgeNode[]>;
}

/** The fingerprint a Garden was last indexed at. Stored, so a restart does not re-read every Garden. */
export function indexedFingerprint(database: SqliteDatabase, gardenSlug: string): string | undefined {
  ensureSemanticRetrievalSchema(database);
  return (database.prepare('SELECT fingerprint FROM semantic_garden_fingerprints WHERE garden_slug = ?')
    .get(gardenSlug) as { fingerprint: string } | undefined)?.fingerprint;
}

export interface RetrievalChunk {
  id: string;
  gardenSlug: string;
  gardenName: string;
  pageSlug: string;
  pageRelPath: string;
  pageTitle: string;
  sectionTitle: string;
  heading: string;
  content: string;
  primaryConcepts: string[];
  supportingConcepts: string[];
  claimIds: string[];
  claimTexts: string[];
  evidenceAnchors: string[];
  sourceType: string;
  sourceFile: string;
  locations: string[];
  sourcePriority: number;
  contentHash: string;
}

export interface RankedRetrievalChunk extends RetrievalChunk {
  score: number;
  lexicalRank?: number;
  semanticRank?: number;
  relationshipPaths: string[];
}

export interface RetrievalResult {
  chunks: RankedRetrievalChunk[];
  resolvedConceptIds: string[];
  context: string;
  sources: string[];
  lexicalUsed: boolean;
  semanticUsed: boolean;
  embeddingWarning?: string;
  indexedChunks: number;
}

type SqliteDatabase = Database.Database;

export function createEphemeralRetrievalDatabase(): SqliteDatabase {
  return new Database(':memory:');
}

export interface ChunkRow {
  id: string;
  garden_slug: string;
  garden_name: string;
  page_slug: string;
  page_rel_path: string;
  page_title: string;
  section_title: string;
  heading: string;
  content: string;
  primary_concepts: string;
  supporting_concepts: string;
  claim_ids: string;
  claim_texts: string;
  evidence_anchors: string;
  source_type: string;
  source_file: string;
  locations: string;
  source_priority: number;
  content_hash: string;
  vector_json?: string | null;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function markdownBody(value: string): string {
  return value.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

/** The indexed passages of one page, in index order. */
export function indexedPageChunks(gardenSlug: string, pageRelPath: string, database: SqliteDatabase = db): RetrievalChunk[] {
  ensureSemanticRetrievalSchema(database);
  return (database.prepare('SELECT * FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path = ? ORDER BY rowid')
    .all(gardenSlug, pageRelPath) as ChunkRow[]).map(chunkFromRow);
}

function chunkFromRow(row: ChunkRow): RetrievalChunk {
  return {
    id: row.id,
    gardenSlug: row.garden_slug,
    gardenName: row.garden_name,
    pageSlug: row.page_slug,
    pageRelPath: row.page_rel_path,
    pageTitle: row.page_title,
    sectionTitle: row.section_title,
    heading: row.heading,
    content: row.content,
    primaryConcepts: jsonStrings(row.primary_concepts),
    supportingConcepts: jsonStrings(row.supporting_concepts),
    claimIds: jsonStrings(row.claim_ids),
    claimTexts: jsonStrings(row.claim_texts),
    evidenceAnchors: jsonStrings(row.evidence_anchors),
    sourceType: row.source_type,
    sourceFile: row.source_file,
    locations: jsonStrings(row.locations),
    sourcePriority: row.source_priority,
    contentHash: row.content_hash,
  };
}

const initializedDatabases = new WeakSet<SqliteDatabase>();
export function ensureSemanticRetrievalSchema(database: SqliteDatabase = db): void {
  if (initializedDatabases.has(database)) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS semantic_chunks (
      id TEXT PRIMARY KEY,
      garden_slug TEXT NOT NULL,
      garden_name TEXT NOT NULL,
      page_slug TEXT NOT NULL,
      page_rel_path TEXT NOT NULL,
      page_title TEXT NOT NULL,
      section_title TEXT NOT NULL,
      heading TEXT NOT NULL,
      content TEXT NOT NULL,
      primary_concepts TEXT NOT NULL,
      supporting_concepts TEXT NOT NULL,
      claim_ids TEXT NOT NULL,
      claim_texts TEXT NOT NULL,
      evidence_anchors TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_file TEXT NOT NULL,
      locations TEXT NOT NULL,
      source_priority INTEGER NOT NULL DEFAULT 0,
      page_hash TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_semantic_chunks_garden_page
      ON semantic_chunks(garden_slug, page_rel_path);
    CREATE INDEX IF NOT EXISTS idx_semantic_chunks_content_hash
      ON semantic_chunks(content_hash);
    CREATE TABLE IF NOT EXISTS semantic_embedding_cache (
      content_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      vector_json TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(content_hash, model)
    );
    CREATE TABLE IF NOT EXISTS semantic_garden_fingerprints (
      garden_slug TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS semantic_chunks_fts USING fts5(
      id UNINDEXED,
      garden_slug UNINDEXED,
      title,
      heading,
      content,
      concepts,
      claims,
      anchors,
      tokenize='unicode61 remove_diacritics 2'
    );
  `);
  // Existing on-disk Gardens can search without this optional ordering index.
  // Building it over a populated library on the first HTTP request blocks the dashboard.
  if (database.memory || !database.prepare('SELECT 1 FROM semantic_chunks LIMIT 1').get()) {
    database.exec('CREATE INDEX IF NOT EXISTS idx_semantic_chunks_garden_id ON semantic_chunks(garden_slug, id)');
  }
  // Vectors are stored as raw float32 (1.5 KB for 384 dimensions) instead of
  // JSON text (~7.5 KB). Rows written before this column keep their JSON until
  // the background fill converts them; readers accept either.
  const columns = database.prepare('PRAGMA table_info(semantic_embedding_cache)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'vector_blob')) {
    database.exec('ALTER TABLE semantic_embedding_cache ADD COLUMN vector_blob BLOB');
  }
  database.exec(`CREATE TABLE IF NOT EXISTS semantic_vector_conversion_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1), last_rowid INTEGER NOT NULL
  )`);
  if (!database.readonly && !database.memory) ensureVectorRevision(database);
  if (!database.inTransaction) initializedDatabases.add(database);
}

/** A vector as the raw little-endian float32 bytes stored in `vector_blob`. */
export function encodeVector(vector: readonly number[]): Buffer {
  const floats = Float32Array.from(vector);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** The cached vector for one passage, or null when it has none in this model. */
export function storedVector(contentHash: string, model: string, database: SqliteDatabase = db): ArrayLike<number> | null {
  const row = database.prepare(
    'SELECT vector_json, vector_blob FROM semantic_embedding_cache WHERE content_hash = ? AND model = ?',
  ).get(contentHash, model) as { vector_json: string; vector_blob: Uint8Array | null } | undefined;
  if (!row) return null;
  const vector = decodeVector(row);
  return vector.length ? vector : null;
}

/**
 * Remove indexed learner content for one garden without touching source
 * chunks or another garden's rows. Passing no page paths clears every indexed
 * `learning/` page for the garden. A caller that has independently verified a
 * generated page outside that tree may include it in
 * `verifiedGeneratedPageRelPaths`.
 *
 * FTS rows must be removed while the base rows still exist because their ids
 * are selected from `semantic_chunks`.
 */
export function clearLearnSemanticChunks(
  input: {
    gardenSlug: string;
    pageRelPaths?: readonly string[];
    verifiedGeneratedPageRelPaths?: readonly string[];
  },
  database: SqliteDatabase = db,
): { deletedChunks: number; deletedFtsRows: number } {
  ensureSemanticRetrievalSchema(database);
  const gardenSlug = input.gardenSlug.trim();
  if (!gardenSlug) return { deletedChunks: 0, deletedFtsRows: 0 };

  const clearAllLearningPages = input.pageRelPaths === undefined;
  const normalizePaths = (values: readonly string[]): string[] =>
    values
      .map((relPath) =>
        relPath
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\.\//, '')
          .replace(/^\/+/, ''),
      )
      .filter(Boolean);
  const scopedLearningPaths = input.pageRelPaths
    ? normalizePaths(input.pageRelPaths).filter((relPath) =>
        relPath.toLowerCase().startsWith('learning/'))
    : [];
  const verifiedGeneratedPaths = normalizePaths(
    input.verifiedGeneratedPageRelPaths ?? [],
  ).filter((relPath) => {
    const lower = relPath.toLowerCase();
    return lower !== '_index.md' &&
      !lower.startsWith('sources/') &&
      !lower.startsWith('assets/') &&
      !lower.startsWith('.breadboard/');
  });
  const normalizedPaths = Array.from(new Set([
    ...scopedLearningPaths,
    ...verifiedGeneratedPaths,
  ]));
  if (!clearAllLearningPages && normalizedPaths.length === 0) {
    return { deletedChunks: 0, deletedFtsRows: 0 };
  }

  // id is unindexed in FTS5. Clearing each path separately reads the entire
  // full-text index once per generated page, even when a path has no chunks.
  const page = "lower(replace(page_rel_path, char(92), '/'))";
  const scope = `garden_slug = @garden AND ((@allLearning = 1 AND ${page} LIKE 'learning/%')
    OR ${page} IN (SELECT lower(value) FROM json_each(@paths)))`;
  const params = { garden: gardenSlug, allLearning: Number(clearAllLearningPages), paths: JSON.stringify(normalizedPaths) };
  const deleteFts = database.prepare(`DELETE FROM semantic_chunks_fts WHERE id IN (SELECT id FROM semantic_chunks WHERE ${scope})`);
  const deleteChunks = database.prepare(`DELETE FROM semantic_chunks WHERE ${scope}`);
  return database.transaction(() => {
    const deletedFtsRows = deleteFts.run(params).changes;
    const deletedChunks = deleteChunks.run(params).changes;
    // The index no longer matches the recorded fingerprint; force the next re-read.
    database.prepare('DELETE FROM semantic_garden_fingerprints WHERE garden_slug = ?').run(gardenSlug);
    return { deletedChunks, deletedFtsRows };
  })();
}

function markdownBlocks(value: string): string[] {
  const blocks: string[] = [];
  const lines = value.replace(/\r\n/g, '\n').split('\n');
  let current: string[] = [];
  let inFence = false;
  let inDisplayMath = false;
  const flush = () => {
    const block = current.join('\n').trim();
    if (block) blocks.push(block);
    current = [];
  };
  for (const line of lines) {
    if (/^```/.test(line.trim())) inFence = !inFence;
    if (/^\s*\$\$/.test(line)) inDisplayMath = !inDisplayMath;
    if (!inFence && !inDisplayMath && !line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

function wordCount(value: string): number {
  const words = /\S+/g;
  let count = 0;
  while (words.test(value)) count++;
  return count;
}

function splitOversizedBlock(block: string, maxWords: number): string[] {
  if (wordCount(block) <= maxWords) return [block];
  if (/^```|^\$\$/m.test(block)) return [block];
  const sentences = block.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
  const output: string[] = [];
  let current = '';
  let words = 0;
  for (const sentence of sentences) {
    const count = wordCount(sentence);
    if (current && words + count > maxWords) {
      output.push(current.trim());
      current = sentence;
      words = count;
    } else {
      current = `${current} ${sentence}`.trim();
      words += count;
    }
  }
  if (current) output.push(current);
  return output;
}

export function headingAwareChunks(
  markdown: string,
  options: { targetWords?: number; maxWords?: number; overlapWords?: number } = {},
): Array<{ heading: string; content: string }> {
  const targetWords = options.targetWords ?? 600;
  const maxWords = options.maxWords ?? 800;
  const overlapWords = options.overlapWords ?? 60;
  const sections: Array<{ heading: string; body: string[] }> = [];
  let current = { heading: '', body: [] as string[] };
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (heading) {
      if (current.body.length > 0 || current.heading) sections.push(current);
      current = { heading: heading[1].trim(), body: [] };
    } else {
      current.body.push(line);
    }
  }
  if (current.body.length > 0 || current.heading) sections.push(current);

  const output: Array<{ heading: string; content: string }> = [];
  for (const section of sections) {
    const blocks = markdownBlocks(section.body.join('\n')).flatMap((block) =>
      splitOversizedBlock(block, maxWords),
    );
    let selected: string[] = [];
    let selectedWords = 0;
    const flush = () => {
      if (selected.length === 0) return;
      output.push({ heading: section.heading, content: selected.join('\n\n').trim() });
      const words = selected.join(' ').split(/\s+/).filter(Boolean);
      const overlap = words.slice(Math.max(0, words.length - overlapWords)).join(' ');
      selected = overlap ? [overlap] : [];
      selectedWords = overlap ? wordCount(overlap) : 0;
    };
    for (const block of blocks) {
      const count = wordCount(block);
      if (selectedWords >= targetWords || (selectedWords > 0 && selectedWords + count > maxWords)) flush();
      selected.push(block);
      selectedWords += count;
    }
    if (selected.length > 0) {
      const content = selected.join('\n\n').trim();
      if (content) output.push({ heading: section.heading, content });
    }
  }
  return output.filter((chunk) => chunk.content.length > 0);
}

function sectionTitle(node: KnowledgeNode): string {
  const segments = node.relPath.replace(/\\/g, '/').split('/');
  const root = segments[0]?.toLowerCase();
  return segments.length >= 3 && (root === 'learning' || root === 'concepts')
    ? segments[1]
    : '';
}

function sourcePriority(sourceType: string): number {
  const normalized = normalizeLookupText(sourceType);
  if (/lecture|notes?/.test(normalized)) return 4;
  if (/exam|solution|resit/.test(normalized)) return 3;
  if (/reader|textbook/.test(normalized)) return 2;
  if (/slides?|tutorial|lab/.test(normalized)) return 1;
  return 0;
}

function conceptSearchTerms(slugs: string[], registry: ConceptRegistry): string[] {
  return slugs.flatMap((slug) => {
    const concept = resolveConcept(slug, registry);
    return concept ? [concept.slug, concept.preferredLabel, ...concept.aliases] : [slug];
  });
}

function retrievalChunksForNode(input: {
  garden: RetrievalGarden;
  node: KnowledgeNode;
  registry: ConceptRegistry;
  claims: ClaimRecord[];
}): IndexChunk[] {
  const { garden, node, registry } = input;
  const pageClaims = input.claims.filter(
    (claim) => claim.pageRelPath === node.relPath || node.claimIds.includes(claim.id),
  );
  const claimIds = pageClaims.map((claim) => claim.id);
  const claimTexts = pageClaims.map((claim) => claim.text);
  const evidenceAnchors = [...new Set([
    ...node.sourceAnchors,
    ...pageClaims.flatMap((claim) => claim.evidenceAnchors),
    ...node.locations,
  ])];
  const conceptTerms = conceptSearchTerms([...node.primaryConcepts, ...node.supportingConcepts], registry);
  const pageContent = markdownBody(node.content);
  const chunks = headingAwareChunks(pageContent);
  // Garden navigation needs the full nested path, not the basename-only graph
  // slug. Basename links sent every page inside a folder to a non-existent
  // root URL and produced the persistent "garden is being prepared" fallback.
  const pageSlug = node.relPath.replace(/\\/g, '/').replace(/\.md$/i, '');
  const pageContext = JSON.stringify({
    page: node.relPath,
    pageSlug,
    title: node.title,
    concepts: conceptTerms,
    claims: claimTexts,
    anchors: evidenceAnchors,
  });
  const pageHash = sha256(pageContext + pageContent);
  return chunks.map((chunk, index) => {
    const contextPrefix = [
      `Garden: ${garden.name}`,
      sectionTitle(node) ? `Section: ${sectionTitle(node)}` : '',
      `Page: ${node.title}`,
      chunk.heading ? `Heading: ${chunk.heading}` : '',
      node.primaryConcepts.length > 0 ? `Primary concepts: ${conceptSearchTerms(node.primaryConcepts, registry).join(', ')}` : '',
      node.supportingConcepts.length > 0 ? `Supporting concepts: ${conceptSearchTerms(node.supportingConcepts, registry).join(', ')}` : '',
      node.sourceType ? `Source type: ${node.sourceType}` : '',
      evidenceAnchors.length > 0 ? `Evidence anchors: ${evidenceAnchors.join(', ')}` : '',
    ].filter(Boolean).join('\n');
    const contentHash = sha256(`${contextPrefix}\n\n${chunk.content}`);
    return {
      id: sha256(`${garden.slug}:${node.relPath}:${index}:${contentHash}`).slice(0, 32),
      gardenSlug: garden.slug,
      gardenName: garden.name,
      pageSlug,
      pageRelPath: node.relPath,
      pageTitle: node.title,
      sectionTitle: sectionTitle(node),
      heading: chunk.heading,
      content: chunk.content,
      primaryConcepts: node.primaryConcepts,
      supportingConcepts: node.supportingConcepts,
      claimIds,
      claimTexts,
      evidenceAnchors,
      sourceType: node.sourceType,
      sourceFile: node.sourceFile || node.fileName,
      locations: node.locations,
      sourcePriority: sourcePriority(node.sourceType),
      contentHash,
      pageHash,
      conceptTerms,
    };
  });
}

/**
 * The embedder this retriever uses when a caller does not supply one.
 *
 * This used to require `BREADBOARD_EMBEDDING_MODEL` and a paid key, and
 * returned null without them — so on a normal install the semantic half of this
 * "hybrid" retriever never ran and every answer was lexical. It now defaults to
 * ChatMock's local model, which needs neither. `BREADBOARD_EMBEDDINGS=off`
 * restores the old behaviour deliberately rather than by omission.
 */
export function embeddingProviderFromEnv(timeoutMs = EMBED_TIMEOUT_MS, signal?: AbortSignal): EmbeddingProvider | null {
  const settings = embeddingSettings();
  if (!settings.model) return null;
  return {
    model: settings.model,
    async embed(texts: string[]) {
      if (texts.length === 0) return [];
      const { vectors } = await embedTexts(texts, settings, { signal, timeoutMs });
      return vectors;
    },
  };
}

/**
 * Fill in the vectors this garden is missing, without holding up the answer.
 *
 * Indexing runs inside `retrieveGraphRag`, which runs inside a chat request, so
 * an unbounded first pass over a large garden would stall a reply for minutes
 * the first time anyone asked it anything. The budget makes the index warm over
 * successive questions instead: a chunk with no vector simply scores zero on
 * the semantic side and is still reachable lexically, so partial coverage
 * degrades smoothly rather than lying.
 */
async function cacheMissingEmbeddings(
  database: SqliteDatabase,
  garden: string,
  provider: EmbeddingProvider,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + EMBED_BUDGET_MS;
  const query = { garden, model: provider.model, limit: EMBED_CHUNKS_PER_PASS };
  const { rows: missing } = database.memory || database.inTransaction
    ? readMissingVectors(database, query)
    : await fillReader({ file: database.name, missing: query }, signal);
  const insert = insertVectorStatement(database);
  for (let index = 0; index < missing.length; index += 32) {
    if (Date.now() > deadline) break;
    const batch = missing.slice(index, index + 32);
    const vectors = await provider.embed(batch.map((chunk) => chunk.content));
    signal?.throwIfAborted();
    await withSqliteWrite(database, () => {
      for (let vectorIndex = 0; vectorIndex < batch.length; vectorIndex += 1) {
        const vector = vectors[vectorIndex];
        if (!Array.isArray(vector) || vector.length === 0 || !vector.every(Number.isFinite)) continue;
        insert.run(
          batch[vectorIndex].content_hash,
          provider.model,
          encodeVector(vector),
          vector.length,
          new Date().toISOString(),
        );
      }
    }, signal);
  }
}

function insertVectorStatement(database: SqliteDatabase) {
  return database.prepare(`
    INSERT OR REPLACE INTO semantic_embedding_cache
      (content_hash, model, vector_json, vector_blob, dimensions, created_at)
    VALUES (?, ?, '', ?, ?, ?)
  `);
}

/** Passages embedded per batch by the background fill: about a second of CPU. */
const FILL_BATCH = 16;
/** Maximum cache rows examined for legacy JSON per background slice. */
const CONVERT_BATCH = 500;

export interface VectorFillResult {
  embedded: number;
  converted: number;
  /** Passages still without a vector in this model, after this slice. */
  remaining: number;
}

/**
 * Give every indexed passage of every Garden a vector, a little at a time and
 * never on a chat turn. Runs in idle maintenance slices: each call converts a
 * batch of old JSON vectors to float32, then embeds missing passages until
 * `budgetMs` is spent or `signal` aborts (the user came back). Embedding
 * failures end the slice quietly; the next idle slice retries.
 */
export async function fillMissingEmbeddings(input: {
  provider: EmbeddingProvider;
  budgetMs: number;
  signal?: AbortSignal;
  database?: SqliteDatabase;
}): Promise<VectorFillResult> {
  input.signal?.throwIfAborted();
  const database = input.database ?? db;
  const deadline = Date.now() + input.budgetMs;
  let converted = 0;
  const outerTransaction = database.inTransaction;
  await withSqliteWrite(database, () => {
    ensureSemanticRetrievalSchema(database);
    const unchanged = "WHERE rowid = ? AND vector_blob IS NULL AND vector_json = ?";
    const convert = database.prepare("UPDATE semantic_embedding_cache SET vector_blob = ?, vector_json = '' " + unchanged);
    const discard = database.prepare("DELETE FROM semantic_embedding_cache " + unchanged);
    const after = database.prepare("SELECT last_rowid FROM semantic_vector_conversion_cursor WHERE id = 1").pluck().get() ?? 0;
    const legacy = database.prepare(`
      SELECT rowid, CASE WHEN vector_blob IS NULL THEN vector_json END AS vector_json
      FROM semantic_embedding_cache WHERE rowid > ? ORDER BY rowid LIMIT ?
    `).all(after, CONVERT_BATCH) as Array<{ rowid: number; vector_json: string | null }>;
    for (const row of legacy) {
      if (!row.vector_json) continue;
      const vector = legacyVector(row.vector_json);
      if (vector.length) converted += convert.run(encodeVector(vector), row.rowid, row.vector_json).changes;
      else discard.run(row.rowid, row.vector_json);
    }
    // Wrap after the last page so older clients rewriting an earlier row are picked up too.
    const next = legacy.length === CONVERT_BATCH ? legacy[legacy.length - 1].rowid : 0;
    if (after !== next) database.prepare("INSERT OR REPLACE INTO semantic_vector_conversion_cursor(id, last_rowid) VALUES (1, ?)").run(next);
  }, input.signal);
  if (!outerTransaction) initializedDatabases.add(database);
  const read = (limit?: number, signal?: AbortSignal) => {
    const missing = { model: input.provider.model, limit };
    return database.memory || database.inTransaction ? readMissingVectors(database, missing)
      : fillReader({ file: database.name, missing }, signal);
  };
  const insert = insertVectorStatement(database);
  let embedded = 0;
  while (Date.now() < deadline && !input.signal?.aborted) {
    const { rows: batch } = await read(FILL_BATCH, input.signal);
    if (!batch.length) return { embedded, converted, remaining: 0 };
    if (input.signal?.aborted || Date.now() >= deadline) break;
    let vectors: number[][];
    try {
      vectors = await input.provider.embed(batch.map((row) => row.content));
    } catch {
      break;
    }
    if (input.signal?.aborted) break;
    const now = new Date().toISOString();
    const written = await withSqliteWrite(database, () => {
      let count = 0;
      batch.forEach((row, index) => {
        const vector = vectors[index];
        if (Array.isArray(vector) && vector.length && vector.every(Number.isFinite)) {
          count += insert.run(row.content_hash, input.provider.model, encodeVector(vector), vector.length, now).changes;
        }
      });
      return count;
    }, input.signal);
    embedded += written;
    if (!written) break;
  }
  input.signal?.throwIfAborted();
  return { embedded, converted, remaining: (await read(undefined, input.signal)).count };
}

export async function indexRetrievalGarden(input: {
  garden: RetrievalGarden;
  database?: SqliteDatabase;
  embeddingProvider?: EmbeddingProvider | null;
  signal?: AbortSignal;
}): Promise<{ indexedChunks: number; changedPages: number; embeddingWarning?: string }> {
  input.signal?.throwIfAborted();
  const database = input.database ?? db;
  ensureSemanticRetrievalSchema(database);
  const { fingerprint } = input.garden;
  function currentCount(): number | undefined {
    // A cross-Garden lookup may carry yesterday's fingerprint while a refresh
    // commits. Only a caller supplying pages can replace the current index.
    const hasPages = input.garden.knowledge !== undefined || input.garden.loadNodes !== undefined;
    if (hasPages && (!fingerprint || indexedFingerprint(database, input.garden.slug) !== fingerprint)) return undefined;
    return database.prepare('SELECT count(*) FROM semantic_chunks WHERE garden_slug = ?')
      .pluck().get(input.garden.slug) as number;
  }
  const cached = currentCount();
  let indexedChunks = cached ?? 0;
  async function prepareBatches(signal?: AbortSignal) {
    const nodes = input.garden.knowledge?.nodes ?? await input.garden.loadNodes?.(signal) ?? [];
    signal?.throwIfAborted();
    const { registry, claims } = readGardenSemanticArtifacts(input.garden.rootPath, input.garden.slug);
    function* passages() {
      for (const node of nodes) {
        signal?.throwIfAborted();
        if (node.internal === 'true' || node.draft === 'true' ||
            !(RETRIEVAL_PAGE_TYPES.has(node.type) || node.breadboardType === 'learning_page')) continue;
        const page = retrievalChunksForNode({ garden: input.garden, node, registry, claims: claims.claims });
        indexedChunks += page.length;
        yield* page;
      }
    }
    return indexChunkBatches(passages());
  }
  let changedPages = 0;
  if (cached === undefined) {
    if (database.memory || database.inTransaction || database.readonly || database.pragma('query_only', { simple: true })) {
      const batches = await prepareBatches(input.signal);
      const stage = stageGardenIndex(database, input.garden.slug, fingerprint);
      try {
        for (const batch of batches) stage.append(batch);
        changedPages = stage.commit();
      } finally { stage.close(); }
    } else {
      const timeout = database.pragma('busy_timeout', { simple: true }) as number;
      changedPages = await indexWriter({ file: database.name, garden: input.garden.slug, fingerprint, timeout }, input.signal, async signal => {
        const committed = currentCount();
        if (committed === undefined) return prepareBatches(signal);
        indexedChunks = committed;
        return { cached: 0 };
      });
    }
  }

  let embeddingWarning: string | undefined;
  if (input.embeddingProvider) {
    try {
      await cacheMissingEmbeddings(database, input.garden.slug, input.embeddingProvider, input.signal);
    } catch (error) {
      input.signal?.throwIfAborted();
      embeddingWarning = error instanceof Error ? error.message : 'Embedding indexing failed';
    }
  }
  return { indexedChunks, changedPages, ...(embeddingWarning ? { embeddingWarning } : {}) };
}

// How a question is asked, not what it is about. Notes rarely say "what", so
// rarity alone would make it the query's strongest word.
const QUESTION_WORDS = new Set([
  'what', 'whats', 'which', 'who', 'whom', 'whose', 'how', 'why', 'when', 'where',
  'is', 'are', 'was', 'were', 'be', 'do', 'does', 'did', 'can', 'could', 'would', 'should',
  'the', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'it', 'its', 'this', 'that',
  'me', 'my', 'i', 'you', 'your', 'please', 'tell', 'explain', 'about', 'recap', 'summarize', 'summarise', 'describe', 'meaning', 'meanings', 'intuition',
  'have', 'has', 'had', 'get', 'mean', 'means', 'meant', 'use', 'used', 'using', 'make', 'work', 'works',
  'check', 'pick', 'choose', 'draw', 'sketch', 'find', 'show', 'give', 'know', 'understand', 'again',
  'with', 'from', 'by', 'as', 'at', 'there', 'their', 'they', 'we', 'our', 'some', 'any', 'way', 'ways',
]);

export function queryTokens(value: string): string[] {
  return [...new Set(normalizeLookupText(value).split(' ')
    .filter((token) => token.length > 1 && !QUESTION_WORDS.has(token)))].slice(0, 24);
}

/** "hyperplane" and "hyperplanes" are one word to a reader; the index has no stemmer. */
function wordForms(token: string): string[] {
  if (token.length < 4 || /\d/.test(token)) return [token];
  return token.endsWith('s') && !token.endsWith('ss') ? [token, token.slice(0, -1)] : [token, `${token}s`];
}

function ftsQuery(value: string): string {
  return [...new Set(queryTokens(value).flatMap(wordForms))]
    .map((token) => `"${token.replace(/"/g, '')}"`).join(' OR ');
}

// For short subject names a participle can be the verb in a page title.
// Only try an alternative as an exact title phrase with the neighbouring
// words. Broad stemming in prose also matches unrelated uses of the verb.
export function titlePhrases(tokens: readonly string[]): Array<[string, string]> {
  if (tokens.length < 2 || tokens.length > 4 || tokens.some(t => !/^[a-z]{3,}$/.test(t))) return [];
  const phrases: Array<[string, string]> = [];
  for (const [i, token] of tokens.entries()) {
    const root = /^([a-z]{4,})(?:ed|ing)$/.exec(token)?.[1];
    if (!root) continue;
    for (const form of [root, root + "e"]) {
      const words = [...tokens];
      words[i] = form;
      phrases.push([words.join(" "), token]);
    }
  }
  return phrases;
}

export function scoreTitlePhrases(title: string, phrases: readonly [string, string][]) {
  if (!phrases.length) return title;
  const normalized = ` ${normalizeLookupText(title)} `;
  const alias = phrases.find(([phrase]) => normalized.includes(` ${phrase} `));
  return alias ? `${title} ${alias[1]}` : title;
}

// Look for a joined spelling or an abbreviation in a *title* in the
// open course. Keep the original query for the vector and every other
// Garden. These terms have already been normalized to letters and digits.
function nearbyTitles(tokens: string[]): string {
  if (tokens.length < 2 || tokens.length > 6) return '';
  const options: string[] = [];
  for (const [i, token] of tokens.entries()) {
    const next = tokens[i + 1];
    if (/^[a-z]{3,}$/.test(token) && next && /^[a-z]{3,}$/.test(next)) {
      options.push(`"${token + next}"`);
    }
    // Two exact neighbours disambiguate a short form such as "diff".
    if (tokens.length >= 3 && /^[a-z]{3,5}$/.test(token)) {
      options.push('(' + tokens.map(t => t === token ? `"${t}"*` : `"${t}"`).join(' AND ') + ')');
    }
  }
  return options.length ? ` OR title : (${options.join(' OR ')})` : '';
}

/** Match only spelling variants attested by a candidate title. This value
 * is for scoring. Never modify the page title, excerpt, link or question. */
export function titleForScoring(title: string, tokens: string[]): string {
  if (tokens.length < 2 || tokens.length > 6) return title;
  const words = new Set(normalizeLookupText(title).split(' '));
  const missing = tokens.filter(t => !wordForms(t).some(form => words.has(form)));
  if (missing.length === 1 && tokens.length >= 3 && /^[a-z]{3,5}$/.test(missing[0]) &&
      [...words].some(word => word.startsWith(missing[0]))) return `${title} ${missing[0]}`;
  if (missing.length >= 2) {
    for (let i = 1; i < tokens.length; i++) {
      const a = tokens[i - 1], b = tokens[i];
      if (a.length >= 3 && b.length >= 3 && words.has(a + b)) return `${title} ${a} ${b}`;
    }
  }
  return title;
}

/**
 * How much each query word says, by how few passages contain it. Without this
 * "What's the definition of a hyperplane" ranked eight pages titled
 * "... Definition ..." above the hyperplane pages (2026-11-17): every word
 * counted the same, and "definition" is in 87 of Math 1's passages while
 * "hyperplane" is in 13. A word no passage contains cannot match, so it is
 * left out rather than allowed to dilute the rest.
 */
function lexicalTerms(query: string): LexicalQuery['terms'] {
  return queryTokens(query).map(token => [token, wordForms(token).map(form => `"${form}"`).join(' OR ')]);
}

// FTS also finds labels, units and symbols in unrelated parts of a page.
// Prefer a short equation with the requested variable on the left. Keep
// the original content intact for the reader, including all its notation.
function formulaMatch(content: string, pair: [string, string]) {
  let best = 0;
  for (const piece of content.split(/[\n$;]|(?<!\\),|\.\s+/)) {
    if (piece.length > 300 || !piece.includes('=')) continue;
    const eq = piece.replace(/\\(?:vec|overrightarrow|mathbf|mathrm|boldsymbol)\s*\{([a-z])\}/gi, " $1 ")
      .replace(/\\[a-z]+/gi, " ").replace(/\*|\u20d7/g, "").trim();
    const [lhs, rhs = ""] = eq.split("=", 2);
    const words = new Set(rhs.match(/[a-z_]+/gi));
    const left = lhs.trim();
    if (left === pair[0] && words.has(pair[1])) return 0.18;
    if (left === pair[1] && words.has(pair[0])) best = 0.14;
  }
  return best;
}

function conceptMatches(chunk: RetrievalChunk, slugs: Set<string>): { primary: number; supporting: number } {
  return {
    primary: chunk.primaryConcepts.filter((slug) => slugs.has(slug)).length,
    supporting: chunk.supportingConcepts.filter((slug) => slugs.has(slug)).length,
  };
}

// Concept bonuses can outweigh every lexical and vector match. "RAN" in
// "transmitting" and "LIF" in "life" must not start a graph expansion.
// The spaces also keep the source pointer S1.P4 distinct from S1.P40.
function mentionsReference(paddedQuery: string, value: string, allowPlural = false) {
  const phrase = normalizeLookupText(value);
  if (!phrase) return false;
  if (paddedQuery.includes(` ${phrase} `)) return true;
  if (!allowPlural) return false;
  const start = phrase.lastIndexOf(" ") + 1;
  const [, alternate] = wordForms(phrase.slice(start));
  return !!alternate && paddedQuery.includes(` ${phrase.slice(0, start)}${alternate} `);
}

/** The query's informative words, rarest first, weighted by how few passages in these Gardens contain them. */
export function queryTermWeights(query: string, gardenSlugs: string[], database: SqliteDatabase = db): Map<string, number> {
  ensureSemanticRetrievalSchema(database);
  return new Map([...readLexicalWeights(database, gardenSlugs, lexicalTerms(query))].sort((left, right) => right[1] - left[1]));
}

export async function readQueryTermWeights(query: string, gardens: string[], database: SqliteDatabase = db): Promise<Map<string, number>> {
  if (!gardens.length) return new Map();
  if (database.memory || database.inTransaction) return queryTermWeights(query, gardens, database);
  ensureSemanticRetrievalSchema(database);
  const { weights } = await semanticWorker({ file: database.name, weights: { gardens, terms: lexicalTerms(query) } });
  return new Map([...weights].sort((left, right) => right[1] - left[1]));
}

/** The share of the query's weight that `value` contains. */
export function tokenOverlap(weights: Map<string, number>, value: string): number {
  const valueTokens = new Set(normalizeLookupText(value).split(' ').filter(Boolean));
  let hit = 0;
  let total = 0;
  for (const [token, weight] of weights) {
    total += weight;
    if (wordForms(token).some((form) => valueTokens.has(form))) hit += weight;
  }
  return total > 0 ? hit / total : 0;
}

function sameNumberedSource(a: RetrievalChunk, b: RetrievalChunk) {
  return a.gardenSlug === b.gardenSlug && !!a.sourceFile && a.sourceFile === b.sourceFile
    && /^(?:pdf )?page\s+\d+\b/i.test(a.heading) && a.heading === b.heading && a.content === b.content;
}

// Readers often describe a process without its name. When most words in
// the question don't occur in any candidate title, keep one result that
// matches by meaning AND contains the topic words that those titles use.
// The strongest original result stays first. No additional search or slot.
function reserveDescription(ranked: RankedRetrievalChunk[], weights: Map<string, number>, identifiers: Map<string, number>) {
  const titles = new Set(ranked.flatMap(chunk => normalizeLookupText(chunk.pageTitle).split(" ")));
  const topics = new Map(identifiers);
  for (const token of weights.keys()) {
    if (wordForms(token).some(form => titles.has(form))) topics.set(token, 1);
  }
  if (topics.size < 2 || topics.size * 2 > weights.size) return;
  const match = ranked.filter((c): c is RankedRetrievalChunk & { semanticRank: number } => !!c.semanticRank)
    .sort((a,b) => a.semanticRank - b.semanticRank)
    .find(c => tokenOverlap(topics, `${c.pageTitle} ${c.heading} ${c.content}`) === 1);
  if (!match) return;
  // Copies in several notes can have conflicting titles. When the original
  // source contains exactly the same page text, prefer its citation.
  const page = ranked.find(c => c.sourceType === "pdf" && sameNumberedSource(c, match)) ?? match;
  const index = ranked.indexOf(page);
  if (index > 1) ranked.splice(1, 0, ...ranked.splice(index, 1));
}

function relationNeighbors(
  conceptIds: Set<string>,
  registry: ConceptRegistry,
  claims: ClaimRecord[],
): Map<string, string> {
  const neighbors = new Map<string, string>();
  const allowed = new Set([
    'prerequisite-of', 'measured-by', 'derived-from', 'contrasts-with',
    'limits', 'example-of', 'causes', 'enables', 'applies-to', 'emits-when',
  ]);
  const add = (source: string, predicate: string, target: string) => {
    if (!conceptIds.has(source) || !allowed.has(predicate)) return;
    const targetConcept = registry.concepts.find((concept) => concept.id === target);
    if (targetConcept && !neighbors.has(targetConcept.slug)) {
      neighbors.set(targetConcept.slug, `${source} -[${predicate}]-> ${target}`);
    }
  };
  for (const concept of registry.concepts) {
    for (const relation of concept.relations) add(concept.id, relation.predicate, relation.target);
    for (const target of concept.broader) add(concept.id, 'prerequisite-of', target);
    for (const target of concept.related) add(concept.id, 'related-to', target);
  }
  for (const claim of claims) {
    if (claim.object) add(claim.subject, claim.predicate, claim.object);
  }
  return neighbors;
}

export async function retrieveGraphRag(input: {
  query: string;
  signal?: AbortSignal;
  gardens: RetrievalGarden[];
  database?: SqliteDatabase;
  embeddingProvider?: EmbeddingProvider | null;
  /** Interactive tools use existing vectors; bulk embedding belongs off the request path. */
  indexEmbeddings?: boolean;
  /** Cross-Garden search reuses these counts instead of querying the same index again. */
  onTermCounts?: (counts: TermCounts) => void;
  /** Match the terms in the open course before applying its result limit. */
  passageRanking?: "local" | "descriptive";
  /** A question about slides needs the relevant numbered page if available. */
  preferSlide?: boolean;
  embeddingTimeoutMs?: number;
  maxChunks?: number;
  contextBudget?: number;
}): Promise<RetrievalResult> {
  input.signal?.throwIfAborted();
  const database = input.database ?? db;
  const provider = input.embeddingProvider === undefined
    ? embeddingProviderFromEnv(input.embeddingTimeoutMs, input.signal)
    : input.embeddingProvider;
  let indexedChunks = 0;
  let embeddingWarning: string | undefined;
  for (const garden of input.gardens) {
    input.signal?.throwIfAborted();
    const indexed = await indexRetrievalGarden({ garden, database, signal: input.signal, embeddingProvider: input.indexEmbeddings === false ? null : provider });
    indexedChunks += indexed.indexedChunks;
    if (indexed.embeddingWarning) embeddingWarning = indexed.embeddingWarning;
  }

  const gardenSlugs = input.gardens.map((garden) => garden.slug);
  const registries = new Map<string, ConceptRegistry>();
  const resolvedConceptIds = new Set<string>();
  const resolvedSlugs = new Set<string>();
  const expansionTerms: string[] = [];
  const normalizedQuery = ` ${normalizeLookupText(input.query)} `;
  for (const garden of input.gardens) {
    input.signal?.throwIfAborted();
    const registry = readGardenConceptRegistry(garden.rootPath, garden.slug);
    registries.set(garden.slug, registry);
    for (const concept of registry.concepts) {
      const terms = [concept.slug, concept.preferredLabel, ...concept.aliases];
      if (!terms.some(term => mentionsReference(normalizedQuery, term, true))) continue;
      resolvedConceptIds.add(concept.id);
      resolvedSlugs.add(concept.slug);
      expansionTerms.push(concept.preferredLabel, ...concept.aliases);
    }
  }

  const tokens = queryTokens(input.query);
  const localTerms = input.passageRanking === "local" ? tokens : [];
  const phrases = titlePhrases(tokens);
  const pair = input.passageRanking === "local" ? formulaSymbols(input.query) : undefined;
  const match = pair
    ? `NEAR("${pair[0]}" "${pair[1]}", 6)`
    : ftsQuery([input.query, ...expansionTerms].join(' ')) + nearbyTitles(localTerms)
      + phrases.map(([phrase]) => ` OR title : "${phrase}"`).join("");
  const terms: LexicalQuery['terms'] = pair
    ? pair.map(letter => [letter.toLowerCase(), `"${letter}"`])
    : lexicalTerms(input.query);
  const query = { match, gardens: gardenSlugs, terms };
  const { rows: lexicalRows, weights, counts } = database.memory || database.inTransaction || !query.match || !gardenSlugs.length
    ? readLexicalCandidates(database, query)
    : await semanticWorker({ file: database.name, query }, input.signal);
  input.onTermCounts?.(counts);

  let semanticRows: ChunkRow[] = [];
  let semanticUsed = false;
  if (provider && !embeddingWarning && gardenSlugs.length > 0) {
    try {
      const [queryVector] = await provider.embed([input.query]);
      // Most source chunks have no cached vector. Do not load every page's
      // text and issue one SQLite lookup per chunk during an interactive search.
      // Stream only available vectors, then fetch the winning passages.
      const vector = { gardens: gardenSlugs, model: provider.model, queryVector: queryVector ?? [] };
      semanticRows = database.memory || database.inTransaction
        ? await readVectorCandidates(database, vector)
        : (await semanticWorker({ file: database.name, vector }, input.signal)).rows;
      semanticUsed = semanticRows.length > 0;
    } catch (error) {
      input.signal?.throwIfAborted();
      embeddingWarning = error instanceof Error ? error.message : 'Embedding retrieval failed';
    }
  }

  const fused = new Map<string, RankedRetrievalChunk>();
  const addRank = (rows: ChunkRow[], kind: 'lexical' | 'semantic') => {
    rows.forEach((row, index) => {
      const chunk = chunkFromRow(row);
      const current = fused.get(chunk.id) ?? { ...chunk, score: 0, relationshipPaths: [] };
      current.score += 1 / (RRF_K + index + 1);
      if (kind === 'lexical') current.lexicalRank = index + 1;
      else current.semanticRank = index + 1;
      fused.set(chunk.id, current);
    });
  };
  addRank(lexicalRows, 'lexical');
  addRank(semanticRows, 'semantic');

  if (input.passageRanking && gardenSlugs.length === 1 && !pair && tokens.length <= 10 && weights.size < tokens.length) {
    const hint = passageSpelling(input.query, tokens.filter(w => !weights.has(w)),
      [...fused.values()].flatMap(chunk => [chunk.pageTitle, chunk.heading, chunk.content]));
    // This scoring map belongs to this search. Retain the index's actual
    // counts for explicit searches, cross-course links and missing terms.
    if (hint && !weights.has(hint)) {
      weights.set(hint, weights.size ? [...weights.values()].reduce((a,b) => a+b) / weights.size : 1);
    }
  }

  // In a description, an explicit initialism often fixes which system
  // the reader means. An unrelated chapter titled "Splits" should not
  // displace every mention of ADSL. Avoid interpreting all-caps prose.
  const identifiers = new Map<string, number>();
  if (input.passageRanking === "descriptive" && weights.size >= 4 && /[a-z]/.test(input.query)) {
    for (const word of input.query.match(/\b[A-Z][A-Z0-9]{1,9}\b/g) ?? []) {
      const key = word.toLowerCase();
      if (weights.has(key)) identifiers.set(key, 1);
    }
  }
  const named = new Map<string, number>();
  for (const chunk of fused.values()) {
    const matches = conceptMatches(chunk, resolvedSlugs);
    chunk.score += matches.primary * 0.18 + matches.supporting * 0.08;
    const title = titleForScoring(scoreTitlePhrases(chunk.pageTitle, phrases), localTerms);
    const titleMatch = tokenOverlap(weights, title);
    if (pair) {
      chunk.score += formulaMatch(chunk.content, pair);
    } else if (input.passageRanking === "descriptive" && weights.size >= 4) {
      // The reader may be describing an idea whose name they don't know.
      // Share the title weight with the text, keeping exact titles strong.
      const passage = `${title} ${chunk.heading} ${chunk.content}`;
      const coverage = tokenOverlap(weights, passage);
      chunk.score += 0.07 * (titleMatch + coverage);
      if (identifiers.size) {
        const coverage = tokenOverlap(identifiers, passage);
        if (coverage) named.set(chunk.id, coverage);
      }
    } else {
      chunk.score += 0.14 * titleMatch;
      if (localTerms.length && weights.size > 1
        && tokenOverlap(weights, `${title} ${chunk.heading} ${chunk.content}`) === 1) {
        // A short follow-up gets fewer slots. Reward complete matches.
        chunk.score += 0.14;
      }
    }
    chunk.score += tokenOverlap(weights, chunk.claimTexts.join(' ')) * 0.12;
    if (chunk.evidenceAnchors.some(anchor => mentionsReference(normalizedQuery, anchor))) {
      chunk.score += 0.25;
    }
    // Tie-breaks only. A rank-1 and a rank-50 lexical hit differ by 0.007, so
    // the old flat +0.04 for having anchors outranked the match itself.
    if (chunk.evidenceAnchors.length > 0) chunk.score += 0.0005;
    chunk.score += chunk.sourcePriority * 0.0002;
  }

  for (const garden of input.gardens) {
    const registry = registries.get(garden.slug)!;
    const directIds = new Set(
      [...resolvedConceptIds].filter((id) => registry.concepts.some((concept) => concept.id === id)),
    );
    for (const chunk of [...fused.values()].filter((item) => item.gardenSlug === garden.slug).slice(0, 4)) {
      for (const slug of [...chunk.primaryConcepts, ...chunk.supportingConcepts]) {
        const concept = resolveConcept(slug, registry);
        if (concept) directIds.add(concept.id);
      }
    }
    if (!directIds.size) continue;
    input.signal?.throwIfAborted();
    const neighbors = relationNeighbors(directIds, registry, readGardenClaimStore(garden.rootPath, garden.slug).claims);
    if (!neighbors.size) continue;
    const graph = { garden: garden.slug, slugs: [...neighbors.keys()] };
    const passages = database.memory || database.inTransaction
      ? await readNeighborPassages(database, graph)
      : (await semanticWorker({ file: database.name, neighbors: graph }, input.signal)).neighbors;
    if (!passages) throw new Error('Semantic search returned no graph response.');
    for (const { slug, row } of passages) {
      const chunk = chunkFromRow(row);
      const current = fused.get(chunk.id) ?? { ...chunk, score: 0.01, relationshipPaths: [] };
      // Following a relation inferred from an initial search hit can add a
      // useful passage, but isn't evidence that the reader named its topic.
      const linked = chunk.primaryConcepts.includes(slug) ? 0.08 : 0.04;
      current.score += input.passageRanking && !resolvedConceptIds.size ? linked / 8 : linked;
      const relationPath = neighbors.get(slug)!;
      if (!current.relationshipPaths.includes(relationPath)) current.relationshipPaths.push(relationPath);
      fused.set(chunk.id, current);
    }
  }

  // Reward the strongest match to the reader's abbreviation once. Filling
  // every slot with that string would crowd out explanations using the full
  // name, a synonym or an example. The other results compete on relevance.
  let bestNamed: RankedRetrievalChunk | undefined;
  let bestScore = 0;
  for (const [id, coverage] of named) {
    const chunk = fused.get(id);
    if (!chunk) continue;
    const score = chunk.score + 0.05 * coverage;
    if (score > bestScore || (score === bestScore && bestNamed && id.localeCompare(bestNamed.id) < 0)) {
      bestNamed = chunk;
      bestScore = score;
    }
  }
  if (bestNamed) bestNamed.score = bestScore;
  const maxChunks = Math.max(1, Math.min(input.maxChunks ?? DEFAULT_MAX_CHUNKS, 16));
  const budget = Math.max(2_000, input.contextBudget ?? DEFAULT_CONTEXT_BUDGET);
  const ranked = [...fused.values()].sort(
    (left, right) => right.score - left.score || left.id.localeCompare(right.id),
  );
  if (input.passageRanking === "descriptive" && semanticUsed && weights.size >= 4 && maxChunks > 1) {
    reserveDescription(ranked, weights, identifiers);
  }
  // A note or an outline may use the exact title while the original slide
  // explains it. Reserve one existing slot for a numbered passage, only
  // when its own text covers the topic. All other candidates keep their order.
  if (input.preferSlide && weights.size) {
    const slide = ranked.findIndex(chunk => chunk.sourceType === 'pdf'
      && /(?:^|[\s_./-])(?:lectures?|slides?)(?:\d|\W|_|$)/i.test(chunk.sourceFile || chunk.pageTitle)
      && /^(?:pdf )?page\s+\d+\b/i.test(chunk.heading)
      && tokenOverlap(weights, chunk.content.replace(/!\[[^\]]*\]\([^)]*\)/g, '')) >= 0.65);
    if (slide > 0) ranked.unshift(...ranked.splice(slide, 1));
  }
  const selected: RankedRetrievalChunk[] = [];
  const selectedIds = new Set<string>();
  const chunksPerPage = new Map<string, number>();
  // Different Gardens commonly contain the same relative page paths.
  const pageKey = (chunk: RankedRetrievalChunk) => `${chunk.gardenSlug}/${chunk.pageRelPath}`;
  let usedCharacters = 0;
  const trySelect = (chunk: RankedRetrievalChunk): boolean => {
    const estimate = chunk.content.length + chunk.claimTexts.join(' ').length + 500;
    if (selected.length > 0 && usedCharacters + estimate > budget) return false;
    // Imported copies may have different paths. Keep one slot per exact
    // passage in automatic context. Explicit search still lists each file.
    if (input.passageRanking && selected.some(item => item.gardenSlug === chunk.gardenSlug
      && item.heading === chunk.heading && item.content === chunk.content
      && (item.pageTitle === chunk.pageTitle || sameNumberedSource(item, chunk))
      && item.claimTexts.join('\n') === chunk.claimTexts.join('\n'))) return false;
    selected.push(chunk);
    selectedIds.add(chunk.id);
    chunksPerPage.set(pageKey(chunk), (chunksPerPage.get(pageKey(chunk)) ?? 0) + 1);
    usedCharacters += estimate;
    return true;
  };
  // Preserve page diversity before adding a second chunk from any page. This
  // prevents a long high-scoring page from consuming the entire context budget.
  for (const chunk of ranked) {
    if ((chunksPerPage.get(pageKey(chunk)) ?? 0) > 0) continue;
    trySelect(chunk);
    if (selected.length >= maxChunks) break;
  }
  if (selected.length < maxChunks) {
    for (const chunk of ranked) {
      if (selectedIds.has(chunk.id) || (chunksPerPage.get(pageKey(chunk)) ?? 0) >= 2) continue;
      trySelect(chunk);
      if (selected.length >= maxChunks) break;
    }
  }
  const context = formatRetrievedEvidence(selected);
  const sources = [...new Set(selected.map((chunk) => `${chunk.pageTitle} (${chunk.gardenName})`))];
  return {
    chunks: selected,
    resolvedConceptIds: [...resolvedConceptIds].sort(),
    context,
    sources,
    lexicalUsed: lexicalRows.length > 0,
    semanticUsed,
    ...(embeddingWarning ? { embeddingWarning } : {}),
    indexedChunks,
  };
}

export function formatRetrievedEvidence(selected: readonly RankedRetrievalChunk[], firstNumber = 1): string {
  return selected.map((chunk, index) => [
    `## Retrieved evidence ${index + firstNumber}: ${chunk.pageTitle}`,
    `Garden: ${chunk.gardenName}`,
    chunk.sectionTitle ? `Section: ${chunk.sectionTitle}` : '',
    chunk.heading ? `Heading: ${chunk.heading}` : '',
    `Page path: ${chunk.pageRelPath}`,
    `Source: ${chunk.sourceFile}`,
    chunk.locations.length > 0 ? `Locations: ${chunk.locations.join(', ')}` : '',
    chunk.evidenceAnchors.length > 0 ? `Evidence anchors: ${chunk.evidenceAnchors.join(', ')}` : '',
    chunk.primaryConcepts.length > 0 ? `Primary concepts: ${chunk.primaryConcepts.join(', ')}` : '',
    chunk.supportingConcepts.length > 0 ? `Supporting concepts: ${chunk.supportingConcepts.join(', ')}` : '',
    chunk.claimTexts.length > 0 ? `Claims:\n${chunk.claimTexts.map((claim) => `- ${claim}`).join('\n')}` : '',
    chunk.relationshipPaths.length > 0 ? `Relationship paths:\n${chunk.relationshipPaths.map((relation) => `- ${relation}`).join('\n')}` : '',
    '',
    chunk.content,
  ].filter((line) => line !== '').join('\n')).join('\n\n---\n\n');
}

export function reciprocalRankFusion<T extends { id: string }>(
  rankings: T[][],
  k = RRF_K,
): Array<{ item: T; score: number }> {
  const fused = new Map<string, { item: T; score: number }>();
  for (const ranking of rankings) {
    ranking.forEach((item, index) => {
      const current = fused.get(item.id) ?? { item, score: 0 };
      current.score += 1 / (k + index + 1);
      fused.set(item.id, current);
    });
  }
  return [...fused.values()].sort(
    (left, right) => right.score - left.score || left.item.id.localeCompare(right.item.id),
  );
}
