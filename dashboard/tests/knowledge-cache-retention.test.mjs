import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const knowledge = fs.readFileSync(
  new URL("../src/lib/knowledge.ts", import.meta.url),
  "utf8",
);

test("cluster knowledge graphs use a small expiring LRU instead of process-lifetime retention", () => {
  assert.match(knowledge, /CLUSTER_KNOWLEDGE_CACHE_MAX_ENTRIES = 12/);
  assert.match(knowledge, /CLUSTER_KNOWLEDGE_CACHE_TTL_MS = 30 \* 60 \* 1000/);
  assert.match(
    knowledge,
    /while \(clusterKnowledgeCache\.size > CLUSTER_KNOWLEDGE_CACHE_MAX_ENTRIES\)/,
  );
  assert.match(knowledge, /if \(current\) clearTimeout\(current\.timer\);/);
  assert.match(knowledge, /dropClusterKnowledge\(cacheKey\);/);
  assert.match(knowledge, /current\?\.generation === generation/);
  assert.match(knowledge, /timer\.unref\?\.\(\);/);
  assert.doesNotMatch(knowledge, /clusterKnowledgeCache\.size > 128/);
});

test("startup and document bundles reuse one checked graph and one LRU per server", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-shared-graphs-"));
  const env = {
    BREADBOARD_DATA_DIR: root,
    BREADBOARD_LEARN_SOURCE_ROOT: path.resolve(import.meta.dirname, "../src"),
    QUARTZ_CONTENT_PATH: root,
    NODE_ENV: "production",
    NEXT_RUNTIME: "nodejs",
  };
  const prior = { ...process.env };
  Object.assign(process.env, env);
  let db;
  t.after(() => {
    db?.close();
    for (const key of Object.keys(env)) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  });
  await import("../scripts/learn-worker-import-hook.mjs");
  db = (await import("../src/lib/db.ts")).default;
  const raw = await import("../src/lib/note-text-cache.ts");
  const alternate = await import("../src/lib/note-text-cache.ts?documents");
  raw.enableNoteTextDiskCache(null);
  alternate.enableNoteTextDiskCache(null);
  const startup = await import("../src/lib/knowledge.ts?startup");
  const route = await import("../src/lib/knowledge.ts?documents");
  assert.notEqual(startup, route);
  assert.notEqual(raw, alternate);
  const write = (base, slug, body) => {
    const dir = path.join(base, slug);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "note.md");
    fs.writeFileSync(file, body);
    return file;
  };
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const file = write(root, "physics", "Physics");
  const warm = slug => startup.scanClusterKnowledgeCooperatively(root, slug, { migrateSources: false });
  const list = async () => (await route.scanClusterListingCooperatively(root, "physics")).knowledge;
  const graph = await warm("physics");
  assert.equal(await list(), graph);
  const held = alternate.openNoteTexts(path.dirname(file));
  assert.equal(held.read("note.md", "should-never-be-read", fs.statSync(file)), "Physics");
  clock += 15 * 60_000;
  assert.equal(await list(), graph, "a 15-minute break must not cause a reparse");
  const other = path.join(root, "other");
  write(other, "physics", "Another directory");
  assert.equal(route.scanClusterKnowledge(other, "physics").nodes[0].content, "Another directory");
  write(root, "physics", "Physics edited");
  const edited = await list();
  assert.notEqual(edited, graph);
  assert.equal(edited.nodes[0].content, "Physics edited");
  assert.equal(await warm("physics"), edited);
  const registry = path.join(root, "physics", ".breadboard", "concept-registry.json");
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, '{"concepts":[]}');
  const revised = await list();
  assert.notEqual(revised, edited, "a registry-only edit invalidates the parsed graph");
  clock += 30 * 60_000 + 1;
  const reloaded = await warm("physics");
  assert.notEqual(reloaded, revised, "an expired graph is reparsed");
  for (let i = 0; i < 12; i++) {
    write(root, "other-" + i, "Other");
    if (i % 2) await warm("other-" + i);
    else route.scanClusterKnowledge(root, "other-" + i);
  }
  assert.notEqual(await list(), reloaded, "the two bundles share a single 12-Garden limit");
});
