import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cross-garden-"));
process.env.BREADBOARD_DATA_DIR = root;
await import("../scripts/learn-worker-import-hook.mjs");
const { lazyRetrievalGarden } = await import("../src/lib/hermes/garden-reader.ts");
const { retrieveAcrossGardens, graphEvidence, pastQuestionLinks } = await import("../src/lib/hermes/cross-garden-retrieval.ts");
const { createEphemeralRetrievalDatabase, indexedFingerprint, queryTermWeights } = await import("../src/lib/semantic-retrieval.ts");

const content = path.join(root, "content");
function page(garden, name, title, body) {
  const file = path.join(content, garden, "notes", `${name}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\ntitle: "${title}"\nknowledge_type: "user-note"\n---\n# ${title}\n${body}\n`);
}
page("math", "hyperplanes", "Hyperplanes", "A hyperplane is the set of points x with n . x = d for a nonzero normal vector n.");
page("math", "fields", "Definition of a field", "A definition: a field is a set with addition and multiplication.");
page("math", "normals", "Normal vectors", "The normal vector is perpendicular to every direction in the plane.");
page("ml", "perceptron", "Perceptron", "The perceptron decision boundary is a hyperplane w . x + b = 0.");
page("ml", "training", "Training loops", "A definition of an epoch: one pass over the training data.");
// As in real notes, "definition" is common and "hyperplane" rare.
for (const [garden, name] of [["math", "rank"], ["math", "span"], ["ml", "loss"], ["ml", "batch"]]) {
  page(garden, name, `${name} basics`, `The definition of ${name} follows from the definition above.`);
}
const otherGarden = (slug) => ({ slug, name: slug, rootPath: path.join(content, slug), resolve: () => lazyRetrievalGarden(content, { slug, name: slug }) });
const gardens = async () => Promise.all(["math", "ml"].map((slug) => lazyRetrievalGarden(content, { slug, name: slug })));

