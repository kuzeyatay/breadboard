// node --expose-gc dashboard/scripts/measure-artifact-schemas.mjs [--runs=3]
// node dashboard/scripts/measure-artifact-schemas.mjs --browser [--runs=3]
// Measure retained JS heap after module initialization. This excludes the
// rest of the app, artifact data, graphics allocations and OS process commit.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const root = fileURLToPath(new URL("../", import.meta.url));
const origin = "https://artifact-schemas.test/";
const modules = {
  hardware: ["src/lib/hardware/schemas.ts", "parseStoredDesign"],
  cad: ["src/lib/cad/schemas.ts", "parseStoredCadArtifact"],
  vimax: ["src/lib/vimax/schemas.ts", "parseStoredProduction"],
  vox: ["src/lib/vox-director/schemas.ts", "parseStoredProduction"],
  socials: ["src/lib/socials-manager/post-artifact.ts", "parseStoredSocialsPost"],
};

// Keep the same parser exports alive in both builds. Splitting makes a lazy
// trial pay for the shared Zod chunk only when it needs an actual validator.
async function bundle(eager) {
  const { build } = await import("esbuild");
  const imports = Object.entries(modules).map(([name, [path, parser]]) =>
    `import { ${parser} as ${name} } from "./${path}";`);
  const contents = eager
    ? `${imports.join("\n")}\nexport const read = () => [${Object.keys(modules).join(",")}];`
    : `import { loadStoredArtifactParser } from "./src/lib/hermes/artifact-text-preview.ts";
       const ids = { hardware: "hardware-blueprint", cad: "parametric-cad", vimax: "vimax-production",
         vox: "vox-director-production", socials: "socials-manager-post" };
       export const read = async key => key ? [(await loadStoredArtifactParser(ids[key])).parse] : [];`;
  const result = await build({
    absWorkingDir: root, stdin: { contents, resolveDir: root }, bundle: true,
    format: "esm", platform: "browser", target: "es2022", minify: true,
    splitting: true, entryNames: "entry", outdir: "schema-probe", write: false, metafile: true,
  });
  const files = Object.fromEntries(result.outputFiles.map(file => [origin + basename(file.path), file.text]));
  const schemas = Object.fromEntries(Object.entries(result.metafile.outputs).map(([path, output]) => [
    origin + basename(path),
    Object.keys(modules).filter(name => output.inputs[modules[name][0]]?.bytesInOutput > 0),
  ]));
  return { files, schemas };
}

// A fresh worker has its own V8 heap and ESM cache. The in-memory files and
// resolver already exist at the baseline so their storage cancels out.
async function nodeProbe({ files, key }) {
  const { registerHooks } = await import("node:module");
  const loaded = [];
  registerHooks({
    resolve(specifier, { parentURL }) {
      return { shortCircuit: true, url: new URL(specifier, parentURL).href };
    },
    load(url) {
      assert.ok(Object.hasOwn(files, url), url);
      loaded.push(url);
      return { shortCircuit: true, format: "module", source: files[url] };
    },
  });
  const heap = async () => {
    await new Promise(resolve => setImmediate(resolve));
    global.gc();
    global.gc();
    return process.memoryUsage().heapUsed;
  };
  const before = await heap();
  const entry = await import(origin + "entry.js");
  globalThis.parsers = await entry.read(key);
  const bytes = await heap() - before;
  return { bytes, loaded, count: globalThis.parsers.filter(p => typeof p === "function").length };
}

async function sample(files, key) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { files, key } });
  try { return (await once(worker, "message"))[0]; }
  finally { await worker.terminate(); }
}

async function launchBrowser() {
  const { chromium } = await import("playwright");
  const executablePath = [
    chromium.executablePath(),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/chromium",
  ].find(existsSync);
  return chromium.launch({ headless: true, executablePath });
}

// The browser uses its own V8 configuration. All responses come from the
// in-memory fixture, with a new isolated browser context on every sample.
async function browserProbe(browser, files, key) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const loaded = [];
  try {
    await page.route("**/*", route => {
      const url = route.request().url();
      if (url === origin) return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
      if (!Object.hasOwn(files, url)) return route.abort();
      loaded.push(url);
      return route.fulfill({ contentType: "text/javascript", body: files[url] });
    });
    await page.goto(origin);
    const cdp = await page.context().newCDPSession(page);
    const heap = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      return (await cdp.send("Runtime.getHeapUsage")).usedSize;
    };
    const before = await heap();
    const count = await page.evaluate(async ({ url, key }) => {
      const entry = await import(url);
      globalThis.parsers = await entry.read(key);
      return globalThis.parsers.filter(p => typeof p === "function").length;
    }, { url: origin + "entry.js", key });
    return { bytes: await heap() - before, loaded, count };
  } finally { await page.context().close(); }
}

async function main() {
  const { values } = parseArgs({ options: {
    browser: { type: "boolean" }, runs: { type: "string", default: "3" },
  } });
  const runs = Number(values.runs);
  assert.ok(Number.isSafeInteger(runs) && runs > 0, "Use --runs=<positive integer>");
  assert.ok(values.browser || global.gc, "Run Node with --expose-gc or choose --browser");
  const eager = await bundle(true), lazy = await bundle(false);
  const browser = values.browser ? await launchBrowser() : null;
  const rows = [];
  try {
    for (const mode of ["eager", "empty", ...Object.keys(modules)]) {
      const { files, schemas } = mode === "eager" ? eager : lazy;
      const key = Object.hasOwn(modules, mode) ? mode : null;
      const expected = mode === "eager" ? Object.keys(modules).sort() : key ? [key] : [];
      const bytes = [];
      for (let i = 0; i < runs; i++) {
        const probe = browser ? await browserProbe(browser, files, key) : await sample(files, key);
        assert.deepEqual(probe.loaded.flatMap(url => schemas[url]).sort(), expected, mode);
        assert.equal(probe.count, expected.length, mode);
        bytes.push(probe.bytes);
      }
      const sorted = [...bytes].sort((a, b) => a - b);
      const median = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
      const mib = value => Number((value / 2 ** 20).toFixed(3));
      rows.push({ mode, median, medianMiB: mib(median), savedVsEagerMiB: mib((rows[0]?.median ?? median) - median), bytes });
    }
    console.log(JSON.stringify({
      engine: browser ? "Chromium " + browser.version() : "Node " + process.version,
      nodePointerCompression: browser ? undefined : Boolean(process.config.variables.v8_enable_pointer_compression),
      metric: "post-GC JS heap delta in bytes", runs, rows,
    }, null, 2));
  } finally { await browser?.close(); }
}

if (isMainThread) await main();
else parentPort.postMessage(await nodeProbe(workerData));
