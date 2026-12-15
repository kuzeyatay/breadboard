// node dashboard/scripts/measure-attachment-thumbnails.mjs [--runs=3] [--single-line]
// Add --check to verify both bundles and all outputs in Node without launching a browser.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../", import.meta.url));
const file = "dashboard/src/app/components/document-attachment-card.tsx";
const revision = "994d39ffe84c010b82f265e9b51fd46b3195244d";
const resolveDir = dirname(join(root, file));

async function bundle(source) {
  const { outputFiles } = await build({
    stdin: { resolveDir, contents: 'import { probe } from "./document-attachment-card.tsx"; globalThis.buildThumbnail = probe;' },
    bundle: true, format: "iife", platform: "browser", target: "es2022", minify: true, write: false,
    plugins: [{
      name: "thumbnail-only",
      setup(api) {
        api.onLoad({ filter: /document-attachment-card\.tsx$/ }, () => ({
          loader: "tsx", resolveDir, contents: source + "\nexport { buildThumbnail as probe };",
        }));
        api.onResolve({ filter: /^(react|@\/app\/components\/attachment-preview-dialog)$/ },
          ({ path }) => ({ path, external: true, sideEffects: false }));
      },
    }],
  });
  return outputFiles[0].text;
}

// Generate independent, flat ASCII strings in the measured realm. JSON parsing
// and fixture creation happen outside the timer. No source body crosses CDP.
function install() {
  let response;
  globalThis.fetch = async () => ({ ok: true, async json() {
    const body = response;
    response = null;
    return body;
  } });
  function fixture(format, id, size) {
    const line = {
      txt: "A long plain text attachment line " + id + "\r\n\nTab\tseparated content\n  indented line  \n",
      log: "2026-01-01 [line " + id + "] continuous diagnostic output ",
      csv: 'Description,Amount,Percent\r\n\n"Long quoted item number ' + id + '",-341,91%\nA second unquoted value,2\r\n',
      md: "# Attachment heading " + id + "\n\n<!-- hidden -->\r\n---\nAn ordinary Markdown paragraph with several words.\n- [link](https://example.test/) and **bold**\n",
    }[format];
    const text = line.repeat(Math.ceil(size / line.length)).slice(0, size);
    return JSON.parse(JSON.stringify({ textual: true, format, text }));
  }
  globalThis.run = async (format, warm = false) => {
    globalThis.thumbnails = [];
    let ms = 0;
    for (let id = 0; id < (warm ? 1 : 8); id++) {
      response = fixture(format, id, warm ? 4096 : 2 * 1024 * 1024);
      const source = { kind: "file", name: id + "." + format, href: "/fixture/" + id };
      const start = performance.now();
      const result = await globalThis.buildThumbnail(source);
      ms += performance.now() - start;
      if (response !== null || result.kind !== (format === "csv" ? "sheet" : "lines")) {
        throw new Error("Unexpected thumbnail for " + source.name);
      }
      globalThis.thumbnails.push(result);
    }
    if (warm) globalThis.thumbnails = [];
    // V8's legacy RegExp.lastMatch/input slots may otherwise pin the last body.
    /^(small)$/.exec("small");
    return ms;
  };
}

