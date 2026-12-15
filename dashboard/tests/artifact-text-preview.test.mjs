import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { build } from "esbuild";
import { readArtifactTextPreview, loadStoredArtifactParser } from "../src/lib/hermes/artifact-text-preview.ts";

const cases = [
  ["hardware-blueprint", "hardware/schemas.ts", "parseStoredDesign"],
  ["parametric-cad", "cad/schemas.ts", "parseStoredCadArtifact"],
  ["vimax-production", "vimax/schemas.ts", "parseStoredProduction"],
  ["vox-director-production", "vox-director/schemas.ts", "parseStoredProduction"],
  ["socials-manager-post", "socials-manager/post-artifact.ts", "parseStoredSocialsPost"],
];

test("a plain text preview imports no specialized validators", async t => {
  const signal = new AbortController().signal;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/preview");
    assert.equal(options.signal, signal);
    return new Response("unmodified");
  });
  assert.deepEqual(await readArtifactTextPreview("/preview", "markdown", signal), {
    url: "/preview", renderer: "markdown", text: "unmodified", parser: null,
  });
  assert.equal(await loadStoredArtifactParser("constructor"), null);
});

test("each stored format uses its own original validator and rejects invalid data", async () => {
  for (const [renderer, file, name] of cases) {
    const parser = await loadStoredArtifactParser(renderer);
    assert.equal(parser.renderer, renderer);
    assert.equal(parser.parse, (await import("../src/lib/" + file))[name]);
    assert.equal(parser.parse({}).ok, false);
  }
  const post = await loadStoredArtifactParser("socials-manager-post");
  const valid = { schemaVersion: 1, providerId: "sample", providerName: "Sample", content: "Hello" };
  assert.equal(post.parse(valid).value.content, "Hello");
  assert.equal(post.parse({ ...valid, schemaVersion: 99 }).ok, false);
});

test("failed, superseded and cancelled previews never return a stale result", async t => {
  let finish;
  const read = t.mock.method(globalThis, "fetch", () => new Promise(resolve => { finish = resolve; }));
  const c = new AbortController();
  const first = readArtifactTextPreview("/old", "parametric-cad", c.signal);
  c.abort();
  finish(new Response("{}"));
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(readArtifactTextPreview("/old", "hardware-blueprint", c.signal), { name: "AbortError" });
  assert.equal(read.mock.callCount(), 1);
  const retry = readArtifactTextPreview("/new", "text", new AbortController().signal);
  finish(new Response("", { status: 503 }));
  await assert.rejects(retry, /Preview unavailable/);
});

test("the browser bundle splits all five validators away from the initial preview reader", async () => {
  const { metafile } = await build({
    absWorkingDir: path.resolve(import.meta.dirname, ".."),
    entryPoints: ["src/lib/hermes/artifact-text-preview.ts"], platform: "browser",
    format: "esm", splitting: true, bundle: true, write: false, metafile: true, outdir: "fixture",
  });
  const entry = metafile.outputs["fixture/artifact-text-preview.js"];
  assert.deepEqual(Object.keys(entry.inputs), ["src/lib/hermes/artifact-text-preview.ts"]);
  const chunks = [];
  for (const edge of entry.imports) {
    const output = metafile.outputs[edge.path];
    if (edge.kind === "dynamic-import") chunks.push(output.entryPoint);
    else {
      // esbuild may share its own runtime helpers across the chunks.
      assert.deepEqual(Object.keys(output.inputs), []);
      assert.deepEqual(output.imports, []);
    }
  }
  assert.deepEqual(chunks.sort(), cases.map(([, file]) => "src/lib/" + file).sort());
});
