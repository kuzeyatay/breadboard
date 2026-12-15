// Run with Node --expose-gc. The real queue keeps failed writes alive. Only
// the PDF.js document and the upload endpoint are simulated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers/promises";

assert.ok(global.gc, "Run with node --expose-gc dashboard/scripts/measure-pdf-retention.mjs");
const root = new URL("../../", import.meta.url);
const baseline = "994d39ffe84c010b82f265e9b51fd46b3195244d";
const file = "dashboard/src/lib/pdf-save-client.ts";
const edits = Array.from({ length: 10 }, (_, index) => index + 1);

async function load(candidate) {
  const source = candidate
    ? readFileSync(new URL(file, root), "utf8")
    : execFileSync("git", ["show", baseline + ":" + file], { cwd: root, encoding: "utf8", windowsHide: true });
  const code = stripTypeScriptTypes(source.replace("./pdf-save-retry.ts", new URL("../src/lib/pdf-save-retry.ts", import.meta.url).href));
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

async function sample(candidate) {
  const { PdfSaveQueue, PdfSaveSession } = await load(candidate);
  let online = false, destroyed = 0, captures = 0;
  const writes = [], refs = [];
  const queue = new PdfSaveQueue("/pdf", "Fixture", async (_url, init) => {
    if (!online) throw new Error("Offline");
    writes.push(new Uint8Array(await new Response(init.body).arrayBuffer())[0]);
    return new Response("{}");
  });
  async function close(edit) {
    const doc = {
      annotationStorage: { serializable: { hash: "initial" } },
      async saveDocument() { captures++; return new Uint8Array([edit]); },
      destroy() { destroyed++; },
    };
    const session = new PdfSaveSession(doc, queue);
    doc.annotationStorage.serializable.hash = "edited";
    const saving = session.save();
    // Mirror each viewer's teardown condition without a DOM or a live worker.
    void (candidate ? session.whenCaptured() : queue.whenIdle()).then(() => doc.destroy());
    assert.equal(await saving, false);
    return new WeakRef(doc);
  }
  for (const edit of edits) refs.push(await close(edit));
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    global.gc();
  }
  const offline = {
    destroyed,
    retained: refs.filter(ref => ref.deref() !== undefined).length,
    latestEdit: (await queue.pendingBytes())[0],
  };
  assert.equal(offline.latestEdit, edits.at(-1));
  online = true;
  assert.equal(await queue.flush(), true);
  assert.deepEqual(writes, edits);
  assert.equal(captures, edits.length);
  assert.equal(destroyed, edits.length);
  return { offline, afterRetry: { destroyed, captures, writes } };
}

console.log(JSON.stringify({
  baseline, node: process.version, edits: edits.length, forcedCollections: 3,
  before: await sample(false), after: await sample(true),
}, null, 2));
