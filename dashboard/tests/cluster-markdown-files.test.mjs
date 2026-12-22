import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { walkClusterMarkdown } from "../src/lib/cluster-markdown-files.ts";

test("the listing and graph share a single walk, including fresh empty folders on graph hits", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-garden-walk-"));
  const garden = path.join(root, "physics");
  const count = process.env.BREADBOARD_TEST_LARGE_GARDEN === "1" ? 5_000 : 25;
  process.env.BREADBOARD_DATA_DIR = root;
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
  process.env.QUARTZ_CONTENT_PATH = root;
  let db;
  t.after(() => {
    db?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await import("../scripts/learn-worker-import-hook.mjs");
  db = (await import("../src/lib/db.ts")).default;
  const { scanClusterListingCooperatively: list, scanClusterKnowledgeCooperatively: graph } =
    await import("../src/lib/knowledge.ts");
  for (const dir of ["nested/notes", "empty", "assets", ".ignored", "sources"]) {
    fs.mkdirSync(path.join(garden, dir), { recursive: true });
  }
  const write = (file, content = "Test note") => fs.writeFileSync(path.join(garden, file), content);
  for (const rel of ["assets/a.md", ".ignored/b.md", "nested/index.md", "_index.md"]) write(rel);
  for (let i = 0; i < count; i++) write(`nested/notes/p${i}.md`, `# Page ${i}\n\nSee [[p0]]`);
  assert.equal(walkClusterMarkdown(garden, { rootOnly: true }).length, 0);
  assert.deepEqual(walkClusterMarkdown(path.join(root, "missing")), []);
  const lstat = fs.lstatSync;
  const prefix = path.join(garden, "nested", "notes") + path.sep;
  let checks = 0;
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (typeof file === "string" && file.startsWith(prefix) && file.endsWith(".md")) checks++;
    return lstat(file, ...args);
  });
  const start = performance.now();
  const [knowledge, first] = await Promise.all([graph(root, "physics"), list(root, "physics")]);
  assert.equal(knowledge.nodes.length, count);
  assert.equal(first.knowledge, knowledge);
  assert.equal(checks, count);
  t.diagnostic(`${count} nested notes, ${checks} file checks, ${Math.round(performance.now()-start)} ms cold`);
  assert.deepEqual(first.folders, ["empty", "nested", "nested/notes", "sources"]);
  fs.mkdirSync(path.join(garden, "empty", "new"));
  const warm = await list(root, "physics");
  assert.equal(checks, count * 2);
  assert.equal(warm.knowledge, knowledge);
  assert.deepEqual(warm.folders, ["empty", "empty/new", "nested", "nested/notes", "sources"]);
  write("nested/notes/p0.md", "# External edit, longer than before");
  fs.unlinkSync(path.join(garden, "nested/notes/p1.md"));
  const source = "---\nknowledge_type: source-document\n---\n";
  write("move.md", source + "new");
  write("conflict.md", source + "another");
  write("sources/conflict.md", source + "original");
  const changed = await list(root, "physics");
  assert.notEqual(changed.knowledge, knowledge);
  assert.equal(changed.knowledge.nodes.find(n => n.slug === "p0").content, "# External edit, longer than before");
  assert.ok(!changed.knowledge.nodes.some(n => n.slug === "p1"));
  for (const [file, text] of [
    ["sources/move.md", "new"], ["sources/conflict.md", "original"],
    [".breadboard/migrated-root-sources/conflict.md", "another"],
  ]) assert.equal(fs.readFileSync(path.join(garden, file), "utf8"), source + text);
  assert.deepEqual(changed.folders, warm.folders);
  const unicode = "é".repeat(219) + "📖";
  write("prefix.md", "# " + unicode + " more".repeat(1_000) + "\n\n" + "end ".repeat(1_000));
  write("single.md", "# [[topic|Title]]  " + "读\t".repeat(5_000));
  const { knowledge: previews } = await list(root, "physics");
  assert.equal(previews.nodes.find(n => n.slug === "prefix").excerpt, unicode.slice(0, 220));
  assert.equal(previews.nodes.find(n => n.slug === "single").excerpt, ("Title " + "读 ".repeat(120)).slice(0, 220));
});
