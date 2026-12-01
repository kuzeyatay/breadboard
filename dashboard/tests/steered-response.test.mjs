import assert from "node:assert/strict";
import test from "node:test";

import {
  interleaveProgressNotes,
  isClarificationAnswerMessage,
} from "../src/lib/steered-response.ts";

test("answers to assistant clarification questions are not new chat turns", () => {
  assert.equal(
    isClarificationAnswerMessage({
      clientMessageId: "clarify:request-1",
    }),
    true,
  );
  assert.equal(
    isClarificationAnswerMessage({
      clientMessageId: "legacy-message-id",
      clarificationAnswer: true,
    }),
    true,
  );
  assert.equal(
    isClarificationAnswerMessage({ clientMessageId: "steer:request-1" }),
    false,
  );
});

test("a steer sent while a draft streams follows that draft once it is sealed as a note", () => {
  // The client counts the draft on screen as the note before the steer.
  const steer = { id: "steer", content: "are you sure?", offset: 0, noteIndex: 2 };
  const before = interleaveProgressNotes(["Reading the folder"], [steer], "");
  assert.deepEqual(before.timeline.map((item) => item.kind), ["note", "correction"]);
  const sealed = interleaveProgressNotes(["Reading the folder", "It only has drafts"], [steer], "");
  assert.deepEqual(sealed.timeline.map((item) => item.kind), ["note", "note", "correction"]);
  assert.deepEqual(sealed.leading, []);
});
