// Run from the repository root. Files and identity are synthetic. The
// preview reader, source revisions, React viewer, and storage are real.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { build } from "esbuild";
import Database from "better-sqlite3";
import { GardenFileStore } from "../src/lib/garden-files/store.ts";
import { readPrivateText } from "../src/lib/garden-files/read-private-text.ts";
import { assertWindowsCommitHeadroom } from "../../desktop/scripts/commit-preflight.mjs";

const dashboard = path.resolve(import.meta.dirname, "..");
const desktop = path.resolve(dashboard, "../desktop");
const electron = createRequire(path.join(desktop, "package.json"))("electron");
const [out, pairsArg = "1", countArg = "8", panesArg = "1", candidate = "reuse"] = process.argv.slice(2);
const pairs = Number(pairsArg), count = Number(countArg), panes = Number(panesArg);
assert(out && process.platform === "win32");
assert([1, 2, 5].includes(pairs) && [2, 5, 8].includes(count) && [1, 2].includes(panes) && count > panes);
assert(["reuse", "retained", "layered"].includes(candidate) || (candidate === "recent" && count === 8 && panes === 1));
const summary = { count, panes, pairs, candidate, order: [], complete: false };
const check = () => assertWindowsCommitHeadroom({ operation: "Garden file viewer comparison", estimateMb: 2048 });
check();
const bundle = await build({
  absWorkingDir: dashboard, entryPoints: ["tests/helpers/garden-pane.tsx"], outfile: "pane.js",
  jsx: "automatic", platform: "browser", bundle: true, minify: true, write: false,
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  plugins: [{ name: "unrelated-tools", setup(builder) {
    const stubs = {
      "next/dynamic": "export default function dynamic(){return () => null}",
      "@/app/components/chat-markdown": "export default () => null",
      "@/app/components/use-page-loading": "export function usePageLoading(){}",
      "@/app/components/cad/model-viewer": "export default () => null",
      "@/app/gardens/[clusterSlug]/pdf/[slug]/pdf-viewer-client": "export default () => null",
      "./garden-file-knowledge": "export default () => null",
    };
    builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ?
      { path: args.path, namespace: "fixture" } : undefined);
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: stubs[args.path] }));
  } }],
});
const text = ext => bundle.outputFiles.find(file => file.path.endsWith(ext)).text;
const scratch = await fs.mkdtemp(path.join(desktop, ".tmp/garden-pane-"));
const database = new Database(":memory:");
database.exec("CREATE TABLE users(id INTEGER PRIMARY KEY);CREATE TABLE clusters(id INTEGER PRIMARY KEY);INSERT INTO users VALUES(1);INSERT INTO clusters VALUES(1)");
const store = new GardenFileStore(database, path.join(scratch, "files"));
const scope = { gardenId: "demo", clusterId: 1, ownerId: 1, userId: 1 };
const files = [];
for (let i = 0; i < count; i++) {
  const contents = "Document " + i + "\n" + ("A line of local reading material " + i + ".\n").repeat(1200);
  files.push(store.import(scope, "Notes " + i + ".txt", await store.stage(Readable.from([contents]))));
}
const color = i => [30 + i * 25, 88, 189];
const styles = files.map((_, i) => 'section[aria-label="Notes ' + i + '.txt"] pre{border-left:18px solid rgb(' + color(i) + ')}').join("");
const markup = '<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0}#root{height:100vh}' +
  text(".css") + styles + '</style><div id="root"></div><script type="application/json" id="ids">' +
  JSON.stringify(files.map(file => file.id)) + '</script><script src="/pane.js"></script>';
const js = text(".js");
let reads = 0, hits = 0;
const server = createServer(async (req, res) => {
  const send = (type, body) => res.writeHead(200, { "Content-Type": type, "Cache-Control":"no-store" }).end(body);
  try {
    if (req.url === "/") return send("text/html", markup);
    if (req.url === "/pane.js") return send("text/javascript", js);
    const file = files.find(item => req.url === "/api/gardens/demo/files/" + item.id);
    if (!file || req.method !== "GET") return res.writeHead(404).end();
    const result = await readPrivateText("demo", file.id, new Request("http://localhost/", { headers:req.headers }),
      async (garden, requireOwner) => {
        assert.equal(garden, scope.gardenId);
        assert.equal(requireOwner, true);
        return { store, scope };
      });
    if (result.reading?.unchanged) hits++;
    else reads++;
    return send("application/json", JSON.stringify(result));
  } catch (error) {
    console.error(error);
    res.writeHead(500).end();
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const handle = await fs.open(out, "wx");
try {
  for (let pair = 1; pair <= pairs; pair++) {
    for (const mode of pair % 2 ? ["resident", candidate] : [candidate, "resident"]) {
      const { reserveMb } = check();
      reads = hits = 0;
      const dir = path.join(scratch, randomUUID());
      await fs.mkdir(dir);
      await new Promise((resolve, reject) => {
        const child = spawn(electron, [path.join(desktop, "tests/fixtures/garden-pane.cjs"), dir, String(port), mode,
          String(count), String(panes), String(reserveMb)], { env, stdio:"inherit", windowsHide:true });
        child.once("error", reject);
        child.once("exit", code => code === 0 ? resolve() : reject(Error("Electron returned " + code)));
      });
      const result = JSON.parse(await fs.readFile(path.join(dir, "summary.json"), "utf8"));
      assert.equal(reads, count);
      assert.equal(hits, mode === "resident" ? 0 : mode === "recent" ? count + 2 : count + 50 - (panes - 1));
      assert.equal(result.switches.length, 50);
      if (mode === "retained" || mode === "layered") {
        assert.equal(result.views, panes);
        assert.equal(result.reusedViews, count + 50);
      }
      if (mode === "layered") assert.equal(result.maxLayerHintsPerPane, 2);
      summary.order.push({ pair, mode, reads, hits, ...result });
      console.log(pair, mode, reads, hits, JSON.stringify(result.after));
    }
  }
  summary.complete = true;
} finally {
  await handle.writeFile(JSON.stringify(summary, null, 2) + "\n");
  await handle.close();
  database.close();
  server.close();
}
