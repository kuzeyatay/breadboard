// The Terminal and the Garden chat finish a turn by the same rules
// (lib/generative-ui/turn-flow.ts): a saved answer ends the live turn even
// while the surface's run state lags, and a companion still on its way keeps
// the thinking row live instead of the row showing "Thought" first.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(pathToFileURL(path.resolve(import.meta.dirname, "../scripts/learn-worker-import-hook.mjs")));
const flow = await import(pathToFileURL(path.resolve(import.meta.dirname, "../src/lib/generative-ui/turn-flow.ts")).href);
const source = (file) => fs.readFileSync(path.resolve(import.meta.dirname, "../src", file), "utf8");

const saved = { responseCompletedAt: "2026-11-29T10:00:00.000Z" };

test("a saved answer is done even while the run state still says running", () => {
  assert.equal(flow.turnAnswerDone(saved, true), true);
  assert.equal(flow.turnAnswerDone({ pending: true }, true), false);
  assert.equal(flow.turnAnswerDone({ pending: false }, false), true);
  assert.equal(flow.turnAnswerDone(saved, false, true), false, "a delegated worker holds the turn open");
  assert.equal(flow.turnAnswerDone(undefined, false), false);
});

test("a companion on its way keeps the row live; a settled or unknown one does not", () => {
  const at = saved.responseCompletedAt;
  assert.equal(flow.interactiveAnswerActivity({ status: "routing" }, true, at)?.label, "Thinking");
  assert.equal(flow.interactiveAnswerActivity({ status: "waiting", kind: "view" }, true, at)?.label, "Building an interactive view");
  assert.equal(flow.interactiveAnswerActivity({ status: "generating", kind: "gadget" }, true, at)?.label, "Building a gadget");
  assert.equal(flow.interactiveAnswerActivity({ status: "generating", kind: "view" }, false, at), null, "not before the answer is in");
  for (const status of ["ready", "none", "failed", "unknown"]) {
    assert.equal(flow.interactiveAnswerActivity({ status }, true, at), null, status);
  }
});

test("both chat surfaces use the shared turn flow, not their own copies", () => {
  const terminal = source("app/components/hermes/agent-runtime-panel.tsx");
  const garden = source("app/gardens/[clusterSlug]/workspace-client.tsx");
  for (const [name, file] of [["Terminal", terminal], ["Garden", garden]]) {
    assert.match(file, /useTurnCompanion\(/, `${name} uses useTurnCompanion`);
    assert.doesNotMatch(file, /useInteractiveAnswer\(/, `${name} has no private companion wiring`);
    assert.match(file, /!answerSaved\((message|msg)\)/, `${name} ends inline notes once the answer is saved`);
    assert.match(file, /companionBuilding\)? && (index|i) === lastAssistantIndex/, `${name} holds the action row while a companion builds`);
    assert.match(file, /answerDone=\{newestAnswerDone\}/, `${name} shows the companion placeholder`);
  }
  // Held while the router is still choosing too: live QA saw the action row
  // flash in under "Thinking" and vanish when the view started building.
  assert.match(source("app/components/hermes/interactive-answer-watcher.tsx"), /building: Boolean\(activity\) \}/);
});

test("a companion that was not announced does not hold the thinking row open", () => {
  const at = "2026-11-30T10:00:00.000Z";
  // Being made without a kind: it may be withheld, so nothing is said to be coming.
  assert.equal(flow.interactiveAnswerActivity({ status: "generating" }, true, at), null);
  assert.equal(flow.interactiveAnswerActivity({ status: "waiting" }, true, at), null);
  assert.equal(flow.interactiveAnswerActivity({ status: "generating", kind: "view" }, true, at)?.label, "Building an interactive view");
});

test("a view that may still be withheld keeps the status line working and shows no card", async () => {
  const { interactiveAnswerActivity } = await import("../src/lib/generative-ui/turn-flow.ts");
  const building = { status: "generating", kind: "view", quiet: true };
  // The answer is in, the view is not: the row says so instead of collapsing to "Thought".
  assert.equal(interactiveAnswerActivity(building, true, "2026-12-01T07:00:00.000Z")?.label, "Building an interactive view");
  // Withheld or shown, the row is released.
  assert.equal(interactiveAnswerActivity({ status: "none" }, true, undefined), null);
  assert.equal(interactiveAnswerActivity({ status: "ready", kind: "view" }, true, undefined), null);
  // The card itself is decided by the watcher: it reads the same flag.
  const watcher = (await import("node:fs")).readFileSync(new URL("../src/app/components/hermes/interactive-answer-watcher.tsx", import.meta.url), "utf8");
  assert.match(watcher, /!snapshot\.quiet &&/);
});
