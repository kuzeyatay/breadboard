// Automatic rewriting, against a real database, a fake model and a fake check.
//
// Since 2026-12-02 the automatic paths run the /humanize loop (lib/humanizer/
// loop.ts): the user's model writes, humanize_check judges. The switch makes
// that a standing instruction, so the things worth pinning are the gates: it
// only runs for a user who asked, it never fails the write it is decorating,
// and it leaves the text alone whenever the check cannot vouch for the result.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before, beforeEach } from "node:test";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-humanizer-auto-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;

const { default: db } = await import("../src/lib/db.ts");
const settings = await import("../src/lib/hermes/runtime-store.ts");
const auto = await import("../src/lib/humanizer/auto-server.ts");

const LONG_ENOUGH =
  "It is important to note that this solution serves as a testament to the " +
  "transformative power of innovation, and that it represents a groundbreaking " +
  "step forward in the rapidly evolving landscape of local knowledge software " +
  "for teams of every conceivable size and shape.";
const PLAINER = "A short, plainer version of the same paragraph goes here instead, for teams of any size.";

let server;
let modelReply;
let checkFlags;
let failEverything = null;
const seen = [];

function checkReport(original, rewrite) {
  const flags = checkFlags();
  const changed = original !== rewrite;
  const blocking = flags.some((flag) => ["fact", "style", "structure"].includes(flag.severity));
  return {
    detectorAvailable: true,
    target: 0.5,
    overall: { original: 0.99, rewrite: changed ? 0.2 : 0.99 },
    paragraphs: [{ index: 0, kind: "prose", opening: "", words: 30,
      aiLikelihood: { original: 0.99, rewrite: changed ? 0.2 : 0.99 }, flags }],
    documentFlags: [],
    revise: blocking ? [0] : [],
    review: [],
    done: !blocking,
    detector: { model: "fake", revision: "r", device: "cpu", unavailable: null },
  };
}

before(async () => {
  server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      seen.push({ path: request.url, body });
      let status = 200;
      let payload;
      if (failEverything) {
        status = failEverything.status;
        payload = failEverything.body;
      } else if (request.url.endsWith("/chat/completions")) {
        const reply = modelReply();
        status = reply.status;
        payload = { choices: [{ message: { content: reply.content } }] };
      } else if (request.url === "/check") {
        payload = checkReport(body.original, body.rewrite);
      } else {
        status = 404;
        payload = {};
      }
      const text = JSON.stringify(payload);
      response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
      response.end(text);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.HUMANIZER_SERVICE_URL = base;
  process.env.HUMANIZER_SERVICE_SECRET = "auto-test-secret";
  process.env.OPENAI_LOCAL_BASE_URL = `${base}/v1`;
});

after(() => {
  server?.close();
  db.close();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  seen.length = 0;
  failEverything = null;
  modelReply = () => ({ status: 200, content: `<p id="0">${PLAINER}</p>` });
  checkFlags = () => [];
  db.exec("DELETE FROM hermes_user_settings; DELETE FROM users;");
  db.prepare(
    "INSERT INTO users(id, username, email, password_hash) VALUES (1, 'alice', 'alice@example.test', 'x')",
  ).run();
});

const modelCalls = () => seen.filter((entry) => entry.path.endsWith("/chat/completions"));
const checkCalls = () => seen.filter((entry) => entry.path === "/check");

test("the preference defaults to off, so nothing is rewritten unasked", async () => {
  assert.equal(settings.getHermesUserSettings(1).humanizerAuto, false);
  assert.equal(auto.humanizerAutoEnabled(1), false);
  const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "artifact");
  assert.equal(result.humanized, false);
  assert.equal(result.text, LONG_ENOUGH);
  assert.equal(seen.length, 0, "neither the model nor the check may be called");
});

