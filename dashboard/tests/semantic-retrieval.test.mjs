import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { cosineSimilarity, decodeVector, readVectorCandidates } from "../src/lib/semantic-vectors.ts";
import {
  clearLearnSemanticChunks,
  ensureSemanticRetrievalSchema,
  fillMissingEmbeddings,
  headingAwareChunks,
  indexRetrievalGarden,
  queryTermWeights,
  readQueryTermWeights,
  reciprocalRankFusion,
  retrieveGraphRag,
} from "../src/lib/semantic-retrieval.ts";
import {
  createEmptyClaimStore,
  createEmptyConceptRegistry,
  mergeConcept,
  normalizeClaimRecord,
} from "../src/lib/semantic-core.ts";

test("binary and legacy Garden ranking preserve exact scores and tie order across worker boundaries", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-order-"));
  const file = path.join(root, "index.db");
  let db = new Database(file);
  t.after(() => { if (db.open) db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec(`
    CREATE TABLE semantic_chunks (id TEXT PRIMARY KEY, garden_slug TEXT, content_hash TEXT, content TEXT);
    CREATE TABLE semantic_embedding_cache (content_hash TEXT, model TEXT, vector_json TEXT, vector_blob BLOB,
      PRIMARY KEY(content_hash,model));
  `);
  const binary = Buffer.from(Float32Array.from([1, 0, 0]).buffer);
  const insert = db.prepare("INSERT INTO semantic_chunks VALUES(?,?,?,?)");
  const embed = db.prepare("INSERT INTO semantic_embedding_cache VALUES(?,?,?,?)");
  for (const garden of ["alpha", "beta", "private"]) {
    for (let i = 0; i < 140; i++) {
      const id = garden + "-" + String(139 - i).padStart(3, "0");
      insert.run(id, garden, id, "Passage " + id);
      embed.run(id, "fixture", i % 2 ? "[1,0,0]" : "[]", i % 2 ? null : binary);
    }
  }
  for (const [id, model, json] of [["a-wrong", "other", "[1,0,0]"], ["a-zero", "fixture", "[0,0,0]"],
    ["a-invalid", "fixture", "{bad"], ["a-short", "fixture", "[1]"]]) {
    insert.run(id, "beta", id, "Excluded");
    embed.run(id, model, json, null);
  }
  db.close();
  db = new Database(file, { readonly: true });
  const query = { gardens: ["beta", "alpha", "beta"], queryVector: [1,0,0], model: "fixture" };
  const worker = await readVectorCandidates(db, query, true);
  assert.deepEqual(worker, await readVectorCandidates(db, query));
  assert.deepEqual(worker.map(r => r.content), Array.from({ length: 60 }, (_, i) =>
    "Passage beta-" + String(i).padStart(3, "0")));
  assert.deepEqual(await readVectorCandidates(db, { ...query, queryVector: [0,0,0] }, true), []);
  // Keep the older schema above as a separate read-only fallback. A larger
  // populated library can join the two covering indexes without copying text.
  db.close();
  db = new Database(file);
  db.exec(`
    CREATE INDEX idx_semantic_chunks_content_hash ON semantic_chunks(content_hash);
    CREATE INDEX idx_semantic_chunks_garden_id ON semantic_chunks(garden_slug,id);
    INSERT INTO semantic_chunks (rowid,id,garden_slug,content_hash,content)
      VALUES (9007199254740993,'zz-duplicate','alpha','beta-000','Authorized duplicate');
    INSERT INTO semantic_chunks VALUES ('0-private','private','beta-000','Private duplicate');
  `);
  const insertMissing = db.prepare("INSERT INTO semantic_chunks VALUES(?,?,?,?)");
  db.transaction(() => {
    for (let i = 0; i < 2_000; i++) insertMissing.run("empty-" + i, "alpha", "missing", "");
  })();
  db.close();
  const statements = [];
  db = new Database(file, { readonly: true, verbose: sql => statements.push(sql) });
  assert.deepEqual(await readVectorCandidates(db, query, true), worker);
  assert.ok(statements.some(sql => sql.includes("INDEXED BY idx_semantic_chunks_content_hash")));
  const small = { ...query, gardens: ["beta"] };
  assert.deepEqual(await readVectorCandidates(db, small, true), worker);
  db.close();
  db = new Database(file);
  db.exec("DROP INDEX idx_semantic_chunks_garden_id");
  db.close();
  db = new Database(file, { readonly: true });
  assert.deepEqual(await readVectorCandidates(db, query, true), worker);

  const unaligned = new Uint8Array(binary.length + 3);
  unaligned.set(binary, 1);
  const decoded = decodeVector({ vector_blob: unaligned.subarray(1) });
  assert.deepEqual([...decoded], [1,0,0]);
  assert.equal(cosineSimilarity([2, -1, 3], decoded), 2 / Math.sqrt(14));
  unaligned.fill(0);
  assert.deepEqual([...decoded], [1,0,0], "stored values remain owned by the caller");
});

function knowledgeNode(overrides) {
  return {
    id: overrides.relPath,
    slug: path.basename(overrides.relPath, ".md"),
    fileName: path.basename(overrides.relPath),
    folder: path.dirname(overrides.relPath),
    relPath: overrides.relPath,
    title: overrides.title,
    type: overrides.type ?? "learning-page",
    sourceType: overrides.sourceType ?? "lecture notes",
    sourceFile: "reader.pdf",
    sourcePdf: "reader.pdf",
    sourceDocument: "reader.pdf",
    textbookPage: "",
    breadboardType: overrides.breadboardType ?? "learning_page",
    draft: "false",
    generatedBy: "test",
    generated_by: "test",
    internal: "false",
    flagColor: "",
    locations: overrides.locations ?? [],
    sourceAnchors: overrides.sourceAnchors ?? [],
    tags: [...overrides.primaryConcepts, ...(overrides.supportingConcepts ?? [])],
    primaryConcepts: overrides.primaryConcepts,
    supportingConcepts: overrides.supportingConcepts ?? [],
    claimIds: overrides.claimIds ?? [],
    related: [],
    date: "",
    wordCount: overrides.content.split(/\s+/).length,
    excerpt: overrides.content.slice(0, 120),
    content: overrides.content,
  };
}

function makeRetrievalGarden() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-retrieval-"));
  fs.mkdirSync(path.join(root, ".breadboard"), { recursive: true });
  let registry = createEmptyConceptRegistry("fixture");
  registry = mergeConcept(registry, {
    slug: "lif-neuron",
    preferredLabel: "Leaky integrate-and-fire neuron",
    aliases: ["LIF"],
  });
  registry = mergeConcept(registry, {
    slug: "spike-threshold",
    preferredLabel: "Spike threshold",
    relations: [],
  });
  for (const slug of [
    "surrogate-gradient",
    "ann-to-snn-conversion",
    "stdp",
    "energy-efficiency",
    "inference-latency",
    "spike-count",
    "energy-accuracy-tradeoff",
  ]) {
    registry = mergeConcept(registry, { slug });
  }
  const claim = normalizeClaimRecord({
    text: "A LIF neuron emits a spike when membrane potential crosses its threshold.",
    subject: "lif-neuron",
    predicate: "emits-when",
    object: "spike-threshold",
    learningUnitId: "unit-lif",
    pageRelPath: "learning/neurons/lif.md",
    evidenceAnchors: ["S1.P4"],
    status: "source-verified",
    registry,
  });
  fs.writeFileSync(path.join(root, ".breadboard/concept-registry.json"), `${JSON.stringify(registry, null, 2)}\n`);
  fs.writeFileSync(path.join(root, ".breadboard/claims.json"), `${JSON.stringify({
    ...createEmptyClaimStore("fixture"),
    claims: [claim],
  }, null, 2)}\n`);

  const lif = knowledgeNode({
    relPath: "learning/neurons/lif.md",
    title: "Leaky integrate-and-fire dynamics",
    primaryConcepts: ["lif-neuron"],
    claimIds: [claim.id],
    sourceAnchors: ["S1.P4"],
    content: "# Membrane dynamics\n\nThe neuron integrates current while leakage reduces its state over time.",
  });
  const threshold = knowledgeNode({
    relPath: "learning/neurons/threshold.md",
    title: "Threshold crossing and reset",
    primaryConcepts: ["spike-threshold"],
    sourceAnchors: ["S1.P5"],
    content: "# Firing rule\n\nCrossing the boundary creates an output event, followed by a reset.",
  });
  const training = knowledgeNode({
    relPath: "learning/training/surrogate.md",
    title: "Surrogate-gradient training",
    primaryConcepts: ["surrogate-gradient"],
    supportingConcepts: ["energy-efficiency"],
    sourceAnchors: ["S1.P8"],
    content: "# Training strategy\n\nSurrogate gradients enable direct training while trading classification accuracy against energy cost.",
  });
  const comparison = knowledgeNode({
    relPath: "learning/comparison/tradeoffs.md",
    title: "Accuracy and energy tradeoffs",
    primaryConcepts: ["energy-accuracy-tradeoff"],
    supportingConcepts: ["surrogate-gradient", "ann-to-snn-conversion", "stdp", "energy-efficiency"],
    sourceAnchors: ["S1.P9.T1"],
    content: "# Choosing a strategy\n\nCompare surrogate training, ANN-to-SNN conversion, and STDP by accuracy, energy, latency, and spike count.",
  });
  const slides = knowledgeNode({
    relPath: "sources/slides.md",
    title: "Deployment slides",
    type: "source-document",
    breadboardType: "source_document",
    sourceType: "slides",
    primaryConcepts: [],
    sourceAnchors: ["S2.P2"],
    content: "# Authority fixture\n\nmatchedauthorityphrase explains the deployment constraint.",
  });
  const lecture = knowledgeNode({
    relPath: "sources/lecture.md",
    title: "Deployment lecture notes",
    type: "source-document",
    breadboardType: "source_document",
    sourceType: "lecture notes",
    primaryConcepts: [],
    sourceAnchors: ["S3.P2"],
    content: "# Authority fixture\n\nmatchedauthorityphrase explains the deployment constraint.",
  });
  return {
    root,
    garden: {
      slug: "fixture",
      name: "Fixture garden",
      rootPath: root,
      knowledge: {
        nodes: [lif, threshold, training, comparison, slides, lecture],
        edges: [],
        tree: [],
        orphanTopics: [],
        stats: {
          documents: 2,
          topics: 0,
          textbookPages: 0,
          conceptNodes: 0,
          learningPages: 4,
          generatedNotes: 0,
          links: 0,
          words: lif.wordCount + threshold.wordCount + training.wordCount + comparison.wordCount + slides.wordCount + lecture.wordCount,
        },
      },
    },
  };
}

