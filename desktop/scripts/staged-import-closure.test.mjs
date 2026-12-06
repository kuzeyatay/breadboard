import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { closeStagedImports, computedSourceEntries, unstrippableTypeScript } from "./staged-import-closure.mjs";

function tree(root, files) {
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "staged-import-closure-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { repoRoot: path.join(base, "repo"), stagingRoot: path.join(base, "app-services") };
}

test("gateway and scheduler URL helpers expose their runtime package imports to staging", t => {
  const { repoRoot, stagingRoot } = fixture(t);
  tree(repoRoot, {
    "scripts/gateway.mjs": 'import(moduleUrl(sourceRoot, "lib/whatsapp/status.ts"));',
    "scripts/scheduler.mjs": "import(sourceUrl(sourceRoot, 'lib/review/scheduler.ts'));",
    "scripts/invalid.mjs": 'import(moduleUrl(sourceRoot, "../outside.ts"));',
  });
  tree(stagingRoot, {
    "worker-src/lib/whatsapp/status.ts": 'import QRCode from "qrcode";',
    "worker-src/lib/review/scheduler.ts": 'import "node:fs";',
  });
  const entries = computedSourceEntries(path.join(repoRoot, "scripts"));
  assert.deepEqual(entries, ["lib/review/scheduler.ts", "lib/whatsapp/status.ts"]);
  const result = closeStagedImports({ repoRoot, stagingRoot, entryFiles: entries.map(entry => "worker-src/" + entry) });
  assert.deepEqual(result.unresolvedBare, ["qrcode <- worker-src/lib/whatsapp/status.ts"]);
});

test("a staged worker's missing imports are staged from the checkout, transitively", (t) => {
  const { repoRoot, stagingRoot } = fixture(t);
  // 0.1.15: the managed-setup executor imported host-path.mjs, never staged.
  tree(repoRoot, {
    "dashboard/scripts/host-path.mjs": `import { x } from "../src/lib/external-runtime-path.ts"; export const y = x;`,
    "dashboard/src/lib/external-runtime-path.ts": `export const x = 1;`,
  });
  tree(stagingRoot, {
    "dashboard/scripts/runtime-v2-managed-setup-executor.mjs": `import { y } from "./host-path.mjs";\n// import "./commented-out.mjs";\nexport default y;`,
  });
  const result = closeStagedImports({ repoRoot, stagingRoot, entryDirectories: ["dashboard/scripts"] });
  assert.deepEqual(result.added, ["dashboard/scripts/host-path.mjs", "dashboard/src/lib/external-runtime-path.ts"]);
  assert.ok(fs.existsSync(path.join(stagingRoot, "dashboard/src/lib/external-runtime-path.ts")));
  assert.deepEqual(result.unresolvedBare, []);
});

test("an import missing from the checkout too is reported, not invented", (t) => {
  const { repoRoot, stagingRoot } = fixture(t);
  fs.mkdirSync(repoRoot, { recursive: true });
  tree(stagingRoot, { "scripts/a.mjs": `import "./gone.mjs";` });
  const result = closeStagedImports({ repoRoot, stagingRoot, entryDirectories: ["scripts"] });
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.missingEverywhere, ["./gone.mjs <- scripts/a.mjs"]);
});

test("mirrored trees copy into themselves and path-spawned workers are followed", (t) => {
  const { repoRoot, stagingRoot } = fixture(t);
  // worker-src is the checkout's dashboard/src; it spawns ../../../scripts/x.
  tree(repoRoot, {
    "dashboard/scripts/runtime-v2-anydoc-pdf-worker.mjs": `import { convert } from "../src/lib/anydoc/convert.ts"; convert();`,
    "dashboard/src/lib/anydoc/convert.ts": `import "@firecrawl/anydoc"; export const convert = () => 0;`,
  });
  tree(stagingRoot, {
    "dashboard-standalone/dashboard/worker-src/lib/runtime-v2/ingest-executor.ts":
      `const worker = new URL("../../../scripts/runtime-v2-anydoc-pdf-worker.mjs", import.meta.url);`,
    "dashboard-standalone/dashboard/node_modules/@firecrawl/anydoc/package.json": `{"name":"@firecrawl/anydoc"}`,
  });
  const result = closeStagedImports({
    repoRoot,
    stagingRoot,
    entryDirectories: ["dashboard-standalone/dashboard/worker-src/**"],
    mirrors: [
      ["dashboard-standalone/dashboard/worker-src", "dashboard/src"],
      ["dashboard-standalone/dashboard", "dashboard"],
    ],
  });
  assert.deepEqual(result.added, [
    "dashboard-standalone/dashboard/scripts/runtime-v2-anydoc-pdf-worker.mjs",
    "dashboard-standalone/dashboard/src/lib/anydoc/convert.ts",
  ]);
  // The package resolves from the standalone tree it was staged into.
  assert.deepEqual(result.unresolvedBare, []);
});

