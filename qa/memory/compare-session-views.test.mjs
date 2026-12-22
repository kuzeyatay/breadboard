import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compareSessionViews } from "./compare-session-views.mjs";

const sharp = createRequire(new URL("../../dashboard/package.json", import.meta.url))("sharp");

// Six-pixel buffers are sufficient for checking channel and coordinate math.
// These are temporary unit-test inputs and do not represent any UI.
test("window comparison validates the pair, capture identities and all four channels", async t => {
  const root = mkdtempSync(join(tmpdir(), "bb-frame-check-"));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  const files = [];
  const plain = Buffer.alloc(24, 255);
  const encode = bytes => sharp(bytes, {raw: {width: 3, height: 2, channels: 4}}).png().toBuffer();
  const png = await encode(plain);
  function put(dir, name, bytes) {
    const file = name + ".png";
    writeFileSync(join(dir, file), bytes);
    return { file, size: { width: 3, height: 2 }, scale: 1, contentSize: [3, 2],
      sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  for (const id of ["a", "b"]) {
    const dir = join(root, id);
    mkdirSync(dir);
    const data = {
      workload: "packaged-views-v1", tabs: 8, runId: id, build: id.repeat(64), complete: true, profile: { chats: 100 },
      machine: { switches: {dev: false, managed: true}, display: {gpu: "enabled"} },
      views: {
        home: { theme: "dark", fonts: 5, width: 3, height: 2, reducedMotion: true },
        pixels: Array.from({length: 20}, (_, i) => ({pixelMs: i + 1, clickMs:i + 2, outgoing:0, other:0})),
        frames: ["garden", "terminal", "terminal-motion", "pdf", "split-sites", "terminal-return"]
          .map(name => put(dir, name, png)),
      },
    };
    const file = join(dir, "views.json");
    writeFileSync(file, JSON.stringify(data));
    files.push({dir, file, data});
  }
  const [a, b] = files;
  const trial = (change, aa = false) => {
    const candidate = structuredClone(b.data);
    change(candidate);
    writeFileSync(b.file, JSON.stringify(candidate));
    return compareSessionViews(a.file, b.file, aa);
  };
  const identical = await trial(r => { r.build = a.data.build; }, true);
  assert.equal(identical.needsReview, false);
  assert.equal(identical.before.pixelP95Ms, 19);
  assert((await trial(r => { r.views.pixels[0].other = 1; })).needsReview);
  await assert.rejects(trial(r => { r.views.frames[1].scale = 1.25; }), /scale/);
  await assert.rejects(trial(r => { r.views.home.theme = "light"; }), /theme/);
  await assert.rejects(trial(r => { r.workload = "component"; }), /packaged/);
  await assert.rejects(trial(r => { r.complete = false; }));
  await assert.rejects(trial(r => { r.build = a.data.build; }), /--aa/);
  await assert.rejects(trial(r => { r.views.frames[1].file = "other.png"; }));
  const altered = Buffer.from(plain);
  altered[4] = 252;
  altered[23] = 254;
  const modified = put(b.dir, "terminal", await encode(altered));
  await assert.rejects(trial(() => {}), /Capture changed/);
  const mismatch = await trial(r => { r.views.frames[1] = modified; });
  assert.equal(mismatch.needsReview, true);
  assert.deepEqual(mismatch.frames[1], { file:"terminal.png", width:3, height:2, changedPixels:2,
    maxChannelDelta:3, bounds:{ left:1, top:0, right:2, bottom:1 } });
  assert.equal(mismatch.frames[0].bounds, null);
  for (const { file, data } of files) {
    data.workload = "repo-views-v1";
    data.machine.switches.dev = true;
    if (file === b.file) data.views.frames[1] = modified;
    writeFileSync(file, JSON.stringify(data));
  }
  await assert.rejects(compareSessionViews(a.file, b.file), /packaged/);
  const repo = await compareSessionViews(a.file, b.file, false, "repo");
  assert.equal(repo.workload, "repo-views-v1");
  assert.equal(repo.frames[1].changedPixels, 2);
  b.data.workload = "packaged-views-v1";
  writeFileSync(b.file, JSON.stringify(b.data));
  await assert.rejects(compareSessionViews(a.file, b.file, false, "repo"), /repo/);
});
