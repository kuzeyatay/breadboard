// Run from the checkout with Node 24. Only a disposable local index is used.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Session } from "node:inspector/promises";
import { readVectorCandidates, vectorScorer } from "../../dashboard/src/lib/semantic-vectors.ts";

const Database = createRequire(new URL("../../dashboard/package.json", import.meta.url))("better-sqlite3");
const root = mkdtempSync(join(tmpdir(), "breadboard-ranking-"));
const path = join(root, "fixture.db");
// --wide exercises the covering indexes used for large passages. The
// smaller original fixture remains available for databases without them.
const args = process.argv.slice(2);
const wide = args[0] === "--wide";
if (wide) args.shift();
const hashText = text => createHash("sha256").update(text).digest("hex");
const dimensions = 384;
const count = 10_000;
let state = 0x7f303;
function random() {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state / 2147483648 - 1;
}
const query = { gardens: ["alpha", "beta"], model: "fixture",
  queryVector: Array.from({ length: dimensions }, random) };
const candidates = [{ name: "current", read: readVectorCandidates }];
if (args[0]) {
  const reference = await import(pathToFileURL(resolve(args[0])).href);
  candidates.unshift({ name: "control", read: reference.readVectorCandidates });
}
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const session = new Session();
session.connect();
let db;
try {
  db = new Database(path);
  db.exec(`
    CREATE TABLE semantic_chunks (id TEXT PRIMARY KEY, garden_slug TEXT, content_hash TEXT, content TEXT);
    CREATE INDEX ${wide ? "idx_semantic_chunks_garden_id" : "by_garden"} ON semantic_chunks(garden_slug,id);
    ${wide ? "CREATE INDEX idx_semantic_chunks_content_hash ON semantic_chunks(content_hash);" : ""}
    CREATE TABLE semantic_embedding_cache (content_hash TEXT, model TEXT, vector_json TEXT, vector_blob BLOB,
      PRIMARY KEY(content_hash,model));
  `);
  const chunk = db.prepare("INSERT INTO semantic_chunks VALUES(?,?,?,?)");
  const vector = db.prepare("INSERT INTO semantic_embedding_cache VALUES(?,?,?,?)");
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const row = Float32Array.from({ length: dimensions }, random);
      const id = "chunk-" + i;
      const hash = "hash-" + i;
      chunk.run(wide ? hashText(id) : id, i % 2 ? "alpha" : "beta",
        wide ? hashText(hash) : hash, "passage ".repeat(wide ? 350 : 120));
      vector.run(wide ? hashText("hash-" + ((i * 3127) % count)) : hash, query.model, "", Buffer.from(row.buffer));
    }
  })();
  db.close();
  db = new Database(path, { readonly: true, fileMustExist: true });
  const rows = [];
  let digest;
  for (let round = -2; round < 11; round++) {
    for (const { name, read } of round % 2 ? candidates.toReversed() : candidates) {
      const cpu = process.cpuUsage(), start = performance.now();
      const result = await read(db, query, true);
      const ms = performance.now() - start, { user, system } = process.cpuUsage(cpu);
      assert.equal(result.length, 60);
      const hash = createHash("sha256").update(JSON.stringify(result)).digest("hex");
      digest ??= hash;
      assert.equal(hash, digest, "ranking changed");
      if (round >= 0) rows.push({ name, ms, cpuMs: (user + system) / 1000 });
    }
  }
  const cases = [];
  for (const { name, read } of candidates) {
    // Collect attribution separately so the timed iterations have no inspector.
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 250 });
    await session.post("Profiler.start");
    for (let i = 0; i < 10; i++) await read(db, query, true);
    const { profile } = await session.post("Profiler.stop");
    await session.post("Profiler.disable");
    const hits = {};
    for (const { callFrame, hitCount } of profile.nodes) {
      if (!hitCount) continue;
      const key = callFrame.functionName || "other";
      hits[key] = (hits[key] ?? 0) + hitCount;
    }
    const group = rows.filter(row => row.name === name);
    cases.push({ name, ms: median(group.map(row => row.ms)), cpuMs: median(group.map(row => row.cpuMs)),
      samples: profile.samples.length, hits, runs: group });
  }
  // Optional local Rust replay. A direct, preloaded comparison is deliberately
  // optimistic for a port. It excludes any JS/native transfer and loading cost.
  let scoring;
  if (args[1]) {
    const raw = db.prepare("SELECT vector_blob FROM semantic_embedding_cache ORDER BY rowid").pluck().all();
    const vectors = raw.map(blob => new Float32Array(Uint8Array.from(blob).buffer));
    const width = Buffer.alloc(4);
    width.writeUInt32LE(dimensions);
    const input = Buffer.concat([width, Buffer.from(Float64Array.from(query.queryVector).buffer), ...raw]);
    const replay = execFileSync(resolve(args[1]), [], { input, windowsHide: true, timeout: 30_000 });
    assert.equal(replay.length, (count + 1) * 8);
    const scores = new Float64Array(count);
    const times = [];
    for (let i = 0; i < 15; i++) {
      const start = performance.now();
      const score = vectorScorer(query.queryVector);
      for (let j = 0; j < vectors.length; j++) scores[j] = score(vectors[j]);
      if (i >= 4) times.push(performance.now() - start);
    }
    assert(Buffer.from(scores.buffer).equals(replay.subarray(8)), "Rust and TypeScript scores differ");
    scoring = { exactScores: count, tsMs: median(times), rustMs: replay.readDoubleLE(0) };
  }
  console.log(JSON.stringify({ node: process.version, wide, count, dimensions, digest, cases, scoring }, null, 2));
} finally {
  session.disconnect();
  if (db?.open) db.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
