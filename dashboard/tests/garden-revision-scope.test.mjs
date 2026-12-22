import assert from "node:assert/strict";
import test from "node:test";
import { unexpectedGardenCut } from "../src/lib/garden-revision-scope.ts";
import { applyGardenRevision, createGardenRevision } from "../src/lib/garden-revision.ts";

const original = Array.from({length: 25}, (_,i) =>
  `## Case ${i + 1}\nThe reading at the first stop still includes the empty basket. ${"Subtract the basket's own weight to find the weight of the fruit. ".repeat(5)}\n\n$$\nx_${i} = a_${i} - b\n$$\n`
).join("\n");
const summary = "Subtract the basket's weight.";
const shortened = applyGardenRevision(original, createGardenRevision(original, summary));

test("the complete result of a patch cannot turn an ordinary rewrite into a silent deletion", () => {
  for (const q of [
    "Turn the current chapter into a self-contained essay with good transitions.",
    "Reorder the worked examples so the explanations follow each other.",
    "Please don't summarize, even if it would otherwise be shorter.",
    "Rewrite without removing any details.",
    "Fix the opening which currently reads “shorten this to one paragraph”.",
    "Add a summary at the end.", "Revise this.\n\nSummarize in one paragraph.",
    "Remove the word ‘all’ from the conclusion.",
    "Keep all the content, make the introduction shorter.",
    "Shorten this introduction to 80 words.",
    "Summarize the last section in 200 words.",
    "Delete all occurrences of the word yellow.",
    "Replace the entire first paragraph with my version.",
    "Turn the last section into an outline.",
    "Rewrite the example in two paragraphs.",
    "Fix this quote ‘shorten the page to 25 words’ in the introduction.",
  ]) assert.match(unexpectedGardenCut(q, original, shortened), /Nothing was saved.*targeted edits.*reviewOnly/, q);
  assert.match(unexpectedGardenCut("Reorganize the chapter.", original, summary + " ".repeat(original.length)), /Nothing was saved/);
  const proseOnly = original.replace(/\$\$[^$]+\$\$/g,"").slice(0, original.length * .65);
  assert.match(unexpectedGardenCut("Improve the flow.", original, proseOnly), /blocks/);
});

test("an explicit shorter deliverable, a local change and a reordering retain direct editing", () => {
  for (const q of ["Shorten this chapter.", "Condense the page.", "Turn this into an outline.",
    "Summarize for a new reader.", "Replace the entire body with this.", "Make the document shorter.",
    "Rewrite in 200 words.", "Reduce it to one paragraph.", "Clear the page.",
    "Rewrite the chapter with 250 words.", "Cut this down to three sentences.",
    "Can you condense the whole essay for the opening session?"]) {
    assert.equal(unexpectedGardenCut(q, original, shortened), undefined, q);
  }
  for (const updated of [original.slice(500), original.split("\n").reverse().join("\n"),
    original.replace("empty basket", "empty container"), original + summary]) {
    assert.equal(unexpectedGardenCut("Rewrite the explanation.", original, updated), undefined);
  }
  assert.equal(unexpectedGardenCut("Edit this", "Short text", "Hi"), undefined);
});
