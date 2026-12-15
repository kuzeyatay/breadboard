// Synthetic service boundary only. No user database, recorder process, device or network access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { RecallClient } from "../src/lib/recall/client.ts";
import { searchStoredScreenHistory } from "../src/lib/recall/stored-screen-history.ts";

const output = process.argv[2];
if (!output || fs.existsSync(output)) throw Error("Provide a new report filename");
if (!global.gc) throw Error("Run with node --expose-gc");
const controlOnly = process.argv.includes("--control-only");
const defaults = process.argv.includes("--defaults");
// A normal five-burst run is often shorter than one Windows CPU clock tick.
const healthBursts = process.argv.includes("--long-health") ? 100 : 5;
if (controlOnly && defaults) throw Error("Choose either --control-only or --defaults");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-recall-test-"));
const file = path.join(root, "db.sqlite");
const start = Date.UTC(2026, 0, 1);
const rows = 4096;
const polls = 26;
const data = { node: process.version, controlOnly, defaults, rows, simultaneousPolls: polls, healthBursts, pairs: [] };
const recorder = { apiKey: "synthetic", baseUrl: "http://recorder.invalid", healthTimeoutMs: 2500 };
const response = JSON.stringify({ status: "healthy", last_frame_timestamp: new Date(start).toISOString(),
  monitors: ["fixture"], diagnostics: "x".repeat(8192) });
let requests = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  assert.equal(url, recorder.baseUrl + "/health");
  assert.equal(init.method, "GET");
  requests++;
  return new Response(response);
};

function generateHistory() {
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE frames(id INTEGER PRIMARY KEY, timestamp TEXT, app_name TEXT, window_name TEXT,
      full_text TEXT, accessibility_text TEXT, text_source TEXT);
      CREATE INDEX idx_frames_timestamp ON frames(timestamp)`);
    const insert = db.prepare("INSERT INTO frames VALUES (?, ?, ?, ?, ?, ?, ?)");
    const payload = "synthetic text ".repeat(512);
    db.transaction(() => {
      for (let i = 1; i <= rows; i++) {
        const when = new Date(start + 1000 * Math.floor(i / 2)).toISOString();
        const text = i + " " + payload;
        insert.run(i, i % 2 ? when : when.replace("Z", "+00:00"), "App" + i % 8, "Window" + i % 30,
          i % 4 ? text : null, i % 4 ? null : text, i % 4 ? "ocr" : "a11y");
      }
    })();
  } finally { db.close(); }
}

function snapshot() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
}

async function measure(operation, count = 5) {
  global.gc();
  const before = snapshot(), peak = { ...before };
  const usage = process.cpuUsage(), start = performance.now();
  const values = [], timings = [];
  for (let i = 0; i < count; i++) {
    const at = performance.now();
    values.push(await operation());
    timings.push(performance.now() - at);
    const current = snapshot();
    for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], current[key]);
  }
  const elapsedMs = performance.now() - start;
  const { user, system } = process.cpuUsage(usage);
  const digest = createHash("sha256").update(JSON.stringify(values)).digest("hex");
  values.length = 0;
  global.gc();
  timings.sort((a, b) => a - b);
  const operationP95Ms = +timings[Math.ceil(0.95 * count) - 1].toFixed(3);
  return { digest, elapsedMs: +elapsedMs.toFixed(2), operationP95Ms, cpuMs: (user + system) / 1000, before, peak, after: snapshot() };
}

async function trial(enabled) {
  for (const key of ["BREADBOARD_RECALL_INDEX_FIRST", "BREADBOARD_RECALL_SHARE_HEALTH"]) {
    if (enabled && defaults) delete process.env[key];
    else process.env[key] = enabled ? "1" : "0";
  }
  const query = { contentType: "ocr", startTime: new Date(start).toISOString(),
    endTime: new Date(start + rows * 1000).toISOString(), limit: 20 };
  const history = await measure(() => {
    const page = searchStoredScreenHistory(root, query, 1201);
    assert.equal(page?.hits.length, 20);
    assert.equal(page.hasMore, true);
    return page;
  });
  requests = 0;
  const health = await measure(async () => {
    const result = await Promise.all(Array.from({ length: polls }, () => new RecallClient(recorder).health(7)));
    assert.ok(result.every(v => v.status === "healthy"));
    return result;
  }, healthBursts);
  return { history, health: { ...health, requests, bytes: requests * Buffer.byteLength(response) } };
}

try {
  generateHistory();
  data.databaseBytes = fs.statSync(file).size;
  await trial(false);
  await trial(!controlOnly);
  for (let i = 0; i < 5; i++) {
    const pair = {};
    for (const mode of i % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
      pair[mode] = await trial(mode === "candidate" && !controlOnly);
    }
    for (const name of ["history", "health"]) assert.equal(pair.baseline[name].digest, pair.candidate[name].digest);
    assert.equal(pair.baseline.health.requests, healthBursts * polls);
    assert.equal(pair.candidate.health.requests, controlOnly ? healthBursts * polls : healthBursts);
    data.pairs.push(pair);
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(data), { flag: "wx" });
  for (const name of ["history", "health"]) {
    for (const mode of ["baseline", "candidate"]) {
      const trials = data.pairs.map(pair => pair[mode][name]);
      console.log(name, mode, "wall ms", trials.map(t => t.elapsedMs), "CPU ms", trials.map(t => t.cpuMs));
    }
  }
} finally {
  globalThis.fetch = originalFetch;
  if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith("breadboard-recall-test-")) {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