test("with the preference on, the user's model writes and the check judges", async () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true, defaultModel: "test-model" });
  const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "artifact");
  assert.equal(result.humanized, true);
  assert.equal(result.text, PLAINER);
  assert.equal(modelCalls().length, 1);
  assert.equal(modelCalls()[0].body.model, "test-model");
  assert.match(modelCalls()[0].body.messages[1].content, /testament to the/);
  assert.ok(checkCalls().length >= 1);
  assert.equal(checkCalls()[0].body.original, LONG_ENOUGH);
});

test("the preference survives a round trip through the settings store", () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true });
  assert.equal(settings.getHermesUserSettings(1).humanizerAuto, true);
  settings.setHermesUserSettings(1, { reasoningEffort: "low" });
  assert.equal(settings.getHermesUserSettings(1).humanizerAuto, true);
  settings.setHermesUserSettings(1, { humanizerAuto: false });
  assert.equal(settings.getHermesUserSettings(1).humanizerAuto, false);
});

test("a fact flag that never clears leaves the text exactly as it was, after three checks", async () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true });
  checkFlags = () => [{ severity: "fact", code: "literal_removed", message: "missing", values: ["x"] }];
  const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "garden_note");
  assert.equal(result.humanized, false);
  assert.equal(result.text, LONG_ENOUGH);
  assert.equal(checkCalls().length, 3);
  assert.equal(modelCalls().length, 3, "the first write and two revisions");
});

test("a model reply with no usable paragraph leaves the text alone and is never checked", async () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true });
  for (const content of ["", "null", "```json\nnull\n```", "<p id=\"0\"></p>", "<p id=\"7\">wrong paragraph</p>"]) {
    seen.length = 0;
    modelReply = () => ({ status: 200, content });
    const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "learn_page");
    assert.equal(result.humanized, false, JSON.stringify(content));
    assert.equal(result.text, LONG_ENOUGH);
    assert.equal(checkCalls().length, 0);
  }
});

test("an unavailable model or check never fails the write", async () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true });
  for (const answer of [
    { status: 503, body: { error: "busy" } },
    { status: 500, body: { error: "service_error" } },
  ]) {
    failEverything = answer;
    const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "artifact");
    assert.equal(result.humanized, false, JSON.stringify(answer));
    assert.equal(result.text, LONG_ENOUGH);
  }
  failEverything = null;
  const url = process.env.HUMANIZER_SERVICE_URL;
  process.env.HUMANIZER_SERVICE_URL = "http://127.0.0.1:1";
  try {
    const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "artifact");
    assert.equal(result.humanized, false);
    assert.equal(result.text, LONG_ENOUGH);
  } finally {
    process.env.HUMANIZER_SERVICE_URL = url;
  }
});

test("short and very long text is left alone without calling anything", async () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true });
  const short = "Too short to bother with.";
  assert.equal((await auto.humanizeStoredText(1, short, "artifact")).text, short);
  const huge = LONG_ENOUGH.repeat(200);
  assert.equal((await auto.humanizeStoredText(1, huge, "artifact")).text, huge);
  assert.equal(seen.length, 0);
});

test("an unchanged rewrite is not treated as a rewrite", async () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true });
  modelReply = () => ({ status: 200, content: `<p id="0">${LONG_ENOUGH}</p>` });
  const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "artifact");
  assert.equal(result.humanized, false);
  assert.equal(result.text, LONG_ENOUGH);
  assert.equal(modelCalls().length, 1, "one loop, no second recovery pass");
});

test("turning the humanizer off entirely outranks the preference", async () => {
  settings.setHermesUserSettings(1, { humanizerAuto: true });
  process.env.HUMANIZER_MODE = "disabled";
  try {
    assert.equal(auto.humanizerAutoEnabled(1), false);
    const result = await auto.humanizeStoredText(1, LONG_ENOUGH, "artifact");
    assert.equal(result.humanized, false);
    assert.equal(seen.length, 0);
  } finally {
    delete process.env.HUMANIZER_MODE;
  }
});
