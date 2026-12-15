import db from "../db.ts";
import { gardenDocumentHref } from "../chat-markdown-links.ts";
import { termWeights, type TermCounts } from "../semantic-lexical.ts";
import {
  cosineSimilarity,
  embeddingProviderFromEnv,
  indexedFingerprint,
  indexedPageChunks,
  indexRetrievalGarden,
  queryTermWeights,
  queryTokens,
  retrieveGraphRag,
  storedVector,
  tokenOverlap,
  type EmbeddingProvider,
  type RankedRetrievalChunk,
  type RetrievalGarden,
} from "../semantic-retrieval.ts";
import type { ThoughtTopology } from "../thought-topology/types.ts";

type Database = NonNullable<Parameters<typeof retrieveGraphRag>[0]["database"]>;

/** Passages another Garden may add beside the active one's. */
const OTHER_GARDEN_CHUNKS = 3;

/**
 * A passage is about the question when it holds at least half its weighted
 * words. "1.57 Hyperplanes" holds 0.59 of "definition of a hyperplane" (the
 * rare word); "1.48 Definition and Axioms of Fields" holds 0.41 (the common one).
 */
const FOCUSED_MIN_COVERAGE = 0.5;
// The active Garden is relevant by being open; another Garden earns a place
// only by naming what was asked: the question's rarest word and half its
// weight. Measured on 24 questions over 8 Gardens (2026-11-17): searching every
// Garden as one pool let Telecom's "Work" and "Internet Architecture" pages
// push the right in-Garden answers out.

/**
 * Another Garden's passage also earns a place when it means what was asked,
 * without sharing the rarest word: "why does the gain fall off at 20 dB per
 * decade" finds "Single-Pole Roll-Off". Measured on 18 questions over 5
 * Gardens (2026-11-28): 0.8 found the most answers (15 vs 13 keyword-only,
 * cross-Garden 6/8 vs 4/8) without adding off-topic passages; 0.7 lost one.
 */
const OTHER_GARDEN_MIN_COSINE = 0.8;

/** The question is embedded once per turn; past this the turn goes keyword-only. */
const QUERY_EMBED_TIMEOUT_MS = 4_000;

/**
 * The question's embedder for one turn, or null when no Garden has vectors
 * yet (a new install, before idle maintenance has filled any): then there is
 * nothing to compare against and no reason to wait on the model.
 */
function turnEmbedder(database: Database): EmbeddingProvider | null {
  const base = embeddingProviderFromEnv(QUERY_EMBED_TIMEOUT_MS);
  if (!base) return null;
  const any = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'semantic_embedding_cache'").get()
    && database.prepare("SELECT 1 FROM semantic_embedding_cache WHERE model = ? LIMIT 1").get(base.model);
  return any ? base : null;
}

let refreshQueue: Promise<unknown> = Promise.resolve();
const scheduledRefreshes = new WeakMap<Database, Set<string>>();
const RECHECK_MS = 60_000;

/** A Garden the reader is not in: searched as last indexed, checked off the turn. */
export interface OtherGarden {
  slug: string;
  name: string;
  rootPath: string;
  /** Its current fingerprint and page loader. Stats every page (~0.3 s for 24 Gardens), so never awaited on a turn. */
  resolve: () => Promise<RetrievalGarden>;
}

/**
 * Re-index a Garden off the turn if it changed. One at a time (a cold Garden
 * can take tens of seconds) and at most once a minute per Garden, so a busy
 * chat does not stat every page of every Garden on each message.
 */
function refreshLater(garden: OtherGarden, database: Database) {
  let scheduled = scheduledRefreshes.get(database);
  if (!scheduled) {
    scheduled = new Set();
    scheduledRefreshes.set(database, scheduled);
  }
  const { slug } = garden;
  if (scheduled.has(slug)) return;
  scheduled.add(slug);
  refreshQueue = refreshQueue
    .then(async () => {
      const fresh = await garden.resolve();
      if (indexedFingerprint(database, garden.slug) !== fresh.fingerprint) {
        await indexRetrievalGarden({ garden: fresh, database, embeddingProvider: null });
      }
    })
    .catch(() => undefined)
    .finally(() => {
      // Start the cooldown after the refresh finishes, including time queued
      // behind other Gardens. Drop the slug after the cooldown expires.
      setTimeout(() => scheduled.delete(slug), RECHECK_MS).unref();
    });
}

