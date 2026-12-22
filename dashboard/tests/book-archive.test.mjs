import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { ARCHIVE_PAYLOAD, bookCatalog, parseBookQuery, searchBooks } from "../src/lib/runtime-v2/book-archive.ts";
import { markManagedPayloadReady } from "../scripts/runtime-v2-bulk-paths.mjs";
import { BOOK_CATALOG_READY, toolResultNotices, withToolNotices } from "../src/lib/hermes/tool-notices.ts";

const dashboard = fileURLToPath(new URL("../", import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-books-"));
  const old = process.env;
  process.env = { ...old, BREADBOARD_DATA_DIR: root, BREADBOARD_REPO_ROOT: path.dirname(dashboard),
    BREADBOARD_BULK_DATA_DIR: path.join(root, "large") };
  fs.mkdirSync(process.env.BREADBOARD_BULK_DATA_DIR);
  t.after(() => {
    process.env = old;
    delete globalThis.bookTest;
    fs.rmSync(root, { force: true, recursive: true });
  });
  return root;
}

function populate(folder) {
  fs.mkdirSync(folder, { recursive: true });
  for (const [file, index] of [["swarmholler.db", "words"], ["zlib3.db", "terms"]]) {
    const db = new DatabaseSync(path.join(folder, file));
    db.exec("CREATE TABLE books(title,author,year,lang,format,source_id);" +
      "INSERT INTO books VALUES('Café Noir','Jane Doe','2014','English','epub',-42);" +
      "INSERT INTO books VALUES('Café Blue','John Doe','2017','English','pdf',1);" +
      "CREATE VIRTUAL TABLE " + index + " USING fts5(title,author,content='books',detail=column,columnsize=0);" +
      "INSERT INTO " + index + "(" + index + ") VALUES('rebuild');");
    db.close();
  }
}

test("a local link is read-only, supports both indexes and stays linked if the drive disappears", async t => {
  const root = fixture(t);
  const external = path.join(root, "separate");
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config/swarmholler.json"), JSON.stringify({ directory: external }));
  assert.deepEqual(bookCatalog(), { directory: external, linked: true, installed: false, secondary: false });
  populate(external);
  const { books } = await searchBooks(bookCatalog(), parseBookQuery({ query: "cafe Jane" }));
  assert.equal(books.length, 2);
  assert.equal(books[0].url, "https://www.gutenberg.org/ebooks/42");
  assert.equal(books[1].source, "Z-Library 3");
  assert.equal(books[1].url, undefined);
  const one = await searchBooks(bookCatalog(), parseBookQuery({ query: "café", count: 1 }));
  assert.equal(one.books.length, 1);
  assert.deepEqual(fs.readdirSync(external).sort(), ["swarmholler.db", "zlib3.db"]);
  const route = await handler();
  assert.equal((await route.call()).status, 200);
  assert.equal(route.state.starts, 0);
  fs.renameSync(external, path.join(root, "disconnected"));
  route.state.yolo = true;
  assert.equal((await route.call()).status, 409);
  assert.equal(route.state.starts, 0);
});

test("a broken catalog link or unavailable bulk drive blocks setup even in YOLO", async t => {
  const root = fixture(t);
  const { call, state } = await handler();
  state.yolo = true;
  process.env.BREADBOARD_BULK_DATA_DIR = path.join(root, "unmounted");
  assert.equal((await call()).status, 409);
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config/swarmholler.json"), '{"directory":"relative"}');
  assert.match(bookCatalog().problem, /link/);
  assert.equal((await call()).status, 409);
  assert.equal(state.starts, 0);
});

test("queries cannot choose paths, grant consent, or send unbounded FTS syntax", () => {
  for (const input of [{ query: "()" }, { query: "title", directory: "/tmp" }, { query: "a", count: 13 },
    { query: "Jane", permissionGranted: true }, { query: "x ".repeat(20) }, { query: "a".repeat(201) }]) {
    assert.equal(parseBookQuery(input), null);
  }
  assert.equal(parseBookQuery({ query: 'Jane" OR *' }).match, '"Jane" AND "OR"');
});

// Exercise the actual HTTP handler with only identity, setup and Next boundaries replaced.
async function handler() {
  const state = globalThis.bookTest = { yolo: false, starts: 0, allowed: true, active: true };
  const compiled = await build({
    entryPoints: [path.join(dashboard, "src/app/api/hermes/tools/book-archive/route.ts")],
    bundle: true, write: false, format: "esm", platform: "node", target: "node22",
    plugins: [{ name: "test-runtime", setup(b) {
      b.onResolve({ filter: /^(next\/server|@\/lib\/(hermes\/(route-helpers|tool-service-auth|runtime-store|run-store|capability-token)|conversations\/store|runtime-v2\/managed-setup-job)\.ts)$/ },
        () => ({ path: "mock", namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: [
        "const s = globalThis.bookTest; export const NextResponse=Response;",
        "export class ApiError extends Error {constructor(status,code,message){super(message);Object.assign(this,{status,code})}}",
        "export const apiErrorResponse=e=>Response.json({code:e.code},{status:e.status??500}), readJsonBody=r=>r.json(), requireEnabled=()=>{};",
        "export const capabilityForInternalToolRequest=()=>'', tokenAllows=()=>true;",
        "export const verifyCapabilityToken=()=>({ok:true,token:{breadboardSessionId:'1',userId:1,conversationId:2,hermesSessionId:'s',surface:'garden_chat'}});",
        "export const getRuntimeSessionById=()=>({id:1,user_id:1,conversation_id:2,surface:'garden_chat'}),runtimeExternalSessionId=()=>'s';",
        "export const getActiveCapabilityDecision=()=>({allowedTools:s.allowed?['book_archive_search']:[]}), recordAuditEvent=()=>{};",
        "export const getConversationById=()=>({user_id:1}), getActiveRuntimeRun=()=>s.active?{}:null, parseRuntimeRunDispatch=()=>({teamApproval:s.yolo});",
        "export const runManagedSetupJob=()=>new Promise(resolve=>{s.starts++;s.finish=resolve});",
      ].join('\n') }));
    } }],
  });
  const { POST } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64") + "#" + Math.random());
  return { state, call: (extra = {}) => POST(new Request("http://localhost", { method: "POST",
    body: JSON.stringify({ tool: "book_archive_search", args: { query: "Jane" }, ...extra }) })) };
}

for (const yolo of [false, true]) {
  test("first use shares a single download and reports success once, YOLO " + yolo, async t => {
    const root = fixture(t);
    const { state, call } = await handler();
    state.yolo = yolo;
    state.allowed = false;
    assert.equal((await call({ permissionGranted: true })).status, 403);
    state.allowed = true;
    state.active = false;
    assert.equal((await call()).status, 403);
    state.active = true;
    assert.equal((await call({ args: { query: "Jane", permissionGranted: true } })).status, 400);
    if (!yolo) {
      const response = await call();
      assert.equal(response.status, 428);
      assert.equal((await response.json()).code, "book_archive_permission_required");
    }
    assert.equal(state.starts, 0);
    const first = await call(yolo ? {} : { permissionGranted: true });
    assert.ok((await first.json()).data.pending);
    assert.ok((await (await call()).json()).data.pending);
    assert.equal(state.starts, 1);
    populate(path.join(process.env.BREADBOARD_BULK_DATA_DIR, ARCHIVE_PAYLOAD));
    assert.equal(bookCatalog().installed, false);
    markManagedPayloadReady(root, ARCHIVE_PAYLOAD);
    state.finish({ ok: true });
    const data = (await (await call()).json()).data;
    assert.equal(data.books.length, 2);
    assert.equal(data.installation_notice, BOOK_CATALOG_READY);
    const notices = toolResultNotices(JSON.stringify(data));
    assert.equal(withToolNotices("Found two results.", notices), "Found two results.\n\n" + BOOK_CATALOG_READY);
    assert.equal((await (await call()).json()).data.installation_notice, undefined);
    assert.equal(state.starts, 1);
  });
}

test("failed setup never produces a success notice or starts a retry on the same poll", async t => {
  fixture(t);
  const { state, call } = await handler();
  state.yolo = true;
  await call();
  state.finish({ ok: false });
  assert.equal((await call()).status, 503);
  assert.equal(state.starts, 1);
});
