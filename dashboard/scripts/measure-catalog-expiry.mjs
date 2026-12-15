// Run from the repository root with a new JSON path. All fetches stay
// in the disposable renderer. Only counters and sizes leave the fixture.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";

const output = process.argv[2];
assert(output, "Specify an unused JSON report path");
const root = path.resolve(import.meta.dirname, "..");

async function bundle(rollback) {
  const result = await build({
    absWorkingDir: root, write: false, bundle: true, minify: true,
    define: { "process.env.NEXT_PUBLIC_BREADBOARD_CACHE_BOUNDS": rollback ? '"0"' : "undefined" },
    stdin: { resolveDir: root, contents: `
      import { loadCachedCommandResponse, commandResponseUrl } from "./src/lib/hermes/command-client-cache";
      import { loadCachedSkillsCatalog, skillsCatalogUrl } from "./src/lib/hermes/skills-catalog-client-cache";
      import { loadAgencyAgentsClientCatalog } from "./src/lib/hermes/agency-agents-client";
      import { expireStale } from "./src/lib/resource-experiments";
      let n = 0;
      window.fetch = async () => {
        const name = "fixture-" + ++n;
        const agents = Array.from({length:64}, (_, i) => ({
          id: name + "-" + i, description: name + "-" + i + "a".repeat(512),
        }));
        return Response.json({ok:true,agents,divisions:[{slug:"test"}]});
      };
      window.read = async count => {
        const surface = "garden_chat";
        for(let i=0; i<count; i++) {
          await loadCachedCommandResponse(commandResponseUrl({surface,sessionId:i+1}));
          await loadCachedSkillsCatalog(skillsCatalogUrl({surface,page:i}));
        }
        await loadAgencyAgentsClientCatalog();
        return {requests:n,expireStale};
      };
    ` },
  });
  return result.outputFiles[0].text;
}

async function sample(browser, script, rollback, variants) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  try {
    await page.route("**/*", route => route.abort());
    await page.clock.install({ time: 1_000_000_000_000 });
    await page.clock.pauseAt(1_000_000_001_000);
    await page.addScriptTag({ content: script });
    const session = await page.context().newCDPSession(page);
    const heap = async () => {
      await session.send("HeapProfiler.collectGarbage");
      return (await session.send("Runtime.getHeapUsage")).usedSize;
    };
    const start = await heap();
    const read = () => page.evaluate(count => window.read(count), variants);
    const first = await read();
    assert.equal(first.expireStale, !rollback);
    assert.equal(first.requests, 2 * variants + 1);
    await page.clock.fastForward(299999);
    assert.deepEqual(await read(), first);
    const warmBytes = await heap() - start;
    await page.clock.fastForward(1001);
    const staleBytes = await heap() - start;
    const refreshed = await read();
    assert.equal(refreshed.requests, 2 * first.requests);
    return { rollback, variants, warmBytes, staleBytes, firstReads: first.requests, totalReads: refreshed.requests };
  } finally { await page.close(); }
}

const scripts = await Promise.all([bundle(false), bundle(true)]);
const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
try {
  const samples = [];
  for (const variants of [1, 32]) {
    for (let pair = 0; pair < 6; pair++) {
      for (const rollback of [pair % 2 === 0, pair % 2 !== 0]) {
        samples.push({ pair, ...await sample(browser, scripts[+rollback], rollback, variants) });
      }
    }
    for (const rollback of [true, false]) {
      const rows = samples.filter(row => row.variants === variants && row.rollback === rollback);
      const median = key => {
        const bytes = rows.map(row => row[key]).sort((a, b) => a - b);
        return (bytes[2] + bytes[3]) / 2;
      };
      console.log({ variants, rollback, warmBytes: median("warmBytes"), staleBytes: median("staleBytes") });
    }
  }
  writeFileSync(output, JSON.stringify({ browser: browser.version(), samples }, null, 2) + "\n", { flag: "wx" });
} finally { await browser.close(); }
