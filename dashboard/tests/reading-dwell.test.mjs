import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import ts from "typescript";
import * as rules from "../src/lib/reading-dwell.ts";
import * as storage from "../src/lib/reading-dwell-store.ts";
import * as concurrency from "../src/lib/sqlite-concurrency.ts";

const {
  MAX_READING_SECTIONS, MAX_SECTION_MS_PER_REPORT, READING_SESSION_GAP_MS,
  gardenReadingSource, normalizeWebReadingUrl, parseReadingReport, readingCoverage, readingDepth, shareVisibleTime,
} = rules;
const { ensureReadingDwellSchema, forgetReading, listReading, recordReading } = storage;

test("reading time is compared with reading speed, and short or unknown sections lean towards 'not read'", () => {
  assert.equal(readingCoverage(60_000, 200), 1, "200 words take a minute at 200 words a minute");
  assert.equal(readingCoverage(30_000, 200), 0.5);
  assert.equal(readingCoverage(5_000, 0), null);
  assert.equal(readingDepth(60_000, 200), "read");
  assert.equal(readingDepth(15_000, 200), "skimmed");
  assert.equal(readingDepth(5_000, 200), "glanced");
  assert.equal(readingDepth(90_000, 0), "read");
  assert.equal(readingDepth(20_000, 0), "skimmed");
  assert.equal(readingDepth(3_000, 0), "glanced");
});

test("website keys drop fragments, credentials and tracking, and refuse other schemes", () => {
  assert.equal(normalizeWebReadingUrl("https://user:pass@example.com/a?utm_source=x&b=2&a=1&fbclid=z#part"), "https://example.com/a?a=1&b=2");
  assert.equal(normalizeWebReadingUrl("http://example.com"), "http://example.com/");
  for (const input of ["javascript:alert(1)", "file:///C:/secret.txt", "not a url", 7, null, `https://example.com/${"x".repeat(5000)}`]) {
    assert.equal(normalizeWebReadingUrl(input), null, String(input).slice(0, 40));
  }
  assert.deepEqual(gardenReadingSource("physics/Concepts/forces"), { gardenSlug: "physics", source: "physics/Concepts/forces" });
  for (const input of ["physics", "physics/../secret", "physics//page", "physics/c:page", "/physics/page", "physics/.hidden"]) {
    assert.equal(gardenReadingSource(input), null, input);
  }
});

test("a chat answer is one row, keyed by its saved message id", () => {
  assert.equal(rules.chatReadingSource("msg_12"), "msg_12");
  for (const bad of ["msg_0", "msg_012", "msg_x", "12", "msg_99999999999999999", "", null]) assert.equal(rules.chatReadingSource(bad), null, String(bad));
  const report = parseReadingReport({ kind: "chat", source: "msg_12", sections: [{ key: "a", ms: 1_000 }, { key: "b", ms: 2_000 }] });
  assert.deepEqual(report.sections, [{ key: "", heading: "", words: 0, ms: 3_000, excerpt: "" }]);
});

