// Local generated PDFs in independent headless contexts. The actual host
// retry schedule runs in the viewer fixture. This does not measure OS input.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { assertWindowsCommitHeadroom } from "../../desktop/scripts/commit-preflight.mjs";
import { exercisePdfReturn, generatedPdf, isolatedBrowser, viewerBundle } from "../tests/helpers/pdf-return.mjs";

const output = process.argv[2];
assert(output && !existsSync(output), "Supply a fresh local output path");
const preflight = () => assertWindowsCommitHeadroom({ operation: "PDF ready signal test", estimateMb: 1536 });
preflight();
const pdf = await generatedPdf();
const bundle = await viewerBundle(undefined, { progress: true });
const browser = await isolatedBrowser();
const observations = [];
try {
  for (let pair = 0; pair <= 5; pair++) {
    const order = pair === 0 ? [false, false] : pair % 2 ? [false, true] : [true, false];
    preflight();
    for (const readyRetry of order) {
      const row = await exercisePdfReturn(browser, pdf, bundle, { readyRetry });
      const interrupts = row.probes.filter(reason => reason === "progress").length;
      assert(interrupts <= Number(readyRetry));
      observations.push({ pair, readyRetry, ...row });
      console.log(pair, readyRetry, interrupts, row.probeToApplyMs, row.navigationToRenderedMs, row.inputToReadyMs);
    }
  }
  writeFileSync(output, JSON.stringify({ browser: browser.version(), observations }, null, 2) + "\n", { flag: "wx" });
} finally {
  await browser.close();
}
