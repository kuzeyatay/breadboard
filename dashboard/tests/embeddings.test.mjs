import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const embeddings = await import("../src/lib/embeddings.ts");
const semantic = await import("../src/lib/semantic-retrieval.ts");

const dashboardRoot = path.resolve(import.meta.dirname, "..");
const repositoryRoot = path.resolve(dashboardRoot, "..");
const source = (relative) => fs.readFileSync(path.join(dashboardRoot, relative), "utf8");
const repoSource = (relative) => fs.readFileSync(path.join(repositoryRoot, relative), "utf8");

test("embedding defaults need no key, and say which vector space they are", () => {
  const settings = embeddings.embeddingSettings({});
  assert.equal(settings.model, embeddings.EMBEDDING_MODEL);
  assert.equal(settings.dimension, embeddings.EMBEDDING_DIMENSION);
  assert.equal(settings.configured, false);
  // A local model served by ChatMock is the whole point: retrieval must work on
  // a machine with no provider key at all.
  assert.match(settings.model, /^local\//);
  assert.ok(settings.baseUrl.startsWith("http"));
  assert.ok(settings.apiKey, "an OpenAI-shaped client refuses to send no key");
  assert.equal(
    embeddings.embeddingFingerprint(),
    `${embeddings.EMBEDDING_MODEL}@${embeddings.EMBEDDING_DIMENSION}`,
  );
});

test("a configured provider overrides the default", () => {
  const settings = embeddings.embeddingSettings({
    BREADBOARD_EMBEDDING_MODEL: "text-embedding-3-small",
    BREADBOARD_EMBEDDING_BASE_URL: "https://api.openai.com/v1/",
    BREADBOARD_EMBEDDING_API_KEY: "sk-real",
    BREADBOARD_EMBEDDING_DIMENSIONS: "1536",
  });
  assert.equal(settings.model, "text-embedding-3-small");
  // The trailing slash is trimmed because callers append `/embeddings`.
  assert.equal(settings.baseUrl, "https://api.openai.com/v1");
  assert.equal(settings.apiKey, "sk-real");
  assert.equal(settings.dimension, 1536);
  assert.equal(settings.configured, true);
});

test("embeddings can be switched off deliberately", (t) => {
  for (const value of ["off", "0", "false", "OFF"]) {
    const settings = embeddings.embeddingSettings({ BREADBOARD_EMBEDDINGS: value });
    assert.equal(settings.model, "", value);
    assert.equal(settings.dimension, 0, value);
  }

  // The retriever must agree: off means no provider, which is what puts it back
  // on the lexical-only path it used to be stuck on by default.
  const previous = process.env.BREADBOARD_EMBEDDINGS;
  process.env.BREADBOARD_EMBEDDINGS = "off";
  t.after(() => {
    if (previous === undefined) delete process.env.BREADBOARD_EMBEDDINGS;
    else process.env.BREADBOARD_EMBEDDINGS = previous;
  });
  assert.equal(semantic.embeddingProviderFromEnv(), null);
});

test("the Garden retriever embeds by default instead of degrading to lexical", () => {
  const provider = semantic.embeddingProviderFromEnv();
  assert.ok(provider, "a default install must have an embedder");
  assert.equal(provider.model, embeddings.EMBEDDING_MODEL);
});

test("indexing inside a chat request is bounded", () => {
  const retriever = source("src/lib/semantic-retrieval.ts");
  // Indexing runs inside retrieveGraphRag, which runs inside a chat request, so
  // a cold garden must not be able to stall a reply for minutes.
  assert.match(retriever, /EMBED_CHUNKS_PER_PASS/);
  assert.match(retriever, /EMBED_BUDGET_MS/);
  assert.match(retriever, /Date\.now\(\) > deadline/);
  // The OpenAI SDK is gone: its own retry schedule would outlive that budget.
  assert.ok(!/from 'openai'/.test(retriever));
});

test("stored vectors are keyed by the model that produced them", () => {
  const retriever = source("src/lib/semantic-retrieval.ts");
  // Vectors from two models are not comparable, so the cache key and every
  // lookup carry the model. Without this a model change silently mixes spaces.
  assert.match(retriever, /PRIMARY KEY\(content_hash, model\)/);
  assert.match(retriever, /WHERE content_hash = \? AND model = \?/);
});

test("the knowledge graph embeds through the same gateway as Garden search", () => {
  const builder = source("src/lib/thought-topology/builder.ts");
  assert.match(builder, /embedTexts\(texts, embeddingSettings\(\)/);
  assert.doesNotMatch(builder, /GBrain/);
});

test("embedding deadlines still apply when the caller can cancel", async t => {
  const caller = new AbortController();
  const fallback = setTimeout(() => caller.abort(new Error("request exceeded its deadline")), 1000);
  t.after(() => clearTimeout(fallback));
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    signal.throwIfAborted();
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const settings = embeddings.embeddingSettings({});
  await assert.rejects(embeddings.embedTexts(["text"], settings, { signal: caller.signal, timeoutMs: 20 }), { name: "TimeoutError" });
  const pending = embeddings.embedTexts(["text"], settings, { signal: caller.signal, timeoutMs: 2000 });
  caller.abort(new Error("caller stopped indexing"));
  await assert.rejects(pending, error => error === caller.signal.reason);
});

test("embedding errors read just an excerpt and cancel the remaining stream", async t => {
  let pulls = 0;
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(controller) {
      if (++pulls > 6) return controller.close();
      controller.enqueue(new TextEncoder().encode("é".repeat(150)));
    },
    cancel() { cancelled = true; },
  }), { status: 503 }));
  await assert.rejects(embeddings.embedTexts(["text"], embeddings.embeddingSettings({})), error =>
    error.message === "The embedding endpoint answered 503. " + "é".repeat(300));
  assert.ok(cancelled);
  assert.ok(pulls <= 3);
});

test("embedding batches preserve input order and reject unusable vectors before indexing", async t => {
  let data;
  t.mock.method(globalThis, "fetch", async () => Response.json({ data, model: "test-model" }));
  const embed = () => embeddings.embedTexts(["first", "second"], embeddings.embeddingSettings({}));
  const expected = { vectors: [[1, 0], [0, 1]], model: "test-model" };
  data = [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }];
  assert.deepEqual(await embed(), expected);
  data = [{ embedding: [1, 0] }, { embedding: [0, 1] }];
  assert.deepEqual(await embed(), expected);
  for (const invalid of [
    [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }],
    [{ index: 0, embedding: [1] }, { index: 2, embedding: [2] }],
    [{ index: 1, embedding: [1] }, { embedding: [2] }],
    [{ embedding: [] }, { embedding: [] }],
    [{ embedding: [1] }, { embedding: [2, 3] }],
    [{ embedding: [1] }, { embedding: ["2"] }],
  ]) {
    data = invalid;
    await assert.rejects(embed(), /embedding endpoint/);
  }
});