test("the open Garden is searched in full, another Garden only for passages naming the question", async () => {
  const database = createEphemeralRetrievalDatabase();
  const [math, ml] = await gardens();
  // First turn: ml has never been indexed, so it is refreshed off the turn and absent from it.
  const first = await retrieveAcrossGardens({ query: "What's the definition of a hyperplane", primary: [math], others: [otherGarden("ml")], database });
  assert.equal(first.chunks[0].pageTitle, "Hyperplanes", "the rare word outranks the common one");
  assert.ok(first.chunks.every((chunk) => chunk.gardenSlug === "math"));
  for (let wait = 0; wait < 100 && indexedFingerprint(database, "ml") !== ml.fingerprint; wait += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(indexedFingerprint(database, "ml"), ml.fingerprint, "the background refresh recorded the Garden");

  const second = await retrieveAcrossGardens({ query: "What's the definition of a hyperplane", primary: [math], others: [otherGarden("ml")], database });
  const other = second.chunks.slice(second.primaryCount).map((chunk) => chunk.pageTitle);
  assert.deepEqual(other, ["Perceptron"], "names the hyperplane; the epoch page shares only 'definition'");
  assert.ok(second.focused.some((chunk) => chunk.pageTitle === "Hyperplanes"));
  assert.ok(!second.focused.some((chunk) => chunk.pageTitle === "Definition of a field"));
  assert.deepEqual(second.notRetrieved, []);
  assert.deepEqual(second.weights, queryTermWeights("What's the definition of a hyperplane", ["math", "ml"], database));
  assert.deepEqual(second.activeWeights, queryTermWeights("What's the definition of a hyperplane", ["math"], database));
  assert.match(second.context, /\[Perceptron\]\(\/garden\/ml\?note=notes%2Fperceptron\)/);
  assert.doesNotMatch(second.context, /Training loops|Relationship paths:|Primary concepts:/);

  const absent = await retrieveAcrossGardens({ query: "what is an eigenvalue", primary: [math], others: [otherGarden("ml")], database });
  assert.deepEqual(absent.notInGardens, ["eigenvalue"]);
});

test("a slow background refresh is queued once across repeated chat turns", async t => {
  const database = createEphemeralRetrievalDatabase();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const other = { slug: "slow-index", name: "Slow index", rootPath: content };
  let reads = 0;
  const request = () => retrieveAcrossGardens({ database, query: "term", primary: [], embeddingProvider: null,
    others: [{ ...other, async resolve() { reads++; started.resolve(); await release.promise; return other; } }] });
  t.after(() => { release.resolve(); database.close(); });
  await request();
  await started.promise;
  const later = Date.now() + 120_000;
  t.mock.method(Date, "now", () => later);
  await request();
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
});

test("an unchanged Garden is not re-read; a changed one is", async () => {
  const database = createEphemeralRetrievalDatabase();
  let reads = 0;
  const counted = async () => {
    const garden = await lazyRetrievalGarden(content, { slug: "math", name: "math" });
    return { ...garden, loadNodes: () => { reads += 1; return garden.loadNodes(); } };
  };
  await retrieveAcrossGardens({ query: "hyperplane", primary: [await counted()], others: [], database });
  await retrieveAcrossGardens({ query: "hyperplane", primary: [await counted()], others: [], database });
  assert.equal(reads, 1);
  page("math", "affine", "Affine sets", "An affine set is a translated subspace, like a hyperplane.");
  const changed = await retrieveAcrossGardens({ query: "affine set", primary: [await counted()], others: [], database });
  assert.equal(reads, 2);
  assert.equal(changed.chunks[0].pageTitle, "Affine sets");
});

test("map links add the linked page's passage closest to the question, typed links first", async () => {
  const database = createEphemeralRetrievalDatabase();
  const [math] = await gardens();
  await retrieveAcrossGardens({ query: "hyperplane", primary: [math], others: [], database });
  const linked = graphEvidence({
    query: "definition of a hyperplane",
    database,
    exclude: new Set(["math\0notes/hyperplanes.md"]),
    links: [
      { gardenSlug: "math", relPath: "notes/fields.md", weight: 0.9, reads: "Hyperplanes and Fields are related.", typed: false },
      { gardenSlug: "math", relPath: "notes/normals.md", weight: 0.5, reads: "Hyperplanes depends on Normal vectors.", typed: true },
      { gardenSlug: "math", relPath: "notes/hyperplanes.md", weight: 1, reads: "self", typed: true },
    ],
    limit: 1,
  });
  assert.deepEqual(linked.map((chunk) => [chunk.pageTitle, chunk.relationshipPaths[0]]),
    [["Normal vectors", "Hyperplanes depends on Normal vectors."]]);
  assert.deepEqual(graphEvidence({
    query: "hyperplane", database, exclude: new Set(),
    links: [{ gardenSlug: "math", relPath: "notes/fields.md", weight: 0.9, reads: "related", typed: false }],
  }), [], "a generic similarity alone does not justify injecting a whole unrelated passage");
});

test("an earlier question like this one brings the page its answer cited", async () => {
  const database = createEphemeralRetrievalDatabase();
  const [math] = await gardens();
  await retrieveAcrossGardens({ query: "hyperplane", primary: [math], others: [], database });
  const edge = (chat, target, text) => ({ source: `chat:${chat}`, target, explanation: { state: "ready", text } });
  const topology = {
    nodes: [{ id: "n1", kind: "page", relPath: "notes/normals.md" }, { id: "n2", kind: "page", relPath: "notes/fields.md" }],
    edges: [
      edge(1, "n1", 'You asked "how do I find the hyperplane through three points" and the answer cited Normal vectors.'),
      edge(2, "n2", 'You asked "give me the definition of a field" and the answer cited Definition of a field.'),
      { source: "n1", target: "n2", explanation: { state: "ready", text: "a hyperplane map edge, not a chat" } },
    ],
  };
  const links = pastQuestionLinks({ query: "What's the definition of a hyperplane", gardenSlug: "math", topology, database });
  assert.deepEqual(links.map((link) => [link.relPath, link.typed]), [["notes/normals.md", true]]);
  assert.doesNotMatch(links[0].reads, /through three points/, "the question was used for ranking only");
});

test("another Garden's passage also earns a place by meaning, and only by a close one", async () => {
  const { fillMissingEmbeddings, indexRetrievalGarden, storedVector } = await import("../src/lib/semantic-retrieval.ts");
  page("signals", "fourier", "Fourier series", "A periodic signal is a sum of sinusoids.");
  page("circuits", "rolloff", "Single-pole roll-off", "Above the pole the response decreases twenty decibels per decade.");
  page("circuits", "mirror", "Current mirrors", "Matched transistors copy a reference current.");
  const database = createEphemeralRetrievalDatabase();
  const [signals, circuits] = await Promise.all(["signals", "circuits"].map((slug) => lazyRetrievalGarden(content, { slug, name: slug })));
  await indexRetrievalGarden({ garden: circuits, database, embeddingProvider: null });
  // A stand-in model: the roll-off passage and the question share a direction.
  const provider = {
    model: "fake-local",
    embed: async (texts) => texts.map((text) => (/decibels|weaken/u.test(text) ? [1, 0.1] : [0.1, 1])),
  };
  const filled = await fillMissingEmbeddings({ provider, budgetMs: 5_000, database });
  assert.ok(filled.embedded >= 2);
  assert.equal(filled.remaining, 0);
  const question = "why does the output weaken past the corner";
  const others = [otherGarden("circuits")];

  const keywordOnly = await retrieveAcrossGardens({ query: question, primary: [signals], others, database, embeddingProvider: null });
  assert.deepEqual(keywordOnly.chunks.slice(keywordOnly.primaryCount), [], "no shared word, so keyword search adds nothing");

  let calls = 0;
  const byMeaning = await retrieveAcrossGardens({ query: question, primary: [signals], others, database,
    embeddingProvider: { model: provider.model, embed(texts) { calls++; return provider.embed(texts); } } });
  assert.deepEqual(byMeaning.chunks.slice(byMeaning.primaryCount).map((chunk) => chunk.pageTitle), ["Single-pole roll-off"],
    "the close passage is added; the unrelated one (cosine 0.2) is not");
  const added = byMeaning.chunks[byMeaning.primaryCount];
  assert.equal(calls, 1, "both scopes share one query embedding");
  assert.equal(byMeaning.semanticUsed, true);
  assert.ok(byMeaning.focused.includes(added), "a clear semantic match also opens its topology");
  assert.ok(storedVector(added.contentHash, "fake-local", database) instanceof Float32Array, "vectors are stored as raw float32");
});

test("old JSON vectors stay readable and are rewritten as float32 in the background", async () => {
  const { decodeVector, ensureSemanticRetrievalSchema, fillMissingEmbeddings, storedVector } = await import("../src/lib/semantic-retrieval.ts");
  const database = createEphemeralRetrievalDatabase();
  // The table as written before vectors had a float32 column.
  database.exec("CREATE TABLE semantic_embedding_cache (content_hash TEXT NOT NULL, model TEXT NOT NULL, vector_json TEXT NOT NULL, dimensions INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(content_hash, model))");
  database.prepare("INSERT INTO semantic_embedding_cache (content_hash, model, vector_json, dimensions, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("legacy", "fake-local", JSON.stringify([0.25, -0.5, 1]), 3, new Date().toISOString());
  ensureSemanticRetrievalSchema(database);
  assert.deepEqual([...storedVector("legacy", "fake-local", database)], [0.25, -0.5, 1]);
  database.prepare("INSERT INTO semantic_embedding_cache(content_hash,model,vector_json,dimensions,created_at) VALUES('corrupt','fake-local','{',3,'')").run();
  assert.equal(storedVector("corrupt", "fake-local", database), null);
  const result = await fillMissingEmbeddings({ provider: { model: "fake-local", embed: async () => [] }, budgetMs: 1_000, database });
  assert.equal(result.converted, 1);
  assert.equal(database.prepare("SELECT 1 FROM semantic_embedding_cache WHERE content_hash='corrupt'").get(), undefined);
  const row = database.prepare("SELECT vector_json, vector_blob FROM semantic_embedding_cache WHERE content_hash = 'legacy'").get();
  assert.equal(row.vector_json, "");
  assert.equal(row.vector_blob.byteLength, 12, "three float32 values");
  assert.deepEqual([...decodeVector(row)], [0.25, -0.5, 1]);
});
