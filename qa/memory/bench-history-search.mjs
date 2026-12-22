// node --expose-gc qa/memory/bench-history-search.mjs [saved/history-vectors.ts]
// Exercise the real history reader against the same injected model and SQLite
// store. No default database or network model can be reached from this fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const current = resolve(import.meta.dirname, "../../dashboard/src/lib/conversations/history-vectors.ts");
const Database = createRequire(new URL("../../dashboard/package.json", import.meta.url))("better-sqlite3");
const count = 10_000;
const width = 384;
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

async function reader(candidate) {
  const parent = pathToFileURL(candidate).href;
  const stub = "data:text/javascript,export default null;export const embedTexts=null,embeddingSettings=null;";
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === parent && ["../db.ts", "../embeddings.ts"].includes(specifier)) {
        return { url: stub, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  return import(parent).finally(() => hook.deregister());
}

async function measure(candidate, paired) {
  const vectors = await reader(candidate);
  const root = mkdtempSync(join(tmpdir(), "breadboard-history-"));
  const file = join(root, "fixture.db");
  const database = new Database(file), writer = new Database(file);
  try {
    vectors.clearHistoryVectors(1, database);
    database.exec("CREATE TABLE unrelated(n INTEGER)");
    const add = database.prepare("INSERT INTO conversation_history_vectors VALUES ('note', ?, 1, 'fixture', 'now', ?)");
    const values = Float32Array.from({ length: width }, (_, i) => (i % 7 - 3) / 40);
    const bytes = Buffer.from(values.buffer);
    database.transaction(() => {
      for (let i = 1; i <= count; i++) {
        values[0] = i / count;
        add.run(i, bytes);
      }
    })();
    const embed = async () => [Array.from({ length: width }, (_, i) => i ? 0 : 1)];
    const search = async () => (await vectors.vectorHistorySearch(1, "question", { database, embed, model: "fixture" })).note;
    global.gc();
    const before = process.memoryUsage();
    const start = performance.now();
    const ids = await search();
    const coldMs = performance.now() - start;
    const after = process.memoryUsage();
    assert.equal(ids.length, 80);
    const warm = [], unrelated = [];
    for (let i = 0; i < 7; i++) {
      for (const otherWrite of [false, true]) {
        if (otherWrite) writer.prepare("INSERT INTO unrelated VALUES (?)").run(i);
        const t = performance.now();
        const results = await search();
        (otherWrite ? unrelated : warm).push(performance.now() - t);
        assert.deepEqual(results, ids);
      }
    }
    // Alternate in one process as well. Unlike the independent cold-load
    // memory trials, both matrices are already resident during these reads.
    const warmPairs = [];
    if (paired) {
      const { vectorHistorySearch } = await reader(paired);
      const control = async () => (await vectorHistorySearch(1, "question", { database, embed, model: "fixture" })).note;
      const insert = writer.prepare("INSERT INTO unrelated VALUES (?)");
      // Match the cold query and fourteen warm-ups above before timing.
      for (let i = 0; i < 15; i++) assert.deepEqual(await control(), ids);
      for (let i = 0; i < 24; i++) {
        const row = {};
        for (const fn of i % 2 ? [control, search] : [search, control]) {
          insert.run(i);
          const begin = performance.now();
          const matches = await fn();
          row[fn === control ? "control" : "current"] = performance.now() - begin;
          assert.deepEqual(matches, ids);
        }
        if (i >= 4) warmPairs.push(row);
      }
    }
    // Measure the first query after a small background fill, including
    // ranking. Keep all seven additions inside the tied top 80.
    const append = writer.prepare("INSERT INTO conversation_history_vectors VALUES ('note', ?, 1, 'fixture', 'now', ?)");
    const appendMs = [], growth = [];
    let sawAppend = true;
    for (let i = 1; i <= 7; i++) {
      append.run(count + i, bytes);
      const base = process.memoryUsage().arrayBuffers;
      const start = performance.now();
      const result = await search();
      appendMs.push(performance.now() - start);
      growth.push(process.memoryUsage().arrayBuffers - base);
      sawAppend &&= result.includes(count + i);
    }
    writer.prepare("DELETE FROM conversation_history_vectors WHERE item_id=?").run(ids[0]);
    const sawDelete = !(await search()).includes(ids[0]);
    return { ids, coldMs, warmMs: median(warm), unrelatedMs: median(unrelated),
      appendMs: median(appendMs), appendBytes: median(growth), sawAppend, sawDelete, warmPairs,
      arrayBufferMiB: (after.arrayBuffers - before.arrayBuffers) / 2**20, rssDeltaMiB: (after.rss - before.rss) / 2**20 };
  } finally {
    writer.close();
    database.close();
    rmSync(root, { force: true, recursive: true });
  }
}

if (process.argv[2] === "--child") {
  console.log(JSON.stringify(await measure(resolve(process.argv[3]), process.argv[4])));
} else {
  const candidates = { current };
  if (process.argv[2]) candidates.control = resolve(process.argv[2]);
  const cases = {};
  const warmPairs = [];
  let reference;
  for (let i = 0; i < 5; i++) {
    const order = Object.entries(candidates);
    for (const [name, file] of i % 2 ? order : order.reverse()) {
      const args = ["--expose-gc", "--no-warnings", import.meta.filename, "--child", file];
      if (name === "current" && candidates.control) args.push(candidates.control);
      const row = JSON.parse(execFileSync(process.execPath, args, { windowsHide: true, encoding: "utf8" }));
      warmPairs.push(...row.warmPairs);
      delete row.warmPairs;
      reference ??= row.ids;
      assert.deepEqual(row.ids, reference, "history ranking changed");
      if (name === "current") assert(row.sawAppend && row.sawDelete);
      delete row.ids;
      (cases[name] ??= []).push(row);
    }
  }
  const medians = Object.fromEntries(Object.entries(cases).map(([name, runs]) => [name,
    Object.fromEntries(Object.keys(runs[0]).map(key => [key, median(runs.map(run => run[key]))]))]));
  if (warmPairs.length) medians.pairedWarm = {
    count: warmPairs.length,
    controlMs: median(warmPairs.map(p => p.control)),
    currentMs: median(warmPairs.map(p => p.current)),
    ratio: median(warmPairs.map(p => p.current / p.control)),
  };
  console.log(JSON.stringify({ node: process.version, count, width, medians, cases, warmPairs }, null, 2));
}
