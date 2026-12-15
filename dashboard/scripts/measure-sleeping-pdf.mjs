// One synthetic document, the production viewer and worker, fresh isolated
// contexts. Do not mix canvas dimensions with process memory counters.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { viewerBundle, generatedPdf, isolatedBrowser, exercisePdfReturn } from "../tests/helpers/pdf-return.mjs";
import { inspectPdfCache } from "../tests/helpers/pdf-cache.mjs";

const output = process.argv[2];
assert(output && output.endsWith(".json"), "Supply a new JSON path");
const pdf = await generatedPdf();
const scripts = await Promise.all([false, true].map(trimPdf => viewerBundle(undefined, { trimPdf })));
const browser = await isolatedBrowser();
const samples = [];
try {
  for (let pair = 0; pair <= 10; pair++) {
    const order = pair % 2 ? [false, true] : [true, false];
    let previous;
    for (const trimPdf of order) {
      const row = await exercisePdfReturn(browser, pdf, scripts[Number(trimPdf)], { cacheProbe: inspectPdfCache });
      if (previous) {
        assert.deepEqual(row.before, previous.before);
        assert.equal(row.beforeMiB, previous.beforeMiB);
        assert.equal(row.distant, previous.distant);
      }
      previous = row;
      if (trimPdf) assert(row.afterMiB < row.beforeMiB && !row.after.includes(row.distant));
      else assert.deepEqual(row.after, row.before);
      if (pair) samples.push({ pair, trimPdf, ...row });
    }
  }
  const summary = [false, true].map(trimPdf => {
    const rows = samples.filter(row => row.trimPdf === trimPdf);
    assert.equal(rows.length, 10);
    const stats = key => {
      const values = rows.map(row => row[key]).sort((a, b) => a - b);
      assert(values.every(value => Number.isFinite(value) && value >= 0));
      return { p50: values[4], max: values[9] };
    };
    return { trimPdf, beforeMiB: stats("beforeMiB"), afterMiB: stats("afterMiB"),
      sleepMs: stats("sleepMs"), nextMs: stats("nextMs"), jumpMs: stats("jumpMs") };
  });
  const result = { browser: browser.version(), generatedBytes: pdf.length, summary, samples };
  writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(summary);
} finally {
  await browser.close();
}