/** One Thought Topology edge leaving a page the search found. */
export interface GraphLink {
  gardenSlug: string;
  relPath: string;
  weight: number;
  /** The edge as a sentence, e.g. "Hyperplanes depends on Normal Vectors". */
  reads: string;
  /** A typed relation (depends on, extends, ...) rather than plain "related". */
  typed: boolean;
}

/** Passages the map links to the found pages, beyond what the search returned. */
const GRAPH_CHUNKS = 2;

/**
 * Follow the knowledge graph one step from the pages the search found. Word
 * matching cannot reach a prerequisite that never names the question's words;
 * the map's scored and typed links (and the user's own chat co-citations) can.
 * Each linked page contributes its passage closest to the question, labelled
 * with the edge that brought it in, strongest edges first.
 */
export function graphEvidence(input: {
  query: string;
  weights?: Map<string, number>;
  links: readonly GraphLink[];
  exclude: ReadonlySet<string>;
  database?: Database;
  limit?: number;
}): RankedRetrievalChunk[] {
  const database = input.database ?? db;
  const seen = new Set(input.exclude);
  const weights = input.weights ?? queryTermWeights(input.query, [...new Set(input.links.map((link) => link.gardenSlug))], database);
  const out: RankedRetrievalChunk[] = [];
  // A prerequisite or an extension says why the page matters; "related" only that it is near.
  const order = (link: GraphLink) => link.weight + (link.typed ? 1 : 0);
  for (const link of [...input.links].sort((left, right) => order(right) - order(left))) {
    const key = `${link.gardenSlug}\0${link.relPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const chunks = indexedPageChunks(link.gardenSlug, link.relPath, database);
    if (!chunks.length) continue;
    let best = chunks[0];
    let overlap = -1;
    for (const chunk of chunks) {
      const score = tokenOverlap(weights, `${chunk.heading} ${chunk.content}`);
      if (score > overlap) {
        best = chunk;
        overlap = score;
      }
    }
    // An untyped similarity with no shared terms is useful navigation,
    // but its first arbitrary passage is rarely useful evidence.
    if (!link.typed && overlap === 0) continue;
    out.push({ ...best, score: link.weight, relationshipPaths: [link.reads] });
    if (out.length >= (input.limit ?? GRAPH_CHUNKS)) break;
  }
  return out;
}

/**
 * Pages the user's earlier questions in this Garden led to, when an earlier
 * question is about this one. Reads the chat links of a topology passed through
 * withViewerChats (thought-topology/chat-nodes.ts): each says "You asked ...
 * and the answer cited P" (or "P is the closest page"). An earlier question
 * counts when it names the question's rarest word and half its weight, the
 * same bar as a passage from another Garden.
 */
export function pastQuestionLinks(input: {
  query: string;
  weights?: Map<string, number>;
  gardenSlug: string;
  topology: Pick<ThoughtTopology, "nodes" | "edges">;
  database?: Database;
}): GraphLink[] {
  const weights = input.weights ?? queryTermWeights(input.query, [input.gardenSlug], input.database ?? db);
  const [rarest] = weights.keys();
  if (!rarest) return [];
  const pages = new Map(input.topology.nodes.filter((node) => node.kind !== "chat").map((node) => [node.id, node]));
  const best = new Map<string, GraphLink>();
  for (const edge of input.topology.edges) {
    const page = pages.get(edge.target);
    const reads = edge.explanation?.text ?? "";
    if (!edge.source.startsWith("chat:") || !page) continue;
    // Match the earlier question only: the sentence also names the cited page,
    // whose title would let "is it a vector field?" match "Vector Fields".
    const asked = /^You asked "(.*)"(?: and the answer cited |; )/.exec(reads)?.[1];
    if (!asked) continue;
    const coverage = tokenOverlap(weights, asked);
    if (coverage < FOCUSED_MIN_COVERAGE || tokenOverlap(new Map([[rarest, 1]]), asked) === 0) continue;
    if (coverage > (best.get(page.relPath)?.weight ?? 0)) {
      // The old question is useful for ranking, but does not belong in the prompt.
      const reason = edge.origin === "inferred" ? "Similar to an earlier question." : "Cited for a similar question.";
      best.set(page.relPath, { gardenSlug: input.gardenSlug, relPath: page.relPath, weight: coverage, reads: reason, typed: true });
    }
  }
  return [...best.values()];
}

export interface CrossGardenRetrieval {
  chunks: RankedRetrievalChunk[];
  /** How many of `chunks`, from the start, come from the primary Gardens. */
  primaryCount: number;
  /**
   * The returned passages that are about the question, not just sharing a
   * word with it. Graph links are followed only from these: expanding from
   * "Definition and Axioms of Fields" for "definition of a hyperplane" pulled
   * in two vector-space pages (2026-11-17).
   */
  focused: RankedRetrievalChunk[];
  context: string;
  /** The question's rarest word, when no returned passage contains it: exact search may still find it. */
  notRetrieved: string[];
  /** Words of the question no searched Garden contains at all. */
  notInGardens: string[];
  lexicalUsed: boolean;
  semanticUsed: boolean;
  weights: Map<string, number>;
  /** Available when the primary search was a single active Garden. */
  activeWeights?: Map<string, number>;
}

/** Automatic chat evidence carries each citation beside its passage. Detailed
 * index metadata stays available on the search tool and in the source audit. */
export function formatGardenPassages(chunks: readonly RankedRetrievalChunk[]): string {
  return chunks.map((chunk) => {
    const url = gardenDocumentHref(chunk.gardenSlug, chunk.pageRelPath) ?? `/garden/${encodeURIComponent(chunk.gardenSlug)}`;
    const headings = [...new Set([chunk.sectionTitle, chunk.heading])].filter((heading) => heading && heading !== chunk.pageTitle);
    const source = [chunk.sourceFile, ...chunk.locations, ...chunk.evidenceAnchors]
      .filter((value) => value && value !== chunk.pageRelPath);
    const claims = chunk.claimTexts.filter((claim) => !chunk.content.includes(claim));
    return [
      `## [${chunk.pageTitle}](${url}) (${chunk.gardenName})`,
      headings.join(" / "),
      source.length ? `Source: ${[...new Set(source)].join(", ")}` : "",
      chunk.relationshipPaths.length ? `Related: ${chunk.relationshipPaths.join(" | ")}` : "",
      claims.length ? `Claims: ${claims.join("\n")}` : "",
      chunk.content,
    ].filter(Boolean).join("\n");
  }).join("\n\n");
}

