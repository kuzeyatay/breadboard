import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { transform } from "esbuild";
import { OFFICE_KINDS } from "../src/lib/office/types.ts";

const source = (relativePath) => fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");

test("workflows are created, taught and listed in Spaces, with no workflows home of their own", () => {
  const home = source("../src/app/spaces/spaces-home.tsx");
  const page = source("../src/app/workflows/page.tsx");
  assert.match(home, /Create workflow/);
  assert.match(home, /Teach workflow/);
  assert.match(home, /"\/workflows\?teach=1"/);
  assert.match(home, /\{ id: "workflows", label: "Workflows" \}/);
  assert.match(page, /if \(!workflowId && value\("teach"\) !== "1"\) redirect\("\/spaces"\)/);
});

test("the workflow editor sits under the Spaces header with the Garden assistant", () => {
  const editor = source("../src/app/workflows/components/canvas-editor.tsx");
  const shell = source("../src/app/spaces/spaces-shell.tsx");
  assert.match(editor, /<SpacesShell/);
  assert.match(editor, /pageKey=\{`workflow:\$\{workflowId\}`\}/);
  assert.doesNotMatch(editor, /All workflows/);
  assert.match(shell, /<GardenAssistantSwitch/);
});

test("starter workflows are seeded once as ordinary rows, with no label setting them apart", () => {
  const starters = source("../src/lib/workflows/starter-workflows.ts");
  const store = source("../src/lib/workflows/store.ts");
  assert.match(store, /ensureStarterWorkflows\(userId\);/);
  assert.match(starters, /INSERT OR IGNORE INTO workflow_starter_seeds/);
  assert.match(starters, /INSERT INTO workflows \(id, user_id, name, description, state\)/);
  assert.equal((starters.match(/^\s{4}name: "/gm) ?? []).length, 5);
  // Names read like any workflow the user would make: nothing marks them as examples.
  assert.doesNotMatch(starters, /^\s{4}name: "[^"]*(?:example|sample|template|demo)/gim);
});

test("a run's result is saved into a workspace from the run's own record", () => {
  const route = source("../src/app/api/workflows/[id]/save-output/route.ts");
  const save = source("../src/lib/workflows/output-to-spaces.ts");
  const drawer = source("../src/app/workflows/components/run-drawer.tsx");
  assert.match(route, /requireUserId/);
  assert.match(save, /JOIN workflows w ON w\.id = r\.workflow_id[\s\S]*w\.user_id = \?/);
  assert.match(save, /saveToSpaces\(/);
  assert.match(drawer, /\/save-output/);
  assert.match(drawer, /Save to a workspace/);
});

test("saving a workflow file streams the result, stops at the limit and cancels discarded downloads", async t => {
  const { code } = await transform(source("../src/lib/workflows/output-to-spaces.ts"), { loader: "ts", format: "cjs" });
  let output = { file: { name: "result.pdf", url: "https://workflow.test/result.pdf" } };
  let saved = 0;
  const imports = {
    "server-only": {},
    "@/lib/db": { prepare: () => ({ get: () => ({ output: JSON.stringify(output) }) }) },
    "@/lib/office/types": { OFFICE_KINDS },
    "@/lib/spaces/garden-save": { async saveToSpaces(_owner, target, stream) {
      let size = 0;
      for await (const chunk of stream) size += chunk.length;
      saved++;
      return { size, extension: target.extension };
    } },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(name => { assert.ok(name in imports); return imports[name]; }, mod, mod.exports);
  const save = () => mod.exports.saveRunOutputToSpaces({ userId: 1, workflowId: "workflow", runId: "run", gardenId: "root-2", title: "Test" });
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  let cancelled = false;
  let count = 0;
  const block = new Uint8Array(1024 * 1024);
  response = new Response(new ReadableStream({
    pull(controller) {
      if (count === 210) return controller.close();
      count++;
      controller.enqueue(block);
    },
    cancel() { cancelled = true; },
  }));
  response.arrayBuffer = () => assert.fail("A workflow download must be streamed to the file store.");
  await assert.rejects(save(), { status: 413 });
  assert.ok(count <= 203);
  assert.equal(cancelled, true);
  assert.equal(saved, 0);
  cancelled = false;
  response = new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 502 });
  await assert.rejects(save(), { status: 502 });
  assert.equal(cancelled, true);
  response = new Response("pdf data");
  assert.deepEqual(await save(), { size: 8, extension: "pdf" });
  output = { file: { name: "letter.pdf", base64: Buffer.from("abc").toString("base64") } };
  assert.deepEqual(await save(), { size: 3, extension: "pdf" });
  assert.equal(saved, 2);
});
