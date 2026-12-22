import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { createThumbnailCache } from "../src/app/components/attachment-thumbnail-cache.ts";

test("idle thumbnail budget protects pending work, mounted cards and recently reused previews", async () => {
  const acquire = createThumbnailCache(1024, 2);
  const image = async () => ({ kind: "image", src: "A".repeat(150) });
  const waiting = Promise.withResolvers();
  const first = acquire("upload", () => waiting.promise);
  first.release();
  const idle = async key => {
    const item = acquire(key, image);
    await item.promise;
    item.release();
    return item;
  };
  const mounted = acquire("mounted", image);
  const a = await idle("A");
  const b = await idle("B");
  assert.equal((await idle("A")).promise, a.promise);
  await idle("C");
  assert.notEqual((await idle("B")).promise, b.promise);
  assert.equal((await idle("mounted")).promise, mounted.promise);
  const second = acquire("upload", image);
  assert.equal(second.promise, first.promise);
  waiting.resolve({ kind: "image", src: "A".repeat(1024) });
  await second.promise;
  assert.equal((await idle("upload")).promise, second.promise);
  second.release();
  assert.notEqual((await idle("upload")).promise, second.promise);
  mounted.release();
  mounted.release();
});

test("count, text and sheet estimates bound inactive previews and failed previews retry", async () => {
  const acquire = createThumbnailCache(1024, 1);
  const small = async () => ({ kind: "none" });
  const first = acquire("one", small);
  const second = acquire("two", small);
  await Promise.all([first.promise, second.promise]);
  first.release();
  second.release();
  assert.notEqual(acquire("one", small).promise, first.promise);
  for (const value of [
    { kind: "lines", lines: [{ text: "Ω".repeat(500) }] },
    { kind: "sheet", rows: [["Ω".repeat(500)]] },
  ]) {
    const item = acquire(value.kind, async () => value);
    item.release();
    await item.promise;
    assert.notEqual(acquire(value.kind, small).promise, item.promise);
  }
  const failed = acquire("retry", async () => { throw Error("offline"); });
  assert.deepEqual(await failed.promise, { kind: "none" });
  const retry = acquire("retry", small);
  failed.release();
  assert.notEqual(retry.promise, failed.promise);
  assert.equal(acquire("retry", small).promise, retry.promise);
});

// Use the private thumbnail builders directly, leaving their React surface and
// the full PDF viewer out of this fixture.
const root = path.resolve(import.meta.dirname, "..");
const directory = path.join(root, "src/app/components");
const source = readFileSync(path.join(directory, "document-attachment-card.tsx"), "utf8");
const { outputFiles } = await build({
  absWorkingDir: root, write: false, bundle: true, platform: "node", format: "cjs", jsx: "automatic",
  stdin: { resolveDir: directory, loader: "tsx", contents: source + '\nexport { previewLines, buildThumbnail };\nexport const installPdf = value => { pdfjsPromise = Promise.resolve(value); };' },
  plugins: [{ name: "no-dialog", setup(b) {
    b.onResolve({ filter: /attachment-preview-dialog$/ }, () => ({ path: "dialog", namespace: "fixture" }));
    b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export default function Dialog() {}" }));
  }}],
});
const mod = { exports: {} };
Function("module", "exports", "require", "process", outputFiles[0].text)(mod, mod.exports, () => { throw Error("Unexpected import"); }, process);
const { previewLines, buildThumbnail, installPdf } = mod.exports;

test("line iteration preserves Unix and Windows separators, empty rows and trailing newlines", () => {
  for (const text of ["", "\n", "a\r\nb\nc\r", "\r\r\n\n\r\n", "α\r\n🙂\n "]) {
    assert.deepEqual([...previewLines(text)], text.split(/\r?\n/));
  }
});

