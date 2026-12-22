// Compare paired desktop window captures, never a component or a guest
// screenshot. This reports differences, it does not certify visual parity.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sharp = createRequire(new URL("../../dashboard/package.json", import.meta.url))("sharp");
const names = ["garden", "terminal", "terminal-motion", "pdf", "split-sites", "terminal-return"];
const finite = value => Number.isFinite(value) && value >= 0;

function ready(run, source) {
  assert(source === "packaged" || source === "repo");
  assert.equal(run.workload, source + "-views-v1", "Expected a " + source + " window run");
  assert(run.complete === true && run.runId && [8, 26].includes(run.tabs));
  assert.match(run.build, /^[a-f0-9]{64}$/);
  assert(run.machine.switches.dev === (source === "repo") && run.machine.switches.managed === true);
  assert.equal(run.machine.display.gpu, "enabled");
  assert(run.views.home.fonts > 0 && run.views.home.width > 0 && run.views.home.height > 0);
  assert.deepEqual(run.views.frames.map(v => v.file), names.map(n => n + ".png"));
  const pixels = run.views.pixels;
  assert.equal(pixels.length, 20, "Missing Garden returns");
  assert(pixels.every(r => [r.pixelMs, r.clickMs, r.outgoing, r.other].every(finite)));
  const p95 = name => pixels.map(p => p[name]).sort((a, b) => a - b)[18];
  return { pixelP95Ms: p95("pixelMs"), clickThroughP95Ms: p95("clickMs"),
    outgoing: pixels.reduce((s, p) => s + p.outgoing, 0), unexpected: pixels.reduce((s, p) => s + p.other, 0) };
}

async function decode(frame, directory) {
  const png = readFileSync(join(directory, frame.file));
  assert.equal(createHash("sha256").update(png).digest("hex"), frame.sha256, "Capture changed: " + frame.file);
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 4);
  return { data, width: info.width, height: info.height };
}

async function compareFrame(a, b, firstDir, secondDir) {
  for (const key of ["size", "contentSize", "scale"]) assert.deepEqual(a[key], b[key], a.file + " " + key);
  assert(a.size.width > 0 && a.size.height > 0 && a.scale > 0 && a.contentSize.every(n => n > 0));
  const first = await decode(a, firstDir);
  const second = await decode(b, secondDir);
  const { width, height } = first;
  assert(width === second.width && height === second.height, "Different raster dimensions for " + a.file);
  let count = 0, maxDelta = 0, left = width, top = height, right = 0, bottom = 0;
  for (let i = 0; i < first.data.length; i += 4) {
    let delta = 0;
    for (let c = i; c < i + 4; c++) delta = Math.max(delta, Math.abs(first.data[c] - second.data[c]));
    if (!delta) continue;
    const x = (i / 4) % width, y = Math.floor(i / 4 / width);
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
    maxDelta = Math.max(maxDelta, delta);
    count++;
  }
  return { file: a.file, width, height, changedPixels: count, maxChannelDelta: maxDelta,
    bounds: count ? { left, top, right, bottom } : null };
}

export async function compareSessionViews(first, second, aa = false, source = "packaged") {
  const [a, b] = [first, second].map(file => JSON.parse(readFileSync(file, "utf8")));
  const before = ready(a, source), after = ready(b, source);
  assert.notEqual(a.runId, b.runId, "Same run");
  assert.equal(a.build === b.build, aa, "Use --aa only for an unchanged build");
  for (const key of ["tabs", "profile", "machine"]) assert.deepEqual(a[key], b[key], key);
  assert.deepEqual(a.views.home, b.views.home, "Different theme, fonts, motion or viewport");
  const frames = [];
  for (const i of names.keys()) {
    frames.push(await compareFrame(a.views.frames[i], b.views.frames[i], dirname(first), dirname(second)));
  }
  return { workload: a.workload, aa, tabs: a.tabs, baselineBuild: a.build, candidateBuild: b.build, home: a.views.home,
    frames, before, after, needsReview: frames.some(f => f.changedPixels > 0) ||
      [before, after].some(p => p.unexpected || p.outgoing),
    scope: "Live frames only. Review timing, animation, changing data and all flagged regions against repeated controls." };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  const source = files[0] === "--repo" ? "repo" : "packaged";
  if (source === "repo") files.shift();
  const aa = files[0] === "--aa";
  if (aa) files.shift();
  assert.equal(files.length, 2, "Pass [--repo] [--aa] earlier/views.json candidate/views.json");
  const result = await compareSessionViews(files[0], files[1], aa, source);
  console.log(JSON.stringify(result, null, 2));
  if (result.needsReview) process.exitCode = 1;
}
