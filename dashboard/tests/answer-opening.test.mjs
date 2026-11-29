import assert from "node:assert/strict";
import test from "node:test";
import { tidyAnswerOpening } from "../src/lib/conversations/answer-opening.ts";

test("a note the user asked for starts with the note, not a stage direction", () => {
  assert.equal(
    tidyAnswerOpening("I'd write: OR and XOR each have four possible input pairs."),
    "OR and XOR each have four possible input pairs.",
  );
  assert.equal(
    tidyAnswerOpening("I’d write it like this in your notebook:\n\n### Four binary inputs, one scoring plane\n\nOR and XOR each take four possible pairs."),
    "OR and XOR each take four possible pairs.",
  );
  assert.equal(
    tidyAnswerOpening("You could write this in your notebook:\n\n> **Margin:** the distance to the closest example."),
    "> **Margin:** the distance to the closest example.",
  );
  assert.equal(tidyAnswerOpening("I'd write: the bias shifts the line."), "The bias shifts the line.");
});

test("bold is left exactly as written", () => {
  for (const text of [
    "**In EM1, yes: the spatial inputs specify a position where you want the scalar value.** More precisely, the input is a point.",
    "The weight vector **w** is perpendicular to the boundary.",
    "**Yes.** The bias moves the boundary.",
  ]) assert.equal(tidyAnswerOpening(text), text);
});

test("a lone heading on a short answer is dropped; a requested document keeps its structure", () => {
  assert.equal(
    tidyAnswerOpening("# Charge flow, conservation, and resistance\n\nAn electric current begins with moving charge."),
    "An electric current begins with moving charge.",
  );
  const document = "# Plan\n\nIntro.\n\n## Step one\n\nDo this.\n\n## Step two\n\nDo that.";
  assert.equal(tidyAnswerOpening(document), document);
  const long = `# Lesson\n\n${"word ".repeat(400)}`;
  assert.equal(tidyAnswerOpening(long), long);
});

test("answers that open with code, a table or markup, and empty answers, are untouched", () => {
  for (const text of ["```js\nconst a = 1;\n```", "| a | b |\n|---|---|\n| 1 | 2 |", "<svg></svg>", "", "The bias shifts the line."]) {
    assert.equal(tidyAnswerOpening(text), text);
  }
  // Midway text is never rewritten.
  const middle = "The rule is simple.\n\n**This whole later sentence is bold and stays that way.**";
  assert.equal(tidyAnswerOpening(middle), middle);
});
