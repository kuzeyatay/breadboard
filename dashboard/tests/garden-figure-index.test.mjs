// The figure index: every Garden's figures, saved once and kept current by
// itself, so a chat turn finds a picture without re-reading the Garden.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bb-figure-index-data-"));
register(pathToFileURL(path.resolve(import.meta.dirname, "../scripts/learn-worker-import-hook.mjs")));
const index = await import(pathToFileURL(path.resolve(import.meta.dirname, "../src/lib/generative-ui/garden-figure-index.ts")).href);

function garden() {
  const contentPath = fs.mkdtempSync(path.join(os.tmpdir(), "bb-figure-index-content-"));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-figure-index-saved-"));
  fs.mkdirSync(path.join(contentPath, "telecom", "sources"), { recursive: true });
  fs.mkdirSync(path.join(contentPath, "telecom", "assets"), { recursive: true });
  fs.writeFileSync(path.join(contentPath, "telecom", "sources", "lecture-1.md"), "# Lecture 1\n");
  return { contentPath, directory, garden: { slug: "telecom", name: "Telecom" } };
}
const figure = (name) => ({ gardenId: "telecom", gardenName: "Telecom", pageTitle: "Lecture", imagePath: `/telecom/assets/${name}.png`, caption: name, type: "diagram", availability: "available" });
/** A lister that counts its reads and returns whatever the Garden "holds" now. */
function lister(holds) {
  const reads = { count: 0 };
  return { reads, list: async () => { reads.count += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return holds.map(figure); } };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

test("a Garden is read once, and everyone waiting shares that read", async () => {
  index.forgetGardenFigureIndexes();
  const g = garden();
  const { reads, list } = lister(["qpsk"]);
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => index.gardenFigures({ ...g, list })));
  assert.equal(reads.count, 1);
  assert.deepEqual(a.map((item) => item.caption), ["qpsk"]);
  assert.deepEqual(b, a);
  assert.deepEqual(c, a);
  // Later questions answer from the list without touching the Garden.
  await index.gardenFigures({ ...g, list });
  assert.equal(reads.count, 1);
});

test("the list survives a restart: it is saved and read back, not rebuilt", async () => {
  index.forgetGardenFigureIndexes();
  const g = garden();
  const first = lister(["qpsk"]);
  await index.gardenFigures({ ...g, list: first.list });
  assert.ok(fs.existsSync(path.join(g.directory, "telecom.json")));
  // A new process: nothing in memory, only the saved file.
  index.forgetGardenFigureIndexes();
  const second = lister(["should not be read"]);
  const figures = await index.gardenFigures({ ...g, list: second.list });
  assert.deepEqual(figures.map((item) => item.caption), ["qpsk"]);
  assert.equal(second.reads.count, 0);
});

test("adding a document rebuilds the list by itself, while the old one keeps answering", async () => {
  index.forgetGardenFigureIndexes();
  const g = garden();
  const holds = ["qpsk"];
  const { reads, list } = lister(holds);
  await index.gardenFigures({ ...g, list });
  // Someone uploads a document: a new source and its figure, from any process.
  holds.push("ofdm");
  fs.writeFileSync(path.join(g.contentPath, "telecom", "sources", "lecture-2.md"), "# Lecture 2\n");
  fs.writeFileSync(path.join(g.contentPath, "telecom", "assets", "ofdm.png"), "png");
  // Past the interval at which the Garden's contents are looked at again.
  let clock = Date.now() + 60_000;
  const now = () => clock;
  const stale = await index.gardenFigures({ ...g, list, now });
  assert.deepEqual(stale.map((item) => item.caption), ["qpsk"], "the old list answers at once");
  await settle();
  assert.equal(reads.count, 2, "and the Garden is read again in the background");
  clock += 60_000;
  const fresh = await index.gardenFigures({ ...g, list, now });
  assert.deepEqual(fresh.map((item) => item.caption), ["qpsk", "ofdm"]);
  // Nothing changed since: no further reads.
  clock += 60_000;
  await index.gardenFigures({ ...g, list, now });
  await settle();
  assert.equal(reads.count, 2);
});