/**
 * Evidence for one question from the Gardens in view and from every other
 * Garden the reader may open. The primary Gardens are indexed now, as before;
 * the others are searched as they were last indexed and refreshed afterwards,
 * so a turn never waits on a Garden the reader is not in.
 */
export async function retrieveAcrossGardens(input: {
  query: string;
  primary: RetrievalGarden[];
  others: OtherGarden[];
  database?: Database;
  maxChunks?: number;
  contextBudget?: number;
  /** The question's embedder. Defaults to the local model once any vectors exist; null is keyword-only. */
  embeddingProvider?: EmbeddingProvider | null;
}): Promise<CrossGardenRetrieval> {
  const database = input.database ?? db;
  const provider = input.embeddingProvider === undefined ? turnEmbedder(database) : input.embeddingProvider;
  // Both searches use existing page vectors, so only the question needs
  // embedding. Share the in-flight call, including failures, for this turn.
  let embedding: Promise<number[][]> | undefined;
  const embedder = provider && {
    model: provider.model,
    embed: () => embedding ??= provider.embed([input.query]),
  };
  const ready: RetrievalGarden[] = input.others.flatMap((garden) => {
    refreshLater(garden, database);
    const stored = indexedFingerprint(database, garden.slug);
    // Searching with the stored fingerprint is what keeps indexing off this turn.
    return stored === undefined ? [] : [{ slug: garden.slug, name: garden.name, rootPath: garden.rootPath, fingerprint: stored }];
  });
  const primaryCounts: TermCounts = { total: 0, matches: new Map() };
  const otherCounts: TermCounts = { total: 0, matches: new Map() };
  const search = (gardens: RetrievalGarden[], counts: TermCounts, maxChunks: number, contextBudget: number) => gardens.length
    ? retrieveGraphRag({
      query: input.query, gardens, database, embeddingProvider: embedder, indexEmbeddings: false, maxChunks, contextBudget,
      onTermCounts: (result) => Object.assign(counts, result),
    })
    : Promise.resolve(null);
  const [primary, other] = await Promise.all([
    search(input.primary, primaryCounts, input.maxChunks ?? 8, input.contextBudget ?? 14_000),
    search(ready, otherCounts, 6, 8_000),
  ]);

  // The two authorized scopes are disjoint. Pool their document counts,
  // keeping query order to break ties between equally rare words.
  const tokens = queryTokens(input.query);
  const combined: TermCounts = { total: primaryCounts.total + otherCounts.total, matches: new Map() };
  for (const token of tokens) {
    const n = (primaryCounts.matches.get(token) ?? 0) + (otherCounts.matches.get(token) ?? 0);
    if (n) combined.matches.set(token, n);
  }
  const sortedWeights = (counts: TermCounts) => new Map([...termWeights(counts)].sort((a, b) => b[1] - a[1]));
  const weights = sortedWeights(combined);
  const text = (chunk: RankedRetrievalChunk) => `${chunk.pageTitle} ${chunk.heading} ${chunk.content}`;
  const [rarest] = weights.keys();
  const mentions = (chunk: RankedRetrievalChunk, term: string | undefined) =>
    term !== undefined && tokenOverlap(new Map([[term, 1]]), text(chunk)) > 0;
  const semanticUsed = Boolean(primary?.semanticUsed || other?.semanticUsed);
  const queryVector = semanticUsed ? (await embedding)?.[0] : undefined;
  const means = (chunk: RankedRetrievalChunk) => {
    if (!queryVector || !embedder || !chunk.semanticRank) return false;
    const vector = storedVector(chunk.contentHash, embedder.model, database);
    return vector !== null && cosineSimilarity(queryVector, vector) >= OTHER_GARDEN_MIN_COSINE;
  };
  // Keep the search's best three even for paraphrases. Beyond that, drop
  // incidental hits on generic words. Rank by broad coverage bands so small
  // differences preserve the search engine's ordering within each band.
  const rank = (chunks: RankedRetrievalChunk[], primary: boolean) => chunks
    .map((chunk, index) => {
      const coverage = tokenOverlap(weights, text(chunk));
      const named = mentions(chunk, rarest);
      const byWords = coverage >= FOCUSED_MIN_COVERAGE;
      const byMeaning = (!byWords || (!primary && !named)) && means(chunk);
      const close = byWords || byMeaning;
      const keep = primary ? index < 3 || close || named : (named && byWords) || byMeaning;
      return { chunk, close, keep, band: Math.round(coverage * 4) };
    })
    .filter(({ keep }) => keep)
    .sort((a, b) => b.band - a.band);
  const main = rank(primary?.chunks ?? [], true);
  const extra = rank(other?.chunks ?? [], false).slice(0, OTHER_GARDEN_CHUNKS);
  const ranked = [...main, ...extra];
  const chunks = ranked.map(({ chunk }) => chunk);
  return {
    chunks,
    primaryCount: main.length,
    focused: ranked.filter(({ close }) => close).map(({ chunk }) => chunk),
    notRetrieved: rarest && !chunks.some((chunk) => mentions(chunk, rarest)) ? [rarest] : [],
    notInGardens: tokens.filter((term) => term.length > 3 && !weights.has(term)),
    context: [
      formatGardenPassages(chunks.slice(0, main.length)),
      extra.length
        ? `# From the user's ${input.primary.length ? "other " : ""}Gardens\n\n${formatGardenPassages(chunks.slice(main.length))}`
        : "",
    ].filter(Boolean).join("\n\n---\n\n"),
    lexicalUsed: Boolean(primary?.lexicalUsed || other?.lexicalUsed),
    semanticUsed,
    weights,
    activeWeights: input.primary.length === 1 ? sortedWeights(primaryCounts) : undefined,
  };
}