test("reports are validated, cleaned and merged per section", () => {
  const report = parseReadingReport({
    kind: "garden", source: "physics/one/lesson", title: "  Forces\n and   fields ",
    sections: [
      { key: "intro", heading: "Intro", words: 120, ms: 4_000, excerpt: "never kept for Garden pages" },
      { key: "intro", heading: "", words: 0, ms: 6_000 },
      { key: "", heading: "", words: 30, ms: 1 },
    ],
  });
  assert.deepEqual(report, {
    kind: "garden", source: "physics/one/lesson", title: "Forces and fields",
    sections: [
      { key: "intro", heading: "Intro", words: 120, ms: 10_000, excerpt: "" },
      { key: "", heading: "", words: 30, ms: 1, excerpt: "" },
    ],
  });
  const web = parseReadingReport({ kind: "web", source: "https://example.com/a#b", sections: [{ key: "x", heading: "X", words: 5, ms: 10, excerpt: "line\u0000one\n two" }] });
  assert.equal(web.source, "https://example.com/a");
  assert.equal(web.sections[0].excerpt, "line one two");
  assert.equal(parseReadingReport({ kind: "pdf", source: "/api/documents/book/source-pdf?clusterSlug=c&b=1", sections: [{ key: "p3", ms: 5 }] }).source,
    "/api/documents/book/source-pdf?b=1&clusterSlug=c");
  const bad = [
    null, [], {}, { kind: "notes", source: "a/b", sections: [{ key: "", ms: 1 }] },
    { kind: "pdf", source: "https://example.com/a.pdf", sections: [{ key: "p1", ms: 1 }] },
    { kind: "web", source: "https://example.com", sections: [] },
    { kind: "web", source: "https://example.com", sections: [{ key: "", ms: 0 }] },
    { kind: "web", source: "https://example.com", sections: [{ key: "", ms: 1.5 }] },
    { kind: "web", source: "https://example.com", sections: [{ key: "", ms: MAX_SECTION_MS_PER_REPORT + 1 }] },
    { kind: "web", source: "https://example.com", sections: [{ key: "", ms: 1, words: -1 }] },
    { kind: "web", source: "https://example.com", sections: [{ key: 4, ms: 1 }] },
    { kind: "web", source: "https://example.com", sections: Array.from({ length: MAX_READING_SECTIONS + 1 }, (_, i) => ({ key: `s${i}`, ms: 1 })) },
  ];
  for (const body of bad) assert.equal(parseReadingReport(body), null, JSON.stringify(body)?.slice(0, 80));
});

test("time on screen is shared by visible words, and by visible area when there are none", () => {
  const shares = shareVisibleTime([
    { key: "a", words: 100, visibleFraction: 1 },
    { key: "b", words: 300, visibleFraction: 1 / 3 },
    { key: "c", words: 500, visibleFraction: 0 },
  ], 1_000);
  assert.deepEqual(shares.map(share => [share.section.key, Math.round(share.ms)]), [["a", 500], ["b", 500]]);
  const figures = shareVisibleTime([{ key: "x", words: 0, visibleFraction: 0.5 }, { key: "y", words: 0, visibleFraction: 1.5 }], 1_000);
  assert.deepEqual(figures.map(share => Math.round(share.ms)), [250, 750]);
  assert.deepEqual(shareVisibleTime([], 1_000), []);
});

function freshDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "breadboard-reading-dwell-"));
  const db = new Database(path.join(directory, "reading.db"));
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1), (2)");
  ensureReadingDwellSchema(db);
  ensureReadingDwellSchema(db);
  return db;
}