test("imports inside generated-source template strings and comments are not dependencies", (t) => {
  const { repoRoot, stagingRoot } = fixture(t);
  fs.mkdirSync(repoRoot, { recursive: true });
  tree(stagingRoot, {
    "dashboard/src/lib/remotion/service.ts":
      "/* import \"./a\"; */\n// import \"./b\";\nexport const entry = () => `import Video from \"./Video\";\\nimport x from \"remotion\";`;\nconst re = /[\"']/u;\n",
  });
  const result = closeStagedImports({ repoRoot, stagingRoot, entryDirectories: ["dashboard/src/lib/remotion"] });
  assert.deepEqual(result, {
    added: [],
    unresolvedBare: [],
    missingEverywhere: [],
    reached: ["dashboard/src/lib/remotion/service.ts"],
  });
});

test("dashboard aliases resolve against the nearest source root", (t) => {
  const { repoRoot, stagingRoot } = fixture(t);
  tree(repoRoot, { "dashboard/src/lib/b.ts": "export const b = 1;" });
  tree(stagingRoot, {
    "dashboard-standalone/dashboard/worker-src/lib/a.ts": `import "server-only"; import { b } from "@/lib/b";`,
  });
  const result = closeStagedImports({
    repoRoot,
    stagingRoot,
    entryDirectories: ["dashboard-standalone/dashboard/worker-src/**"],
    mirrors: [["dashboard-standalone/dashboard/worker-src", "dashboard/src"]],
  });
  assert.deepEqual(result.added, ["dashboard-standalone/dashboard/worker-src/lib/b.ts"]);
});

test("a package import that will not resolve where it is installed is reported", (t) => {
  const { repoRoot, stagingRoot } = fixture(t);
  fs.mkdirSync(repoRoot, { recursive: true });
  tree(stagingRoot, {
    "dashboard/scripts/a.mjs": `import fs from "node:fs"; import path from "path"; import { z } from "zod"; import x from "missing-pkg/sub";`,
    "dashboard/node_modules/zod/package.json": `{"name":"zod"}`,
  });
  const result = closeStagedImports({ repoRoot, stagingRoot, entryDirectories: ["dashboard/scripts"] });
  assert.deepEqual(result.unresolvedBare, ["missing-pkg <- dashboard/scripts/a.mjs"]);
});

test("TypeScript a packaged worker reaches must survive Node's type stripping", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-strip-"));
  try {
    tree(root, {
      "worker-src/lib/entry.ts": 'import { Sweeper } from "./scratch.ts";\nexport const sweeper: Sweeper = new Sweeper();\n',
      // 0.2.0's Garden ingestion worker died on exactly this constructor.
      "worker-src/lib/scratch.ts": "export class Sweeper { constructor(private readonly idleDays = 7) {} }\n",
      "worker-src/lib/plain.ts": "export class Plain { private readonly idleDays: number; constructor(idleDays = 7) { this.idleDays = idleDays; } }\n",
      "worker-src/lib/types.d.ts": "export enum Ignored { A }\n",
    });
    const reached = closeStagedImports({ repoRoot: root, stagingRoot: root, entryFiles: ["worker-src/lib/entry.ts"], checkBare: false }).reached;
    assert.deepEqual(reached, ["worker-src/lib/entry.ts", "worker-src/lib/scratch.ts"]);
    const failures = unstrippableTypeScript(root, [...reached, "worker-src/lib/plain.ts", "worker-src/lib/types.d.ts"]);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^worker-src\/lib\/scratch\.ts: .*parameter property/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
