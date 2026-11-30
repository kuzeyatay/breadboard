// A turn never waits on the cross-Garden bridge for longer than its fixed time.
// On 2026-11-30 the bridge held two turns for 32 and 39 seconds before the
// answering model was called; the reader saw only "Thought" and stopped one.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

register(pathToFileURL(path.join(import.meta.dirname, "..", "scripts", "learn-worker-import-hook.mjs")));
const { withinTime, GARDEN_BRIDGE_WAIT_MS } = await import("../src/lib/hermes/terminal-garden-grounding.ts");

test("a slow bridge is left out instead of holding the turn", async () => {
  assert.ok(GARDEN_BRIDGE_WAIT_MS <= 10_000, "the wait is at most ten seconds");
  const empty = { context: "", candidates: [] };
  // A bridge that would take 39 seconds, against a 60 ms limit standing in for the real one.
  let finished = false;
  const slow = new Promise((resolve) => setTimeout(() => { finished = true; resolve({ context: "late", candidates: [1] }); }, 400));
  const started = performance.now();
  const result = await withinTime(slow, 60, empty);
  const waited = performance.now() - started;
  assert.equal(result, empty);
  assert.ok(waited < 250, `the turn went on after the limit (${Math.round(waited)} ms)`);
  assert.equal(finished, false, "the turn did not wait for the bridge to finish");

  // A bridge that answers in time is used, and nothing is left ticking.
  const fast = { context: "Pages that may connect", candidates: [{ title: "Hyperplanes" }] };
  assert.equal(await withinTime(Promise.resolve(fast), 60, empty), fast);
  await slow;
});