test("a table from before chats existed is upgraded with every row kept", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1);
    CREATE TABLE reading_dwell (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('garden', 'pdf', 'web')),
      source TEXT NOT NULL, section TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', heading TEXT NOT NULL DEFAULT '',
      words INTEGER NOT NULL DEFAULT 0, active_ms INTEGER NOT NULL DEFAULT 0, sessions INTEGER NOT NULL DEFAULT 1,
      first_read_at INTEGER NOT NULL, last_read_at INTEGER NOT NULL, excerpt TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (user_id, kind, source, section));
    INSERT INTO reading_dwell (user_id, kind, source, section, words, active_ms, first_read_at, last_read_at) VALUES (1, 'pdf', 'C:/b.pdf', 'p1', 300, 60000, 1, 2);`);
  assert.equal(storage.readingDwellSchemaCurrent(db), false);
  ensureReadingDwellSchema(db);
  assert.equal(storage.readingDwellSchemaCurrent(db), true);
  recordReading(db, 1, { kind: "chat", source: "msg_5", title: "A chat", sections: [{ key: "", heading: "", words: 80, ms: 20_000, excerpt: "" }] }, 10);
  assert.deepEqual(listReading(db, 1).map(row => [row.kind, row.source, row.activeMs]).sort(), [["chat", "msg_5", 20_000], ["pdf", "C:/b.pdf", 60_000]]);
  ensureReadingDwellSchema(db);
  assert.equal(listReading(db, 1).length, 2, "running it again changes nothing");
});

test("re-reading adds to one row per section, counts separate sessions and stays per account", t => {
  const db = freshDatabase(t);
  const report = (ms, extra = {}) => ({ kind: "garden", source: "physics/one/lesson", title: "Lesson",
    sections: [{ key: "forces", heading: "Forces", words: 200, ms, excerpt: "" }], ...extra });
  const start = 1_800_000_000_000;
  recordReading(db, 1, report(30_000), start);
  recordReading(db, 1, report(30_000), start + 30_000);
  recordReading(db, 1, report(12_000, { title: "" }), start + 30_000 + READING_SESSION_GAP_MS + 1);
  recordReading(db, 2, report(1_000), start);
  const [row] = listReading(db, 1);
  assert.equal(row.activeMs, 72_000);
  assert.equal(row.sessions, 2, "coming back after the gap starts a second session");
  assert.equal(row.title, "Lesson", "an empty title keeps the known one");
  assert.equal(row.coverage, 1.2);
  assert.equal(row.depth, "read");
  assert.equal(row.firstReadAt, start);
  assert.equal(row.lastReadAt, start + 30_000 + READING_SESSION_GAP_MS + 1);
  assert.equal(listReading(db, 2)[0].activeMs, 1_000);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reading_dwell").get().n, 2);

  recordReading(db, 1, { kind: "web", source: "https://example.com/bonds", title: "Bonds", sections: [
    { key: "", heading: "", words: 50, ms: 20_000, excerpt: "A bond is a loan." },
  ] }, start + 1);
  recordReading(db, 1, { kind: "web", source: "https://example.com/rates", title: "Rates", sections: [
    { key: "", heading: "", words: 50, ms: 20_000, excerpt: "" },
  ] }, start + 2);
  assert.deepEqual(listReading(db, 1, { kind: "web" }).map(row => row.source), ["https://example.com/rates", "https://example.com/bonds"]);
  assert.equal(listReading(db, 1, { kind: "web", limit: 1 }).length, 1);
  assert.equal(listReading(db, 1, { since: start + 2 }).length, 2);
  assert.equal(forgetReading(db, 1, "web", "https://example.com/bonds"), 1);
  assert.deepEqual(listReading(db, 1, { kind: "web" }).map(row => row.source), ["https://example.com/rates"]);
  assert.equal(forgetReading(db, 1, "web"), 1);
  assert.equal(listReading(db, 1, { kind: "web" }).length, 0);
  assert.equal(listReading(db, 1, { kind: "garden" }).length, 1, "clearing websites leaves Garden reading alone");
});

test("the reading API checks origin, sign-in and Garden access, and scopes everything to the reader", async t => {
  const directory = mkdtempSync(path.join(tmpdir(), "breadboard-reading-route-"));
  const db = new Database(path.join(directory, "reading.db"));
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  db.pragma("busy_timeout = 1000");
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1), (2)");
  let userId = 1;
  class RouteError extends Error { constructor(status, message) { super(message); this.status = status; } }
  const requireUserId = async () => { if (!userId) throw new RouteError(401, "Unauthorized"); return userId; };
  const modules = {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/db": { default: db },
    "@/lib/server-auth": {
      RouteError, requireUserId,
      requireReadableClusterFromSlug: async slug => {
        const id = await requireUserId();
        if (slug !== "physics") throw new RouteError(404, "Garden not found");
        return { userId: id, cluster: { slug } };
      },
      routeErrorResponse: error => Response.json({ error: error.message }, { status: error.status ?? 500 }),
    },
    "@/lib/sqlite-concurrency": concurrency,
    "@/lib/hermes/quartz-support": {
      corsHeaders: origin => ({ "Access-Control-Allow-Origin": origin === "http://garden.test" ? origin : "http://garden.test", Vary: "Origin" }),
    },
    "@/lib/reading-dwell": rules,
    "@/lib/reading-dwell-store": storage,
  };
  const load = file => {
    const exports = {};
    const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    new Function("require", "exports", code)(name => { assert.ok(name in modules, `Unexpected import ${name}`); return modules[name]; }, exports);
    return exports;
  };
  modules["@/lib/request-origin"] = load("../src/lib/request-origin.ts");
  const route = load("../src/app/api/reading-dwell/route.ts");
  const post = (body, origin) => route.POST(new Request("http://localhost/api/reading-dwell", {
    method: "POST", headers: { ...(origin ? { origin } : {}), "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  const garden = { kind: "garden", source: "physics/one/lesson", title: "Lesson", sections: [{ key: "forces", heading: "Forces", words: 200, ms: 30_000 }] };

  let response = await post(garden, "http://garden.test");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "http://garden.test");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await post({ ...garden, source: "secret/one" }, "http://garden.test")).status, 404, "Gardens the reader cannot open are refused");
  assert.equal((await post(garden, "https://evil.test")).status, 403);
  assert.equal((await post({ kind: "web", source: "https://example.com/a", sections: [{ key: "", ms: 20_000, words: 40, excerpt: "Text" }] })).status, 200,
    "the desktop browser reports without an Origin header");
  assert.equal((await post({ kind: "web", source: "file:///C:/a", sections: [{ key: "", ms: 1 }] })).status, 400);
  assert.equal((await post("{not json")).status, 400);
  assert.equal((await post(JSON.stringify({ ...garden, title: "x".repeat(200_000) }))).status, 413);

  const list = async (query = "") => (await route.GET(new Request(`http://localhost/api/reading-dwell${query}`))).json();
  assert.deepEqual((await list()).items.map(item => item.kind).sort(), ["garden", "web"]);
  assert.deepEqual((await list("?kind=web")).items.map(item => item.source), ["https://example.com/a"]);
  assert.equal((await route.GET(new Request("http://localhost/api/reading-dwell?kind=notes"))).status, 400);
  assert.equal((await route.GET(new Request("http://localhost/api/reading-dwell", { headers: { origin: "https://evil.test" } }))).status, 403);

  userId = 2;
  assert.deepEqual((await list()).items, [], "another account sees none of it");
  userId = null;
  assert.equal((await post(garden, "http://garden.test")).status, 401);
  assert.equal((await route.GET(new Request("http://localhost/api/reading-dwell"))).status, 401);

  userId = 1;
  const remove = body => route.DELETE(new Request("http://localhost/api/reading-dwell", { method: "DELETE", body: JSON.stringify(body) }));
  assert.equal((await remove({})).status, 400);
  assert.equal((await remove({ kind: "web", source: "javascript:alert(1)" })).status, 400);
  assert.deepEqual(await (await remove({ kind: "web", source: "https://example.com/a#x" })).json(), { removed: 1 });
  assert.deepEqual((await list()).items.map(item => item.kind), ["garden"]);

  // Bread's answers: only the reader's own saved assistant messages, measured from the stored text.
  db.exec(`
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT);
    CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, role TEXT, content TEXT);
    INSERT INTO conversations VALUES (7, 1, 'Why tides come in'), (8, 2, 'Someone else');
    INSERT INTO conversation_messages VALUES
      (41, 7, 'assistant', '${"word ".repeat(120).trim()}'),
      (42, 7, 'user', 'why do tides come in?'),
      (43, 8, 'assistant', 'Not yours.');
  `);
  const chat = source => ({ kind: "chat", source, title: "page title is ignored", sections: [{ key: "ignored", words: 5, ms: 30_000 }] });
  response = await post(chat("msg_41"));
  assert.equal(response.status, 200, await response.clone().text());
  const [answer] = (await list("?kind=chat")).items;
  assert.equal(answer.source, "msg_41");
  assert.equal(answer.section, "");
  assert.equal(answer.title, "Why tides come in");
  assert.equal(answer.words, 120, "words come from the stored answer, not the page");
  assert.equal(answer.activeMs, 30_000);
  assert.equal((await post(chat("msg_42"))).status, 404, "the reader's own messages are not reading");
  assert.equal((await post(chat("msg_43"))).status, 404, "another account's answer is refused");
  assert.equal((await post(chat("msg_999"))).status, 404);
  assert.equal((await post(chat("41"))).status, 400);
  assert.equal((await post(chat("msg_41"), "https://evil.test")).status, 403);
});
