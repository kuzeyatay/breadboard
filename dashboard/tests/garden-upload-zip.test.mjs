import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const root = path.resolve(import.meta.dirname, "..");
const bundle = await build({
  absWorkingDir: root,
  stdin: { resolveDir: root, contents: `
    export * from "./src/app/components/vlm-parse-option";
    export {default as GardenFileKnowledge} from "./src/app/garden/garden-file-knowledge";
    export {gardenFileCapabilities} from "./src/lib/garden-files/types";
    export * from "./src/lib/garden-upload-store";
  ` },
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", external: ["react"],
  outfile: "garden-upload-zip-fixture.js",
});
const mod = { exports: {} };
const script = bundle.outputFiles.find(file => file.path.endsWith(".js"));
new Function("require", "module", "exports", script.text)(createRequire(import.meta.url), mod, mod.exports);
const {
  GardenFileKnowledge, gardenFileCapabilities, VlmParseOption, HANDWRITING_FILE_RE, VLM_PARSE_FILE_RE,
  startGardenUploadTask, subscribeGardenUploads, gardenUploadTasksSnapshot,
} = mod.exports;

test("ZIPs offer both OCR choices and explain which entries need OCR", () => {
  for (const filter of [VLM_PARSE_FILE_RE, HANDWRITING_FILE_RE]) {
    assert.ok(filter.test("lectures.ZIP"));
    assert.ok(filter.test("scan.pdf"));
    assert.ok(!filter.test("lectures.zip.txt"));
    assert.ok(!filter.test("slides.pptx"));
  }
  const render = (available) => renderToStaticMarkup(createElement(VlmParseOption, {
    checked: true, onChange() {}, disabled: false, loading: false, includesZip: true,
    status: { available, enabled: available },
  }));
  assert.match(render(true), /PDFs and PPTX slides inside ZIPs/);
  assert.match(render(true), /checked=""/);
  assert.match(render(false), /disabled=""/);
});

test("Add to knowledge explains ZIP sharing and leaves OCR opt-in", () => {
  const render = name => renderToStaticMarkup(createElement(GardenFileKnowledge, {
    file: { name, capabilities: gardenFileCapabilities(name), visibility: "private" }, onClose() {},
  }));
  assert.equal(gardenFileCapabilities("Course.ZIP").canIndex, true);
  const panel = render("Course.ZIP");
  assert.match(panel, /follows this garden’s sharing settings/);
  assert.match(panel, /download the entire ZIP, including files Garden skips/);
  assert.match(panel, /Parse using VLM/);
  assert.match(panel, /Handwriting \/ model OCR/);
  assert.match(panel, /generate a learning map/);
  assert.doesNotMatch(panel, /checked=""/);
  assert.doesNotMatch(render("notes.md"), /ZIP import options/);
});

test("the Garden queue sends one ZIP with its chosen reader and leaves other files alone", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    requests.push([url, body.get("file").name, body.get("parseWithVlm"), body.get("isHandwriting"), body.get("generateMap")]);
    return new Response('data: {"type":"result","success":true}\n\ndata: [DONE]\n\n');
  });
  for (const [parseWithVlm, handwriting] of [[false, false], [true, true], [false, true]]) {
    const id = startGardenUploadTask({
      clusterSlug: "courses",
      files: [new File(["archive"], "Course.ZIP"), new File(["slides"], "Lecture.pptx")],
      options: { label: "", generateMap: false, parseWithVlm, handwriting },
    });
    await new Promise(resolve => {
      const unsubscribe = subscribeGardenUploads(() => {
        if (gardenUploadTasksSnapshot().find(task => task.id === id)?.state === "done") {
          unsubscribe();
          resolve();
        }
      });
    });
  }
  const slides = ["/api/ingest", "Lecture.pptx", "false", "false", "false"];
  assert.deepEqual(requests, [
    ["/api/ingest", "Course.ZIP", "false", "false", "false"], slides,
    ["/api/ingest", "Course.ZIP", "true", "false", "false"], slides,
    ["/api/ingest", "Course.ZIP", "false", "true", "true"], slides,
  ]);
});
