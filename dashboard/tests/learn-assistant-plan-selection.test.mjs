import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

// Learn left the Quartz assistant on 2026-08-31; the Garden workspace is now its
// only launcher, so the explicit-selection promise is checked there.
const workspaceSource = fs.readFileSync(
  new URL("../src/app/gardens/[clusterSlug]/workspace-client.tsx", import.meta.url),
  "utf8",
);

test("Learn planning always sends an explicit teaching-source and syllabus selection", () => {
  const start = workspaceSource.indexOf("/learn/${endpoint}`");
  assert.ok(start >= 0, "expected the Learn action request");
  const request = workspaceSource.slice(start, start + 1_500);
  // A missing field would fall back to the server's all-documents/no-syllabus default.
  assert.match(
    request,
    /includedSourceIds: \([\s\S]*?\)\.filter\(\(sourceSlug\) => sourceSlug !== learnSyllabusSlug\),/,
  );
  assert.match(request, /syllabusSourceId: learnSyllabusSlug,/);
});

test("the Quartz assistant no longer starts Learn runs", () => {
  const assistant = fs.readFileSync(
    new URL("../src/app/garden/garden-assistant.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(assistant, /\/learn\/(?:plan|generate|confirm)/);
});
