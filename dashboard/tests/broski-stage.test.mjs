// Broski stands in for the thinking orb: its stage must track the orb's
// stage for the same status line, a finished turn gets one feeling that
// matches the answer, and what you type can set his mood.
import assert from "node:assert/strict";
import test from "node:test";

import {
  BROSKI_FEELINGS,
  STAGE_GESTURES,
  broskiFeelingForPrompt,
  broskiFeelingInAnswer,
  broskiReactionFor,
  broskiStageFor,
} from "../src/app/components/effects/broski/broski-stage.ts";
import { orbStateForLabel } from "../src/app/components/effects/orb-state.ts";

test("Broski acts out the same stage the orb would show", () => {
  for (const label of ["Thinking", "Searching the web", "Planning research", "Writing the answer", "Building a web page", "Connecting to Hermes", undefined]) {
    assert.equal(broskiStageFor(label, true), orbStateForLabel(label), String(label));
  }
  assert.equal(broskiStageFor("Planning research", true), "solving");
  assert.equal(broskiStageFor("Waiting for permission", true), "waiting");
  assert.equal(broskiStageFor("Waiting for your answer", true), "waiting");
  assert.equal(broskiStageFor("Searching the web", false), "idle");
  // Every stage either has clips to play or is the idle cursor-follow stage.
  for (const [stage, gestures] of Object.entries(STAGE_GESTURES)) {
    assert.equal(gestures.length === 0, stage === "idle", stage);
  }
});

test("a finished answer gets a feeling that matches its tone", () => {
  assert.equal(broskiReactionFor("anything", true), "sad");
  assert.equal(broskiReactionFor("", false), "confused");
  assert.equal(broskiReactionFor("Sorry, I couldn't open that file.", false), "sad");
  assert.equal(broskiReactionFor("Which of these do you want?", false), "tilt");
  assert.equal(broskiReactionFor("Done — the tests pass!", false), "excited");
  assert.equal(broskiReactionFor("Done. The tests pass.", false), "proud");
  assert.equal(broskiReactionFor("Haha, that one is a classic joke.", false), "laugh");
  assert.equal(broskiReactionFor("Wow, that is a huge speedup.", false), "amazed");
  assert.equal(broskiReactionFor("Here it is:\n```js\nx()\n```\nCall it once.", false), "nod");
  for (const feeling of BROSKI_FEELINGS) assert.ok(typeof feeling === "string");
});

test("what you type sets his mood", () => {
  assert.equal(broskiFeelingForPrompt("thank you so much"), "joy");
  assert.equal(broskiFeelingForPrompt("lol that's funny"), "giggle");
  assert.equal(broskiFeelingForPrompt("wtf it's broken again"), "nervous");
  assert.equal(broskiFeelingForPrompt("there's a bug in the parser"), "skeptical");
  assert.equal(broskiFeelingForPrompt("wow nice"), "excited");
  assert.equal(broskiFeelingForPrompt("why does this happen"), "confused");
  assert.equal(broskiFeelingForPrompt("rename the file"), null);
  assert.equal(broskiFeelingForPrompt("   "), null);
});

test("words in a streaming answer set his feeling, the latest word winning", () => {
  assert.equal(broskiFeelingInAnswer("I tried the build but it failed "), "sad");
  assert.equal(broskiFeelingInAnswer("There was an error in step two "), "sad");
  assert.equal(broskiFeelingInAnswer("Warning: this deletes the folder "), "nervous");
  assert.equal(broskiFeelingInAnswer("Wow, that is fast "), "amazed");
  assert.equal(broskiFeelingInAnswer("haha good one "), "laugh");
  assert.equal(broskiFeelingInAnswer("I'm not sure which you mean "), "confused");
  assert.equal(broskiFeelingInAnswer("It failed at first, but now it works "), "excited");
  assert.equal(broskiFeelingInAnswer("Here is the summary of the file "), null);
  assert.ok(!BROSKI_FEELINGS.includes("angry"));
});