async function measure(browser, script, format) {
  const page = await browser.newPage();
  try {
    await page.addScriptTag({ content: script });
    await page.evaluate(install);
    const cdp = await page.context().newCDPSession(page);
    const heap = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      await cdp.send("HeapProfiler.collectGarbage");
      return (await cdp.send("Runtime.getHeapUsage")).usedSize;
    };
    await page.evaluate(kind => globalThis.run(kind, true), format);
    const before = await heap();
    const ms = await page.evaluate(kind => globalThis.run(kind), format);
    const held = await heap();
    // The single-line case intentionally discards text beyond the card. Check
    // all eight prefixes plus the painted, clipped region of the first one.
    const output = await page.evaluate(kind => {
      const json = JSON.stringify(kind === "log" ? globalThis.thumbnails.map(t => {
        if (!t.mono || t.lines.length !== 1) throw Error("Expected one preformatted line");
        return t.lines[0].text.slice(0, 2048);
      }) : globalThis.thumbnails);
      if (kind === "log") {
        const pre = document.createElement("pre");
        pre.style.cssText = "width:304px;padding:24px 28px;margin:0;font:12px/17px monospace;transform:scale(.3333);transform-origin:top left";
        pre.textContent = globalThis.thumbnails[0].lines[0].text;
        document.body.style.cssText = "margin:0;width:120px;height:120px;overflow:hidden";
        document.body.append(pre);
      }
      globalThis.thumbnails = [];
      if (json.length > 200_000) throw new Error("Unbounded thumbnail output");
      return json;
    }, format);
    let pixels = "", paint;
    if (format === "log") {
      const clip = { x: 0, y: 0, width: 120, height: 120 };
      const actual = await page.screenshot({ clip });
      // Chromium can fail to paint an unbroken 2 MiB pre at all. Compare
      // against a readable reference and report such baseline failures.
      await page.evaluate(() => {
        const pre = document.querySelector("pre");
        pre.textContent = pre.textContent.slice(0, 65536);
      });
      const reference = await page.screenshot({ clip });
      await page.evaluate(() => document.body.replaceChildren());
      const blank = await page.screenshot({ clip });
      assert.ok(!reference.equals(blank), "empty reference miniature");
      paint = actual.equals(blank) ? "blank" : actual.equals(reference) ? "matched" : "different";
      pixels = reference.toString("base64");
    }
    const cleared = await heap();
    return { output: output + pixels, paint, ms, retainedBytes: held - before, releasedBytes: held - cleared };
  } finally { await page.context().close(); }
}

const { values } = parseArgs({ options: {
  runs: { type: "string", default: "3" }, check: { type: "boolean" }, "single-line": { type: "boolean" },
} });
const runs = Number(values.runs);
assert.ok(Number.isSafeInteger(runs) && runs > 0, "Use --runs=<positive integer>");
const scripts = {
  baseline: await bundle(execFileSync("git", ["show", revision + ":" + file], { cwd: root, encoding: "utf8", windowsHide: true })),
  candidate: await bundle(readFileSync(join(root, file), "utf8")),
};
const formats = values["single-line"] ? ["log"] : ["txt", "csv", "md"];
if (values.check) {
  for (const format of formats) {
    const results = [];
    for (const script of Object.values(scripts)) {
      const realm = { performance, structuredClone };
      runInNewContext(script + "\n(" + install.toString() + ")()", realm);
      await realm.run(format);
      results.push(JSON.stringify(format === "log" ? realm.thumbnails.map(t => t.lines[0].text.slice(0, 2048)) : realm.thumbnails));
    }
    assert.equal(results[0], results[1], format);
  }
  console.log(values["single-line"] ? "All eight prefixes matched." : "Both bundles produced identical text, CSV and Markdown thumbnails.");
} else {
  const { chromium } = await import("playwright");
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(existsSync);
  const browser = await chromium.launch({ headless: true, executablePath });
  const median = numbers => {
    numbers.sort((a, b) => a - b);
    return (numbers[Math.floor((runs - 1) / 2)] + numbers[Math.floor(runs / 2)]) / 2;
  };
  const rows = [];
  try {
    for (const format of formats) {
      let reference;
      const samples = { baseline: [], candidate: [] };
      for (let i = 0; i < runs; i++) {
        const order = Object.keys(scripts);
        for (const version of i % 2 ? order.reverse() : order) {
          const { output, ...metrics } = await measure(browser, scripts[version], format);
          if (format === "log" && version === "candidate") assert.equal(metrics.paint, "matched");
          reference ??= output;
          assert.equal(output, reference, format + " " + version);
          samples[version].push(metrics);
        }
      }
      for (const [version, results] of Object.entries(samples)) {
        rows.push({ format, version,
          medianRetainedMiB: median(results.map(s => s.retainedBytes)) / 2 ** 20,
          medianReleasedMiB: median(results.map(s => s.releasedBytes)) / 2 ** 20,
          medianProcessingMs: median(results.map(s => s.ms)), samples: results });
      }
    }
    console.log(JSON.stringify({ revision, browser: browser.version(), runs, filesPerSample: 8,
      bytesPerFile: 2 * 1024 * 1024,
      ...values["single-line"] ? { identicalPrefixes: true, candidateMatchesReadableReference: true } : { identicalThumbnails: true },
      rows }, null, 2));
  } finally { await browser.close(); }
}
