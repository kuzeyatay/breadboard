import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LOCAL_DOCUMENT_ACCEPT, localFileKind, openedTextFormat } from "../src/lib/local-document.ts";

const bundle = await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["src/app/open/local-text-content.tsx"], bundle: true, write: false,
  platform: "node", format: "cjs", packages: "external", jsx: "automatic",
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const render = (content, markdown) => renderToStaticMarkup(createElement(module.exports.default, { content, markdown }));

test("the file picker and restored text viewer agree on supported extensions", () => {
  for (const ext of ["md", "markdown", "txt"]) {
    assert.ok(LOCAL_DOCUMENT_ACCEPT.split(",").includes(`.${ext}`));
    const name = `Lecture notes.v2.${ext.toUpperCase()}`;
    assert.equal(localFileKind(name), "text");
    assert.equal(openedTextFormat(name), ext);
  }
  assert.equal(openedTextFormat("lecture.md.exe"), null);
  assert.equal(localFileKind("lecture.pdf"), "document");
  assert.equal(localFileKind("photo.png"), "image");
  assert.equal(localFileKind("recording.mp4"), "video");
});

test("Markdown formats notes without fetching external resources or interpreting HTML", () => {
  const html = render([
    "# Biology", "**Notes** and \\(x^2\\)", "\\[x^3\\]", "| A | B |\n|---|---|\n| 1 | 2 |",
    "![diagram](https://example.test/track.png)", "![photo](file:///C:/private.png)",
    '<img src="https://example.test/raw.png" onerror="bad()">',
    "[bad](javascript:bad()) [file](file:///C:/private.md) [source](https://example.test/)",
  ].join("\n\n"), true);
  assert.match(html, /<h1>Biology<\/h1>/);
  assert.match(html, /<strong>Notes<\/strong>/);
  assert.match(html, /class="katex"/);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /<table>/);
  assert.match(html, /diagram/);
  assert.match(html, /href="https:\/\/example\.test\/"/);
  assert.doesNotMatch(html, /<img|<script|onerror|file:\/\/|javascript:|track\.png/);
});

test("only permission-checked Breadboard garden illustrations can load automatically", () => {
  const html = render([
    "![Lecture figure](</course-notes/assets/lecture-01-figure-1.png>)",
    "![Network](//example.test/assets/track.png)",
    "![Escape](/course-notes/assets/../private.png)",
    "![Local](file:///C:/notes/assets/private.png)",
  ].join("\n\n"), true);
  assert.equal(html.match(/<img /g)?.length, 1);
  assert.match(html, /src="\/course-notes\/assets\/lecture-01-figure-1.png"/);
  assert.doesNotMatch(html, /track\.png|private\.png/);
});

test("plain text keeps literal Markdown and escapes HTML", () => {
  const html = render("# Biology\n<img src='image.png'>", false);
  assert.match(html, /# Biology\n&lt;img/);
  assert.doesNotMatch(html, /<h1|<img/);
});
