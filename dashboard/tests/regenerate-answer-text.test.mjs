// Regenerating an earlier answer is a plain model call with no pipeline after
// it. Live QA found the new version showing a raw ```breadboard-visual JSON
// spec, so the call asks for prose and drops any runtime block it gets back.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(pathToFileURL(path.resolve(import.meta.dirname, "../scripts/learn-worker-import-hook.mjs")));
const text = await import(pathToFileURL(path.resolve(import.meta.dirname, "../src/lib/conversations/regenerate-answer-text.ts")).href);

test("runtime blocks are dropped and ordinary code blocks kept", () => {
  const answer = [
    "Split each feature into 10 bins.",
    "",
    "```breadboard-visual",
    '{ "id": "line-to-grid", "type": "diagram", "props": { "panels": [] } }',
    "```",
    "",
    "In code:",
    "",
    "```python",
    "bins = 10 ** d",
    "```",
    "",
    "~~~breadboard-detached-visual",
    "payload",
    "~~~",
  ].join("\n");
  const cleaned = text.withoutRuntimeBlocks(answer);
  assert.doesNotMatch(cleaned, /breadboard-visual|"panels"|payload/);
  assert.match(cleaned, /```python\nbins = 10 \*\* d\n```/);
  assert.match(cleaned, /^Split each feature into 10 bins\.\n\nIn code:/);
});

test("an answer that is only a runtime block leaves nothing to save", () => {
  assert.equal(text.withoutRuntimeBlocks("```breadboard-visual\n{}\n```\n"), "");
});

test("the regenerate route asks for prose and cleans the reply", () => {
  const route = fs.readFileSync(path.resolve(import.meta.dirname, "../src/app/api/chat-regenerate/route.ts"), "utf8");
  assert.match(route, /\{ role: "system", content: REGENERATE_SYSTEM_PROMPT \}, \.\.\.messages/);
  assert.match(route, /withoutRuntimeBlocks\(raw\)/);
  assert.match(text.REGENERATE_SYSTEM_PROMPT, /breadboard-visual/);
});
