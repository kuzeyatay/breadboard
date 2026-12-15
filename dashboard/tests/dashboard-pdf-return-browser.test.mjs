import test from "node:test";
import assert from "node:assert/strict";
import { inspectPdfCache } from "./helpers/pdf-cache.mjs";
import { viewerBundle, generatedPdf, isolatedBrowser, exercisePdfReturn } from "./helpers/pdf-return.mjs";

test("the production Garden PDF viewer restores a fresh document and protects pending saves and first input",
  { timeout: 60_000 }, async t => {
    const browser = await isolatedBrowser();
    t.after(() => browser.close());
    const pdf = await generatedPdf();
    for (const fastReturn of [undefined, true]) {
      const sample = await exercisePdfReturn(browser, pdf, await viewerBundle(fastReturn));
      t.diagnostic(JSON.stringify({ mode: fastReturn ? "defer" : "default", ...sample }));
    }
  });

test("sleeping PDF pages protect the current view, nearby pages and fields, then render the right page on return",
  { timeout: 60_000 }, async t => {
    const browser = await isolatedBrowser();
    t.after(() => browser.close());
    const pdf = await generatedPdf();
    for (const trimPdf of [false, true]) {
      const js = await viewerBundle(undefined, { trimPdf });
      const sample = await exercisePdfReturn(browser, pdf, js, { cacheProbe: inspectPdfCache });
      t.diagnostic(JSON.stringify({ trimPdf, ...sample }));
      if (trimPdf) assert(sample.afterMiB < sample.beforeMiB && !sample.after.includes(sample.distant));
      else assert.deepEqual(sample.before, sample.after);
      if (trimPdf) {
        // The identical viewer must also veto a pending save, restore a
        // rotated page at the saved zoom, and preserve a user's first edit.
        await exercisePdfReturn(browser, pdf, js);
      }
    }
  });