test("large previews preserve visible text, cell formatting and heading limits", async t => {
  let data;
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => data }));
  const preview = (format, text) => {
    data = { format, text: text + "\r\n" + "unseen\n".repeat(10_000), textual: true };
    return buildThumbnail({ kind: "file", name: "sample." + format, href: "/file" });
  };
  const plain = await preview("txt", "Ω\tone\n\nline three");
  assert.equal(plain.lines.length, 30);
  assert.deepEqual(plain.lines.slice(0, 3).map(l => l.text), ["Ω  one", "", "line three"]);
  assert.equal(plain.mono, false);
  const md = await preview("md", "<!-- comment -->\r\n\n---\n## **Title**\n[link](local)");
  assert.equal(md.lines.length, 30);
  assert.deepEqual(md.lines.slice(0, 2), [{ text: "Title", heading: true }, { text: "link", heading: false }]);
  for (const [format, separator] of [["csv", ","], ["tsv", "\t"]]) {
    const sheet = await preview(format, "\n " + "\r\n" + ['"a"', "b", "c", "d", "e", "f", "ignored"].join(separator) + "\n-20");
    assert.equal(sheet.rows.length, 18);
    assert.deepEqual(sheet.rows[0], ["a", "b", "c", "d", "e", "f"]);
    assert.deepEqual(sheet.rows[1], ["-20", "", "", "", "", ""]);
    assert.equal(sheet.numeric[1][0], true);
    assert.equal(sheet.bold[0][1], true);
  }
});

test("one long line or cell cannot fill the card cache with an entire file", async t => {
  let data;
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => data }));
  const preview = (format, text) => {
    data = { format, text, textual: true };
    return buildThumbnail({ kind: "file", name: "sample." + format, href: "/file" });
  };
  const body = "a".repeat(2 ** 21);
  const code = await preview("json", "  " + "x".repeat(2045) + "🙂" + body);
  assert.equal(code.lines[0].text, "  " + "x".repeat(2045), "preserve spaces and complete code points");
  assert.equal(data.text.length, body.length + 2049, "the viewer payload stays intact");
  const plain = await preview("txt", " ".repeat(8192) + "Start " + body);
  assert.equal(plain.lines[0].text.length, 2048);
  assert.ok(plain.lines[0].text.trimStart().startsWith("Start "));
  const md = await preview("md", "# Title " + body);
  assert.equal(md.lines[0].heading, true);
  assert.equal(md.lines[0].text.length, 2048);
  const csv = await preview("csv", "2".repeat(2048) + "a," + body + ",end");
  assert.deepEqual(csv.rows[0], ["2".repeat(512), "a".repeat(512), "end"]);
  assert.equal(csv.numeric[0][0], false, "interpret the complete value before clipping");
  data = { sheets: [{ columnCount: 1, rows: [{ cells: [{ c: 0, v: body, b: 1 }] }] }] };
  const xlsx = await buildThumbnail({ kind: "document", name: "sheet.xlsx", href: "/file" });
  assert.deepEqual(xlsx.rows, [["a".repeat(512)]]);
  assert.deepEqual(xlsx.bold, [[true]]);
});

test("PDF tasks always release their worker and any thumbnail canvas, including failed loads", async t => {
  const blob = t.mock.method(URL, "createObjectURL", () => "blob:thumbnail");
  const canvases = [];
  globalThis.window = { location: { origin: "http://localhost" } };
  globalThis.document = { createElement() {
    const canvas = {
      getContext: () => ({ fillRect() {} }),
      toDataURL() { assert.equal(this.width, 280); return "data:image/png;base64,ok"; },
    };
    canvases.push(canvas);
    return canvas;
  } };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  for (const failure of ["open", "render", null]) {
    let destroys = 0;
    let request;
    installPdf({ GlobalWorkerOptions: {}, getDocument: options => {
      request = options;
      return {
        promise: failure === "open" ? Promise.reject(Error("open")) : Promise.resolve({ getPage: async () => ({
          getViewport: ({ scale }) => ({ width: 280 * scale, height: 360 * scale }),
          render: () => ({ promise: failure ? Promise.reject(Error(failure)) : Promise.resolve() }),
        }) }),
        destroy: async () => { destroys++; },
      };
    } });
    const thumbnail = buildThumbnail({ kind: "pdf", href: "/fixture.pdf" });
    if (failure) await assert.rejects(thumbnail, new RegExp(failure));
    else assert.deepEqual(await thumbnail, { kind: "image", src: "data:image/png;base64,ok" });
    assert.deepEqual(request, { url: "/fixture.pdf", withCredentials: true, disableAutoFetch: true, disableStream: true });
    assert.equal(destroys, 1);
    assert.ok(canvases.every(canvas => !canvas.width && !canvas.height));
  }
  assert.equal(canvases.length, 2);
  assert.equal(blob.mock.callCount(), 1);
});