test("an upload can ask for the rebuild directly, and a change during a rebuild is not lost", async () => {
  index.forgetGardenFigureIndexes();
  const g = garden();
  const holds = ["qpsk"];
  const { reads, list } = lister(holds);
  await index.gardenFigures({ ...g, list });
  holds.push("ofdm");
  const first = index.refreshGardenFigures({ ...g, list });
  // A second document lands while the first rebuild is still reading.
  holds.push("fsk");
  const second = index.refreshGardenFigures({ ...g, list });
  await Promise.all([first, second]);
  assert.deepEqual((await index.gardenFigures({ ...g, list })).map((item) => item.caption), ["qpsk", "ofdm", "fsk"]);
  assert.ok(reads.count <= 3, "the two requests share reads rather than queueing one each");
  // The refreshed list is the saved one.
  index.forgetGardenFigureIndexes();
  const cold = lister(["not read"]);
  assert.deepEqual((await index.gardenFigures({ ...g, list: cold.list })).map((item) => item.caption), ["qpsk", "ofdm", "fsk"]);
  assert.equal(cold.reads.count, 0);
});

test("a list rebuilt by another process is picked up instead of read again", async () => {
  index.forgetGardenFigureIndexes();
  const g = garden();
  const mine = lister(["qpsk"]);
  await index.gardenFigures({ ...g, list: mine.list });
  // An upload's worker adds a document and saves the new list itself.
  fs.writeFileSync(path.join(g.contentPath, "telecom", "sources", "lecture-2.md"), "# Lecture 2\n");
  const saved = JSON.parse(fs.readFileSync(path.join(g.directory, "telecom.json"), "utf8"));
  saved.signature = await index.gardenContentSignature(g.contentPath, "telecom");
  saved.figures = [figure("qpsk"), figure("ofdm")];
  fs.writeFileSync(path.join(g.directory, "telecom.json"), JSON.stringify(saved));
  const clock = Date.now() + 60_000;
  const figures = await index.gardenFigures({ ...g, list: mine.list, now: () => clock });
  assert.deepEqual(figures.map((item) => item.caption), ["qpsk", "ofdm"]);
  await settle();
  assert.equal(mine.reads.count, 1, "no second read of the Garden");
});

test("a failed read is not kept, and a damaged saved file is read past", async () => {
  index.forgetGardenFigureIndexes();
  const g = garden();
  let fail = true;
  const list = async () => { if (fail) throw new Error("garden unreadable"); return [figure("qpsk")]; };
  await assert.rejects(index.gardenFigures({ ...g, list }));
  fail = false;
  assert.deepEqual((await index.gardenFigures({ ...g, list })).map((item) => item.caption), ["qpsk"]);
  // refreshGardenFigures never throws at an upload.
  fail = true;
  await index.refreshGardenFigures({ ...g, list });
  index.forgetGardenFigureIndexes();
  fs.writeFileSync(path.join(g.directory, "telecom.json"), "{ not json");
  fail = false;
  assert.deepEqual((await index.gardenFigures({ ...g, list })).map((item) => item.caption), ["qpsk"]);
});

test("the signature changes when a document is added and not otherwise", async () => {
  const g = garden();
  const before = await index.gardenContentSignature(g.contentPath, "telecom");
  assert.equal(await index.gardenContentSignature(g.contentPath, "telecom"), before);
  fs.writeFileSync(path.join(g.contentPath, "telecom", "sources", "lecture-2.md"), "# Lecture 2\n");
  assert.notEqual(await index.gardenContentSignature(g.contentPath, "telecom"), before);
  // A Garden that does not exist has a signature too, rather than an error.
  assert.equal(typeof await index.gardenContentSignature(g.contentPath, "missing"), "string");
});

test("nothing is saved beside the source tree: without a data directory the list lives in memory only", async () => {
  index.forgetGardenFigureIndexes();
  const saved = process.env.BREADBOARD_DATA_DIR;
  delete process.env.BREADBOARD_DATA_DIR;
  try {
    // A file written into the repository is picked up by the next build as part of the program.
    assert.equal(index.gardenFigureIndexDirectory(), null);
    const { contentPath, garden: which } = garden();
    const { reads, list } = lister(["qpsk"]);
    assert.deepEqual((await index.gardenFigures({ contentPath, garden: which, list })).map((item) => item.caption), ["qpsk"]);
    await index.gardenFigures({ contentPath, garden: which, list });
    assert.equal(reads.count, 1, "still read once and kept in memory");
  } finally {
    process.env.BREADBOARD_DATA_DIR = saved;
  }
  assert.match(index.gardenFigureIndexDirectory(), /garden-figure-index$/);
});
