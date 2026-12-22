import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packagedGoogleImagesRoot } from "../dashboard/scripts/runtime-v2-bulk-paths.mjs";
import { checkoutLayout, componentPath, componentRelative } from "../dashboard/scripts/runtime-v2-paths.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the source map covers each component once and keeps flat names out of the root", () => {
  const layout = checkoutLayout(root);
  for (const group of ["vendor", "services", "tools"]) {
    const actual = fs.readdirSync(path.join(root, group), { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    const expected = Object.keys(layout).filter(name => layout[name] === group).sort();
    assert.deepEqual(actual, expected);
    for (const name of expected) {
      assert.equal(componentPath(root, name), path.join(root, group, name));
      assert.ok(!fs.existsSync(path.join(root, name)), name);
    }
  }
  assert.equal(componentRelative(root, "LoopX/loopx/entrypoint.py"), "vendor/loopx/loopx/entrypoint.py");
  assert.equal(componentRelative(root, "dashboard/src"), "dashboard/src");
  assert.equal(componentRelative(root, "chatmock\\breadboard_runtime.py"), "services/chatmock/breadboard_runtime.py");
});

test("app-services stays flat even with unrelated scripts and data directories", t => {
  const packaged = fs.mkdtempSync(path.join(os.tmpdir(), "app-services-"));
  t.after(() => fs.rmSync(packaged, { recursive: true, force: true }));
  fs.mkdirSync(path.join(packaged, "scripts"));
  fs.mkdirSync(path.join(packaged, "vendor"));
  for (const name of [...Object.keys(checkoutLayout(root)), "LoopX"]) {
    assert.equal(componentPath(packaged, name, "entry"), path.join(packaged, name, "entry"));
  }
});

test("Google Images validates the same receipt and dependency files in both layouts", t => {
  // GitHub's Windows runners set TEMP to an 8.3 alias (C:\Users\RUNNER~1\...),
  // which the redirect check rightly refuses. Probe from the resolved path.
  const temp = fs.realpathSync.native(os.tmpdir());
  for (const grouped of [false, true]) {
    const app = fs.mkdtempSync(path.join(temp, "image-probe-"));
    t.after(() => fs.rmSync(app, { recursive: true, force: true, maxRetries: 5 }));
    if (grouped) {
      fs.mkdirSync(path.join(app, "scripts"));
      fs.copyFileSync(path.join(root, "scripts", "checkout-layout.json"), path.join(app, "scripts", "checkout-layout.json"));
    }
    const server = path.join(app, grouped ? "vendor" : "", "mcp-google-images-search");
    for (const name of ["src/index.js", "package.json", "node_modules/@modelcontextprotocol/sdk/package.json",
      "node_modules/winston/package.json", "node_modules/zod/package.json"]) {
      const file = path.join(server, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}");
    }
    assert.equal(packagedGoogleImagesRoot(app), null);
    const receipt = path.join(server, "BREADBOARD_SOURCE_COMMIT");
    fs.writeFileSync(receipt, "invalid");
    assert.equal(packagedGoogleImagesRoot(app), null);
    fs.writeFileSync(receipt, "a".repeat(40));
    assert.equal(packagedGoogleImagesRoot(app), server);
    fs.unlinkSync(path.join(server, "node_modules/zod/package.json"));
    assert.equal(packagedGoogleImagesRoot(app), null);
  }
});

test("development and installed probes resolve from the same manifest", () => {
  const { services } = JSON.parse(fs.readFileSync(path.join(root, "desktop/runtime-v2/manifests/services.json"), "utf8"));
  // The fast CI lane runs before npm installs Deep Research or builds
  // mem0. Check the owning package and the exact generated path here.
  // validate-runtime-manifests additionally requires the files themselves.
  const generated = new Map([
    ["mem0/mem0-ts/dist/index.mjs", "vendor/mem0/mem0-ts/package.json"],
    ["deep-research/node_modules/tsx/dist/cli.mjs", "vendor/deep-research/package.json"],
  ]);
  let checked = 0;
  for (const service of services) for (const profile of service.launchProfiles) {
    if (!profile.modes.some(mode => ["hot", "lean"].includes(mode))) continue;
    const probes = profile.installProbe?.files.filter(file => file.authority === "app-root") ?? [];
    const args = profile.arguments.filter(arg => arg.kind === "app-path");
    const cwd = profile.workingDirectory;
    const inputs = [...probes, ...args, ...(cwd.kind === "app-subdirectory" ? [cwd] : [])];
    for (const input of inputs) {
      const relative = componentRelative(root, input.path);
      if (relative === input.path) continue;
      const owner = generated.get(input.path);
      if (owner) assert.equal(relative, `vendor/${input.path}`);
      const info = fs.statSync(path.join(root, owner ?? relative));
      assert.ok(input === cwd ? info.isDirectory() : info.isFile(), input.path);
      checked++;
    }
  }
  assert.equal(checked, 31);
});

test("historical capability source names still resolve to the original components", () => {
  const snapshot = JSON.parse(fs.readFileSync(path.join(root, "qa/runtime-v2/feature-parity.json"), "utf8"));
  const references = new Set(snapshot.capabilities.flatMap(row =>
    row.sourceRefs.map(reference => reference.replace(/:\d+$/, ""))));
  const owners = new Map([
    ["agency-agents", "vendor"],
    ["chatmock", "services"],
    ["ui-tars-adapter", "services"],
  ]);
  const seen = new Set();
  for (const reference of references) {
    const [name] = reference.split("/");
    if (!owners.has(name)) continue;
    const source = componentPath(root, reference);
    assert.equal(source, path.join(root, owners.get(name), reference));
    assert.ok(fs.statSync(source).isFile(), reference);
    seen.add(name);
  }
  assert.deepEqual(seen, new Set(owners.keys()));
  // Unregistered historical names must not be remapped to similarly named vendor folders.
  const legacy = "hermes-skills/prebuilt/manim/SKILL.md";
  assert.equal(componentPath(root, legacy), path.join(root, legacy));
});