describe("semantic retrieval", () => {
  test("a warm search opens the claim store only when it has concepts to expand", async t => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await indexRetrievalGarden({ garden: { ...garden, fingerprint: "ready" }, database });
    const snapshot = { slug: garden.slug, name: garden.name, rootPath: root, fingerprint: "ready" };
    const search = query => retrieveGraphRag({ database, gardens: [snapshot], query, embeddingProvider: null });
    const read = t.mock.method(fs, "readFileSync");
    const claimReads = () => read.mock.calls.filter(({ arguments: [file] }) => String(file).endsWith("claims.json")).length;
    assert.equal((await search("zzyzzxfoobar")).chunks.length, 0);
    assert.equal(claimReads(), 0);
    assert.ok((await search("LIF threshold")).chunks.length > 0);
    assert.equal(claimReads(), 1);
  });

  test("a cached search that overlaps a completed refresh cannot erase the newer index", async t => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(path.join(root, "refreshed.sqlite"));
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const snapshot = { slug: garden.slug, name: garden.name, rootPath: root, fingerprint: "old" };
    await indexRetrievalGarden({ garden: { ...garden, fingerprint: "old" }, database });
    const latest = await indexRetrievalGarden({ garden: { ...garden, fingerprint: "new" }, database });
    const result = await retrieveGraphRag({ database, gardens: [snapshot], query: "LIF threshold", embeddingProvider: null });
    assert.ok(result.chunks.length > 0);
    assert.equal(result.indexedChunks, latest.indexedChunks);
    assert.equal(database.prepare("SELECT fingerprint FROM semantic_garden_fingerprints WHERE garden_slug = ?").pluck().get(garden.slug), "new");
  });

  test("overlapping cold searches read a changed Garden once and both receive its committed count", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(path.join(root, "overlap.sqlite"));
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const firstRead = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let reads = 0;
    const lazy = {
      ...garden, fingerprint: "same-input", knowledge: undefined,
      async loadNodes() {
        reads++;
        firstRead.resolve();
        await resume.promise;
        return garden.knowledge.nodes;
      },
    };
    const first = indexRetrievalGarden({ garden: lazy, database, embeddingProvider: null });
    await firstRead.promise;
    const second = indexRetrievalGarden({ garden: lazy, database, embeddingProvider: null });
    resume.resolve();
    const [indexed, reused] = await Promise.all([first, second]);
    assert.equal(reads, 1);
    assert.ok(indexed.changedPages > 0);
    assert.deepEqual(reused, { changedPages: 0, indexedChunks: indexed.indexedChunks });
  });

  test("idle vector maintenance resumes a bounded cache pass across restarts and revisits earlier writes", async t => {
    const { root, garden } = makeRetrievalGarden();
    const file = path.join(root, "maintenance.sqlite");
    const queries = [];
    let database = new Database(file, { verbose: sql => queries.push(sql) });
    t.after(() => { if (database.open) database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await indexRetrievalGarden({ garden, database, embeddingProvider: null });
    database.exec("DROP INDEX idx_semantic_chunks_garden_id");
    const insert = database.prepare("INSERT INTO semantic_embedding_cache(content_hash, model, vector_json, vector_blob, dimensions, created_at) VALUES (?, 'fixture', ?, ?, 1, '')");
    database.transaction(() => {
      for (let i = 0; i < 500; i++) insert.run(String(i), "", Buffer.alloc(4));
      insert.run("late", "[1]", null);
    })();
    let providerCalls = 0;
    const provider = { model: "fixture", embed: async () => { providerCalls++; return []; } };
    const slice = budgetMs => fillMissingEmbeddings({ database, provider, budgetMs });
    assert.equal((await slice(0)).converted, 0);
    assert.equal(database.prepare("SELECT last_rowid FROM semantic_vector_conversion_cursor").pluck().get(), 500);
    database.close();
    database = new Database(file, { verbose: sql => queries.push(sql) });
    ensureSemanticRetrievalSchema(database);
    assert.deepEqual(database.prepare("SELECT name FROM sqlite_master WHERE name IN ('idx_semantic_chunks_garden_id', 'idx_semantic_vectors_to_convert')").all(), []);
    assert.equal((await slice(0)).converted, 1);
    database.prepare("UPDATE semantic_embedding_cache SET vector_json = '[2]', vector_blob = NULL WHERE content_hash = '0'").run();
    const result = await slice(30_000);
    assert.equal(result.converted, 1);
    assert.equal(providerCalls, 1);
    assert.equal(result.embedded, 0);
    assert.equal(result.remaining, 6);
    assert.ok(!queries.some(sql => /count\(DISTINCT c\.content_hash\)|min\(c\.content\)/i.test(sql)), "missing-vector scans stay off the request connection");
    await assert.rejects(fillMissingEmbeddings({ database, provider, budgetMs: 1_000, signal: AbortSignal.abort() }), { name: "AbortError" });
  });

  test("file-backed graph expansion matches the in-memory ranking on a populated database without a composite index", async t => {
    const { root, garden } = makeRetrievalGarden();
    const queries = [];
    const memory = new Database(":memory:");
    const file = new Database(path.join(root, "graph.sqlite"), { verbose: sql => queries.push(sql) });
    t.after(() => { file.close(); memory.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await indexRetrievalGarden({ garden: { ...garden, slug: "outside" }, database: file, embeddingProvider: null });
    file.exec("DROP INDEX idx_semantic_chunks_garden_id");
    const search = database => retrieveGraphRag({ database, gardens: [garden], query: "How does a LIF model integrate current?", maxChunks: 4, embeddingProvider: null });
    const expected = await search(memory);
    const actual = await search(file);
    const rankedPaths = result => result.chunks.map(chunk => [chunk.id, chunk.relationshipPaths]);
    assert.deepEqual(rankedPaths(actual), rankedPaths(expected));
    assert.ok(actual.chunks.some(chunk => chunk.relationshipPaths.some(relation => relation.includes("emits-when"))));
    assert.ok(!queries.some(sql => /SELECT id, primary_concepts, supporting_concepts FROM semantic_chunks/i.test(sql)));
  });

  test("a read-only index caller cannot publish changes through a writable worker", async t => {
    const { root, garden } = makeRetrievalGarden();
    const file = path.join(root, "readonly.sqlite");
    const writer = new Database(file);
    t.after(() => { writer.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await indexRetrievalGarden({ garden: { ...garden, fingerprint: "initial" }, database: writer });
    for (const readonly of [true, false]) {
      const reader = new Database(file, { readonly });
      if (!readonly) reader.pragma("query_only = ON");
      try {
        await assert.rejects(indexRetrievalGarden({ garden: { ...garden, fingerprint: "changed" }, database: reader }), /readonly|read.only/i);
        assert.equal(writer.prepare("SELECT fingerprint FROM semantic_garden_fingerprints").pluck().get(), "initial");
      } finally { reader.close(); }
    }
  });

  test("cancelling an index after the first staged batch preserves the published Garden and releases the worker", async t => {
    const { dashboardReadWorker } = await import("../src/lib/dashboard-read-worker.ts");
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(path.join(root, "cancel.sqlite"));
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await indexRetrievalGarden({ garden: { ...garden, fingerprint: "published" }, database });
    const { chunks } = await retrieveGraphRag({ database, gardens: [garden], query: "threshold", embeddingProvider: null });
    const staged = { ...chunks[0], pageHash: "staged", conceptTerms: [] };
    const index = dashboardReadWorker("src/lib/semantic-index-worker.ts", "Test index");
    const job = { file: database.name, garden: garden.slug, fingerprint: "replacement" };
    const controller = new AbortController();
    function* interrupted() {
      yield [staged];
      controller.abort();
    }
    await assert.rejects(index(job, controller.signal, interrupted()), { name: "AbortError" });
    assert.equal(database.prepare("SELECT count(*) FROM semantic_chunks").pluck().get(), 6);
    assert.equal(database.prepare("SELECT count(*) FROM semantic_chunks_fts").pluck().get(), 6);
    assert.equal(database.prepare("SELECT fingerprint FROM semantic_garden_fingerprints").pluck().get(), "published");
    assert.equal(await index(job, undefined, [[staged]].values()), 1);
    assert.deepEqual(database.prepare("SELECT id FROM semantic_chunks_fts").pluck().all(), [staged.id]);
    assert.equal(database.prepare("SELECT fingerprint FROM semantic_garden_fingerprints").pluck().get(), "replacement");
  });

  test("file-backed search ranks weighted passages in the worker within the requested gardens", async t => {
    const { root, garden } = makeRetrievalGarden();
    const queries = [];
    const database = new Database(path.join(root, "search.sqlite"), { verbose: sql => queries.push(sql) });
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await indexRetrievalGarden({ garden: { ...garden, slug: "outside" }, database, embeddingProvider: null });
    const result = await retrieveGraphRag({ database, gardens: [garden], query: "threshold", embeddingProvider: null });
    assert.ok(result.chunks.some(chunk => chunk.lexicalRank));
    assert.ok(result.chunks.every(chunk => chunk.gardenSlug === garden.slug));
    const target = database.prepare("SELECT id, content_hash FROM semantic_chunks WHERE garden_slug = ? ORDER BY id LIMIT 1").get(garden.slug);
    database.prepare("INSERT INTO semantic_embedding_cache(content_hash, model, vector_json, dimensions, created_at) VALUES (?, 'fixture', '[1,0]', 2, 'now')").run(target.content_hash);
    queries.length = 0;
    const vector = await retrieveGraphRag({ database, gardens: [garden], query: "unmatchedquery",
      indexEmbeddings: false, embeddingProvider: { model: "fixture", embed: async () => [[1, 0]] } });
    assert.ok(vector.semanticUsed);
    assert.equal(vector.chunks[0].id, target.id);
    assert.ok(vector.chunks.every(chunk => chunk.gardenSlug === garden.slug));
    assert.ok(!queries.some(sql => sql.includes("SELECT c.id, c.content_hash, e.vector_json")), "the request connection never scans the vector cache");
    const expectedWeights = queryTermWeights("threshold cortex", [garden.slug], database);
    queries.length = 0;
    assert.deepEqual(await readQueryTermWeights("threshold cortex", [garden.slug], database), expectedWeights);
    assert.ok(!queries.some(sql => sql.includes("semantic_chunks_fts MATCH")), "ranking linked evidence also reads term counts off-thread");
    await assert.rejects(retrieveGraphRag({ database, gardens: [garden], query: "threshold", signal: AbortSignal.abort() }), { name: "AbortError" });
  });
  for (const storage of ["memory", "file"]) test(`batch index updates atomically preserve the previous FTS rows and fingerprint on failure (${storage})`, async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(storage === "memory" ? ":memory:" : path.join(root, "rollback.sqlite"));
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    garden.fingerprint = "original";
    await indexRetrievalGarden({ garden, database });
    const before = database.prepare("SELECT id, content FROM semantic_chunks ORDER BY id").all();
    const ftsBefore = database.prepare("SELECT id, content FROM semantic_chunks_fts ORDER BY id").all();
    garden.knowledge.nodes[0].content += "\nUpdated content";
    garden.knowledge.nodes.pop();
    garden.fingerprint = "updated";
    database.exec("CREATE TRIGGER reject_index_insert BEFORE INSERT ON semantic_chunks BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
    await assert.rejects(indexRetrievalGarden({ garden, database }), /test write failure/);
    assert.deepEqual(database.prepare("SELECT id, content FROM semantic_chunks ORDER BY id").all(), before);
    assert.deepEqual(database.prepare("SELECT id, content FROM semantic_chunks_fts ORDER BY id").all(), ftsBefore);
    assert.equal(database.prepare("SELECT fingerprint FROM semantic_garden_fingerprints").pluck().get(), "original");
    database.exec("DROP TRIGGER reject_index_insert");
    await indexRetrievalGarden({ garden, database });
    assert.equal(database.prepare("SELECT fingerprint FROM semantic_garden_fingerprints").pluck().get(), "updated");
    assert.equal(database.prepare("SELECT count(*) n FROM semantic_chunks WHERE page_rel_path = 'sources/lecture.md'").get().n, 0);
    assert.deepEqual(database.prepare("SELECT id FROM semantic_chunks ORDER BY id").all(), database.prepare("SELECT id FROM semantic_chunks_fts ORDER BY id").all());
  });

  test("interactive retrieval embeds only the query and retains lexical evidence on failure", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const calls = [];
    const query = "membrane leakage";
    const result = await retrieveGraphRag({ garden, gardens: [garden], database, query, indexEmbeddings: false,
      embeddingProvider: { model: "offline", embed: async (texts) => { calls.push(texts); throw new Error("unavailable"); } } });
    assert.deepEqual(calls, [[query]]);
    assert.equal(result.lexicalUsed, true);
    assert.ok(result.chunks.length);
    assert.match(result.embeddingWarning, /unavailable/);
  });

  test("chunks by headings while preserving fenced and display-math blocks", () => {
    const chunks = headingAwareChunks(`# Model

Intro paragraph.

\`\`\`ts
const state = update(input)
\`\`\`

## Equation

$$
v(t) = v_0 e^{-t / tau}
$$`, { targetWords: 8, maxWords: 12, overlapWords: 0 });

    assert.ok(chunks.some((chunk) => chunk.content.includes("const state = update(input)")));
    assert.ok(chunks.some((chunk) => chunk.content.includes("v(t) = v_0")));
    assert.ok(chunks.some((chunk) => chunk.heading === "Equation"));
  });

  test("indexes changed pages only and expands one hop over typed claims", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const first = await indexRetrievalGarden({ garden, database, embeddingProvider: null });
    const second = await indexRetrievalGarden({ garden, database, embeddingProvider: null });
    assert.equal(first.changedPages, 6);
    assert.equal(second.changedPages, 0);

    const result = await retrieveGraphRag({
      query: "How does a LIF model integrate current?",
      gardens: [garden],
      database,
      embeddingProvider: null,
      maxChunks: 4,
    });

    assert.equal(result.lexicalUsed, true);
    assert.equal(result.semanticUsed, false);
    assert.equal(result.chunks[0].pageRelPath, "learning/neurons/lif.md");
    const expanded = result.chunks.find((chunk) => chunk.pageRelPath === "learning/neurons/threshold.md");
    assert.ok(expanded);
    assert.ok(expanded.relationshipPaths.some((item) => item.includes("emits-when")));
    assert.match(result.context, /Evidence anchors: S1\.P4/);
  });

  test("indexes only visible pages and uses their full nested path for navigation", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const visible = knowledgeNode({
      relPath: "Concepts/1. Fields/vector-fields.md",
      title: "Vector fields",
      primaryConcepts: [],
      content:
        '---\ntitle: "Vector fields"\nsource_file: "lecture.pdf"\n---\n\n# Definition\n\nA vector field assigns a vector to each point.',
    });
    visible.generated_by = "document_ingestion";
    const hidden = knowledgeNode({
      relPath: "1. Legacy/hidden-vector-fields.md",
      title: "Hidden vector fields",
      primaryConcepts: [],
      content: "# Hidden\n\nInternal ingestion scaffolding.",
    });
    hidden.internal = "true";
    garden.knowledge.nodes = [visible, hidden];

    const indexed = await indexRetrievalGarden({
      garden,
      database,
      embeddingProvider: null,
    });
    assert.equal(indexed.changedPages, 1);
    const rows = database
      .prepare(
        "SELECT DISTINCT page_slug, page_rel_path, section_title, content FROM semantic_chunks ORDER BY page_rel_path",
      )
      .all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].page_slug, "Concepts/1. Fields/vector-fields");
    assert.equal(rows[0].page_rel_path, "Concepts/1. Fields/vector-fields.md");
    assert.equal(rows[0].section_title, "1. Fields");
    assert.doesNotMatch(rows[0].content, /source_file|title:/);
    assert.match(rows[0].content, /A vector field assigns a vector/);
  });

  test("clears only scoped learner chunks, removing FTS rows before base rows", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const deletes = [];
    const database = new Database(":memory:", { verbose: sql => {
      if (/^DELETE FROM semantic_chunks_fts WHERE id IN/i.test(sql.trim())) deletes.push(sql);
    } });
    t.after(() => {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const otherGarden = { ...garden, slug: "other", name: "Other garden" };
    await indexRetrievalGarden({ garden, database, embeddingProvider: null });
    await indexRetrievalGarden({ garden: otherGarden, database, embeddingProvider: null });

    // A legacy/frontmatter-marked learner page can live outside learning/.
    // Clear receives this exact path from the independently verified filesystem
    // cleanup and must remove its semantic rows too.
    database.prepare(
      "UPDATE semantic_chunks SET page_rel_path = ? WHERE garden_slug = ? AND page_rel_path = ?",
    ).run("notes/generated.md", garden.slug, "learning/neurons/threshold.md");

    const count = (sql, ...params) => database.prepare(sql).get(...params).count;
    const targetChunks = count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path = ?",
      garden.slug,
      "learning/neurons/lif.md",
    );
    const fixtureSourceChunks = count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path LIKE 'sources/%'",
      garden.slug,
    );
    const otherChunks = count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ?",
      otherGarden.slug,
    );

    const scoped = clearLearnSemanticChunks({
      gardenSlug: garden.slug,
      pageRelPaths: [
        ...Array.from({ length: 1_000 }, (_, i) => `learning/absent-${i}.md`),
        "LEARNING\\neurons\\lif.md",
        "learning/neurons/lif.md",
        "sources/lecture.md",
      ],
    }, database);
    assert.equal(deletes.length, 1, "clearing 1,000 paths reads the full-text index only once");
    assert.deepEqual(scoped, {
      deletedChunks: targetChunks,
      deletedFtsRows: targetChunks,
    });
    assert.equal(count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path = ?",
      garden.slug,
      "learning/neurons/lif.md",
    ), 0);
    assert.equal(count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path LIKE 'sources/%'",
      garden.slug,
    ), fixtureSourceChunks);
    assert.equal(count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ?",
      otherGarden.slug,
    ), otherChunks);

    const remaining = clearLearnSemanticChunks({
      gardenSlug: garden.slug,
      verifiedGeneratedPageRelPaths: ["notes/generated.md"],
    }, database);
    assert.ok(remaining.deletedChunks > 0);
    assert.equal(remaining.deletedFtsRows, remaining.deletedChunks);
    assert.equal(count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path LIKE 'learning/%'",
      garden.slug,
    ), 0);
    assert.equal(count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path = ?",
      garden.slug,
      "notes/generated.md",
    ), 0);
    assert.equal(count(
      "SELECT COUNT(*) AS count FROM semantic_chunks_fts WHERE garden_slug = ?",
      garden.slug,
    ), fixtureSourceChunks);
    assert.equal(count(
      "SELECT COUNT(*) AS count FROM semantic_chunks WHERE garden_slug = ?",
      otherGarden.slug,
    ), otherChunks);
  });

  test("resolves LIF aliases and exact source anchors through BM25", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    for (const query of ["LIF", "leaky integrate fire", "threshold neuron model", "S1.P4"]) {
      const result = await retrieveGraphRag({
        query,
        gardens: [garden],
        database,
        embeddingProvider: null,
        maxChunks: 4,
      });
      assert.equal(result.chunks[0]?.pageRelPath, "learning/neurons/lif.md", query);
    }
  });

  test("a concept must be named and a source anchor must match through its final digit", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const lookup = query => retrieveGraphRag({ query, gardens:[garden], database, embeddingProvider:null });
    for (const q of ["How does LIF work?", "Spike thresholds", "the leaky integrate-and-fire neuron"]) {
      assert.ok((await lookup(q)).resolvedConceptIds.length, q);
    }
    for (const q of ["shelf life", "liftoff", "lifting equipment"]) {
      assert.deepEqual((await lookup(q)).resolvedConceptIds, [], q);
    }
    const score = async q => (await lookup(q)).chunks.find(c=>c.pageRelPath.endsWith("/lif.md"))?.score ?? 0;
    assert.ok((await score("neuron S1.P4")) > (await score("neuron S1.P40")) + 0.2);
  });

  test("retrieves both training and comparison evidence for a tradeoff question", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const result = await retrieveGraphRag({
      query: "Which training strategy trades accuracy against energy?",
      gardens: [garden],
      database,
      embeddingProvider: null,
      maxChunks: 6,
    });
    const pages = new Set(result.chunks.map((chunk) => chunk.pageRelPath));
    assert.ok(pages.has("learning/training/surrogate.md"));
    assert.ok(pages.has("learning/comparison/tradeoffs.md"));
  });

  test("uses configured embeddings and falls back honestly when they fail", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const semanticDb = new Database(":memory:");
    const fallbackDb = new Database(":memory:");
    t.after(() => {
      semanticDb.close();
      fallbackDb.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const provider = {
      model: "fixture-embedding",
      async embed(texts) {
        return texts.map((text) =>
          /semantic-vector-query|Crossing the boundary/i.test(text) ? [1, 0] : [0, 1]);
      },
    };
    const semantic = await retrieveGraphRag({
      query: "semantic-vector-query",
      gardens: [garden],
      database: semanticDb,
      embeddingProvider: provider,
      maxChunks: 3,
    });
    assert.equal(semantic.semanticUsed, true);
    assert.equal(semantic.chunks[0]?.pageRelPath, "learning/neurons/threshold.md");

    const failingProvider = {
      model: "broken-embedding",
      async embed() {
        throw new Error("fixture embedding unavailable");
      },
    };
    const fallback = await retrieveGraphRag({
      query: "LIF integrates current",
      gardens: [garden],
      database: fallbackDb,
      embeddingProvider: failingProvider,
      maxChunks: 3,
    });
    assert.equal(fallback.semanticUsed, false);
    assert.match(fallback.embeddingWarning ?? "", /fixture embedding unavailable/);
    assert.equal(fallback.chunks[0]?.pageRelPath, "learning/neurons/lif.md");
  });

  test("interactive semantic search uses only cached vectors in its authorized Gardens and model", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const queries = [];
    const database = new Database(":memory:", { verbose: sql => queries.push(sql) });
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const outside = { ...garden, slug: "outside", name: "Outside" };
    await indexRetrievalGarden({ garden, database, embeddingProvider: null });
    await indexRetrievalGarden({ garden: outside, database, embeddingProvider: null });
    const target = database.prepare("SELECT * FROM semantic_chunks WHERE garden_slug = ? AND page_rel_path = ? LIMIT 1")
      .get(garden.slug, "learning/neurons/threshold.md");
    database.prepare("INSERT INTO semantic_embedding_cache(content_hash, model, vector_json, dimensions, created_at) VALUES(?,?,?,?,?)")
      .run(target.content_hash, "partial-cache", "[1,0]", 2, new Date().toISOString());
    const calls = [];
    queries.length = 0;
    const result = await retrieveGraphRag({ query: "unmatchedquery", gardens: [garden], database,
      indexEmbeddings: false, embeddingProvider: { model: "partial-cache", embed: async texts => { calls.push(texts); return [[1, 0]]; } } });
    assert.deepEqual(calls, [["unmatchedquery"]]);
    assert.equal(result.semanticUsed, true);
    assert.equal(result.chunks[0].id, target.id);
    assert.ok(result.chunks.every(chunk => chunk.gardenSlug === garden.slug));
    assert.equal(queries.filter(sql => /SELECT vector_json FROM semantic_embedding_cache WHERE content_hash/.test(sql)).length, 0,
      "An interactive search must not issue a separate embedding lookup for every unembedded source chunk");
    const otherModel = await retrieveGraphRag({ query: "unmatchedquery", gardens: [garden], database,
      indexEmbeddings: false, embeddingProvider: { model: "different-model", embed: async () => [[1, 0]] } });
    assert.equal(otherModel.semanticUsed, false);
  });

  test("uses recorded source authority as a deterministic tie-break boost", async (t) => {
    const { root, garden } = makeRetrievalGarden();
    const database = new Database(":memory:");
    t.after(() => {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const result = await retrieveGraphRag({
      query: "matchedauthorityphrase",
      gardens: [garden],
      database,
      embeddingProvider: null,
      maxChunks: 3,
    });
    const sources = result.chunks.filter((chunk) => chunk.pageRelPath.startsWith("sources/"));
    assert.equal(sources[0]?.pageRelPath, "sources/lecture.md");
    assert.equal(sources[1]?.pageRelPath, "sources/slides.md");
  });

  test("fuses lexical and semantic rankings deterministically", () => {
    const fused = reciprocalRankFusion([
      [{ id: "a" }, { id: "b" }],
      [{ id: "b" }, { id: "c" }],
    ]);
    assert.deepEqual(fused.map(({ item }) => item.id), ["b", "a", "c"]);
  });
});
