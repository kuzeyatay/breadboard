// node --expose-gc qa/memory/bench-garden-sharing.mjs [directory with saved knowledge.ts and note-text-cache.ts]
// Model the separate startup and API copies of the same production modules.
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";

assert(global.gc, "Run with --expose-gc");
const source = resolve(import.meta.dirname, "../../dashboard/src");
const snapshot = process.argv[2] && resolve(process.argv[2]);
const root = fs.mkdtempSync(join(tmpdir(), "breadboard-garden-sharing-"));
const count = 512;
const garden = join(root, "physics", "notes");
const urls = ["startup", "documents"].map(id =>
  pathToFileURL(join(source, "lib", "knowledge.ts")).href + "?" + id);
const collect = async () => {
  await setImmediate();
  global.gc();
  return process.memoryUsage().heapUsed;
};

let db;
try {
  Object.assign(process.env, {
    BREADBOARD_DATA_DIR: root, QUARTZ_CONTENT_PATH: root,
    BREADBOARD_LEARN_SOURCE_ROOT: source, NODE_ENV: "production", NEXT_RUNTIME: "nodejs",
  });
  fs.mkdirSync(garden, { recursive: true });
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(join(garden, i + ".md"), ("# Reading " + i + "\n\n").padEnd(16_384, "Local observation. "));
  }
  await import("../../dashboard/scripts/learn-worker-import-hook.mjs");
  db = (await import("../../dashboard/src/lib/db.ts")).default;
  const copies = urls.map(url => url.replace("knowledge.ts?", "note-text-cache.ts?"));
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const index = urls.indexOf(context.parentURL);
      if (index >= 0 && specifier === "./note-text-cache.ts") return { url: copies[index], shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (snapshot && (urls.includes(url) || copies.includes(url))) {
        return { shortCircuit: true, format: "module-typescript",
          source: fs.readFileSync(join(snapshot, basename(fileURLToPath(url))), "utf8") };
      }
      return next(url, context);
    },
  });
  const [startup, documents] = await Promise.all(urls.map(url => import(url)));
  const [preload, listing] = await Promise.all(copies.map(url => import(url)));
  hooks.deregister();
  assert.notEqual(startup, documents);
  assert.notEqual(preload, listing);
  // Exclude the asynchronous cache-file write. Both production code paths
  // still check the files, and both start with an empty in-memory cache.
  preload.enableNoteTextDiskCache(null);
  listing.enableNoteTextDiskCache(null);
  const initial = await collect();
  const first = await startup.scanClusterKnowledgeCooperatively(root, "physics", { migrateSources: false });
  assert.equal(first.nodes.length, count);
  const warmed = await collect();
  const start = performance.now();
  const second = await documents.scanClusterKnowledgeCooperatively(root, "physics");
  const elapsedMs = performance.now() - start;
  const retained = await collect();
  assert.deepEqual(second, first);
  if (!snapshot) assert.equal(first, second);
  console.log(JSON.stringify({ count, shared: first === second, elapsedMs,
    warmMiB: (warmed - initial) / 2**20, totalMiB: (retained - initial) / 2**20,
    additionalMiB: (retained - warmed) / 2**20 }));
} finally {
  db?.close();
  fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 });
}
