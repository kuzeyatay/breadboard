import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { build } from "esbuild";
import sharp from "sharp";
import { GardenFileStore } from "../src/lib/garden-files/store.ts";

// Use the real route, ownership query, image inspection and file store. Substitute the two
// generators so this test runs offline, with no configured models or provider account.
const stubs = {
  auth: `export const requireUserId = () => 1;
    export class RouteError extends Error {}
    export function routeErrorResponse(error) { throw error; }
    export function requireOwnedClusterFromSlug() { throw new Error("Unexpected session lookup"); }
    export {requireOwnedClusterFromSlug as requireReadableClusterFromSlug, requireOwnedClusterFromSlug as requireReadableClusterFromSlugOrPublic};`,
  provider: "export class ArtifactImageServiceError extends Error {}; export const generateArtifactImage = input => fixture.render('basic', input);",
  comfy: "export const renderComfyUiImage = (input, {signal}) => fixture.render('comfyui', {...input, signal});",
  db: "export default fixture.db;",
  files: "export const gardenFiles = () => fixture.store;",
};
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/app/api/spaces/images/route.ts", import.meta.url))],
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external",
  plugins: [{ name: "private-spaces", setup(builder) {
    builder.onResolve({ filter: /server-only$/ }, () => ({ path: "empty", namespace: "fixture" }));
    builder.onResolve({ filter: /\/server-auth(?:\.ts)?$/ }, () => ({ path: "auth", namespace: "fixture" }));
    builder.onResolve({ filter: /\/artifact-image-service\.ts$/ }, () => ({ path: "provider", namespace: "fixture" }));
    builder.onResolve({ filter: /\/comfyui\/service\.ts$/ }, () => ({ path: "comfy", namespace: "fixture" }));
    builder.onResolve({ filter: /\/db\.ts$/ }, () => ({ path: "db", namespace: "fixture" }));
    builder.onResolve({ filter: /\/(?:garden-files\/)?repository\.ts$/ }, () => ({ path: "files", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({path}) => ({ contents: stubs[path] ?? "" }));
  } }],
});

test("Spaces saves the selected generator's image only in an owned workspace", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-image-"));
  const db = new Database(":memory:");
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE clusters(id INTEGER PRIMARY KEY, user_id INTEGER, slug TEXT, name TEXT); INSERT INTO users VALUES(1),(2); INSERT INTO clusters VALUES(1,1,'root-2','Root'),(2,2,'other','Studio');");
  const store = new GardenFileStore(db, root);
  const scope = { userId: 1, ownerId: 1, clusterId: 1, gardenId: "root-2" };
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: "green" } }).png().toBuffer();
  const calls = [];
  const controller = new AbortController();
  const fixture = { db, store, render(engine, input) {
    calls.push(engine);
    if (input.prompt === "cancel") controller.abort();
    return { buffer: input.prompt === "invalid bytes" ? Buffer.from("broken") : png };
  } };
  const mod = { exports: {} };
  new Function("require", "module", "exports", "fixture", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports, fixture);
  const post = (body, signal) => mod.exports.POST(new Request("http://localhost/api/spaces/images", {
    method: "POST", body: JSON.stringify({ gardenId: "root-2", generator: "basic", prompt: "green tile", ...body }), signal,
  }));
  assert.equal((await post({ gardenId: "other" })).status, 404);
  assert.equal((await post({ prompt: " " })).status, 400);
  assert.equal((await post({ generator: "unknown" })).status, 400);
  assert.deepEqual(calls, []);
  for (const generator of ["basic", "comfyui"]) {
    const response = await post({ generator, title: generator });
    assert.equal(response.status, 201);
    const { file } = await response.json();
    assert.equal(file.gardenId, scope.gardenId);
    assert.equal(file.path, `Spaces/${generator}.png`);
    assert.deepEqual(fs.readFileSync(store.content(scope, file.id).path), png);
  }
  assert.deepEqual(calls, ["basic", "comfyui"]);
  assert.equal((await post({ prompt: "invalid bytes" })).status, 502);
  assert.equal((await post({ prompt: "cancel" }, controller.signal)).status, 499);
  assert.equal(store.list(scope).filter(entry => entry.kind === "file").length, 2);
});
