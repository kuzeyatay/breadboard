import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

// Keep the real process launch, port allocation, startup promise and retry path.
// Only the installed toolchain and its configuration are replaced by this fixture.
for (const serviceId of ["openscience", "money-printer", "wardrobe", "classroom", "gods-eye"]) {
  test(`${serviceId} survives a missing child executable or working directory and accepts another start`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "service-spawn-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const missing = JSON.stringify(path.join(root, "no-such-process"));
    const directory = JSON.stringify(root);
    const fixture = {
      "./runtime.ts": `
        export const resolveLauncher = () => ({command:${missing},baseArgs:[]});
        export const venvPython = () => ${missing};
        export const tasksDirectory = () => ${directory};
        export const resolveMoneyPrinterRoot = () => ({root:${directory}});
        export const moneyPrinterEnv = () => ({});
        export const invalidateHealth = () => {};
        export const setCurrentServiceUrl = () => {};
        export const wardrobeRuntimeRoot = () => ${missing};
        export const resolveWardrobeRoot = () => ${directory};
        export const viteEntry = () => "vite.js";
        export const modelReferencePath = () => null;
        export const wardrobeDataDir = () => ${directory};
        export const classroomDataDir = () => ${directory};
        export const classroomRuntimeRoot = () => ${missing};
        export const classroomProcessEnvironment = env => env;
        export const nextEntry = () => "fixture.js";
        export const resolveGodsEyeRoot = () => ${missing};`,
      "./setup.ts": `export const ensureWorkspace = () => ${directory}; export const ensureClassroomDataLink = () => {};`,
      "./state-paths.ts": `export const plainOpensciencePath = x => x;
        export const configRoot = () => "."; export const dataRoot = () => "."; export const workspaceRoot = () => ${directory};`,
      "./config.ts": 'export const readConfig = () => ({provider:{chatmock:{models:{test:{}}}}});',
      "./config-file.ts": "export const ownedSettings = () => ({}); export const writeMoneyPrinterConfig = ownedSettings;",
      "./credentials.ts": 'export const credentialFingerprint = () => "fixture"; export const googleMapsKeyValue = () => null; export const GOOGLE_MAPS_ENV = "FAKE_MAP_KEY";',
      "../agent-browser/provider.ts": 'export const chatmockApiKeyValue = () => "fixture";',
      "./bridge.ts": `
        let bridge;
        export const closeImagesBridge = () => { bridge = null; };
        export const currentImagesBridge = () => bridge;
        export const ensureImagesBridge = async () => bridge ??= {
          apiKey:"fixture", baseUrl:"http://127.0.0.1:1", close:closeImagesBridge,
        };
      `,
    };
    const output = path.join(root, "service.mjs");
    await build({
      entryPoints: [path.resolve(import.meta.dirname, "../src/lib", serviceId, "service.ts")],
      bundle: true, platform: "node", format: "esm", outfile: output,
      plugins: [{ name: "toolchain-fixture", setup(builder) {
        builder.onResolve({ filter: /^\./ }, args =>
          Object.hasOwn(fixture, args.path) ? {path:args.path, namespace:"fixture"} : undefined);
        builder.onLoad({filter:/.*/, namespace:"fixture"}, args => ({contents:fixture[args.path]}));
      }}],
    });
    const service = await import(pathToFileURL(output).href);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(service.ensureService({ model:"test", quality:"auto", upstreamUrl:"http://127.0.0.1:1" }),
        error => error.code === "ENOENT");
      assert.equal(service.currentService(), null);
    }
  });
}
