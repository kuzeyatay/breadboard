// Garden search vectors, filled while the computer is idle.
//
// Chat retrieval only reads vectors that already exist; embedding a large
// Garden takes minutes of CPU, so it never happens on a turn. Idle maintenance
// calls `fillRetrievalVectorsSlice` in short slices instead: it keeps every
// Garden's passage index current (one Garden at a time, in the background) and
// embeds the passages that have no vector yet, a batch at a time, until the
// slice's budget is spent or the user comes back.

import db from "./db.ts";
import {
  embeddingProviderFromEnv,
  fillMissingEmbeddings,
  indexedFingerprint,
  indexRetrievalGarden,
  type VectorFillResult,
} from "./semantic-retrieval.ts";

type Database = typeof db;

const BATCH_TIMEOUT_MS = 8_000;

const state = globalThis as typeof globalThis & {
  breadboardVectorFillGarden?: number;
  breadboardVectorFillIndexing?: Promise<void> | null;
};

/**
 * Bring one Garden's passage index up to date, off the slice. Indexing a cold
 * Garden can take tens of seconds and cannot be interrupted, so it runs on its
 * own, one Garden at a time, exactly as the chat path refreshes other Gardens.
 */
function refreshNextGarden(database: Database, contentPath: string): void {
  if (state.breadboardVectorFillIndexing) return;
  const gardens = database.prepare("SELECT slug, name FROM clusters ORDER BY id").all() as Array<{ slug: string; name: string }>;
  if (!gardens.length) return;
  const index = (state.breadboardVectorFillGarden ?? 0) % gardens.length;
  state.breadboardVectorFillGarden = index + 1;
  const garden = gardens[index];
  state.breadboardVectorFillIndexing = (async () => {
    const { lazyRetrievalGarden } = await import("./hermes/garden-reader.ts");
    const fresh = await lazyRetrievalGarden(contentPath, garden);
    if (indexedFingerprint(database, garden.slug) !== fresh.fingerprint) {
      await indexRetrievalGarden({ garden: fresh, database, embeddingProvider: null });
    }
  })()
    .catch(() => undefined)
    .finally(() => { state.breadboardVectorFillIndexing = null; });
}

export async function fillRetrievalVectorsSlice(input: {
  budgetMs: number;
  signal?: AbortSignal;
  database?: Database;
  contentPath?: string;
}): Promise<VectorFillResult | null> {
  if (input.signal?.aborted) return null;
  const database = input.database ?? db;
  const contentPath = input.contentPath ?? process.env.QUARTZ_CONTENT_PATH?.trim();
  if (contentPath) refreshNextGarden(database, contentPath);
  // The first batch on a new install also loads the model (a one-time ~65 MB
  // download inside ChatMock); a batch that outlives this simply retries on
  // the next idle slice.
  const provider = embeddingProviderFromEnv(BATCH_TIMEOUT_MS, input.signal);
  if (!provider) return null;
  try { return await fillMissingEmbeddings({ provider, budgetMs: input.budgetMs, signal: input.signal, database }); }
  catch (error) {
    if (input.signal?.aborted) return null;
    throw error;
  }
}
