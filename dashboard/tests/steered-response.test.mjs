import assert from "node:assert/strict";
import test from "node:test";

import {
  indexCourseCorrections,
  unansweredPrompt,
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

const prompt = { role: "user", clientMessageId: "turn", content: "Check my notes" };
const assistant = { role: "assistant", clientMessageId: "turn", content: "", pending: true };
const correction = {
  role: "user", clientMessageId: "steer:one", content: "Also check the slides",
  courseCorrectionTargetClientMessageId: "turn", courseCorrectionNoteIndex: 2,
};

test("a trailing steer or clarification cannot start a second Thinking row", () => {
  for (const tail of [
    correction,
    { role: "user", content: "legacy unmarked correction" },
    { role: "user", clientMessageId: "clarify:1", content: "yes" },
    { role: "user", textSelection: { mode: "inline" }, content: "inline" },
  ]) {
    assert.equal(unansweredPrompt([prompt, assistant, tail]), undefined);
  }
  assert.equal(unansweredPrompt([prompt, correction]), prompt);
  const next = { ...prompt, clientMessageId: "next" };
  assert.equal(unansweredPrompt([prompt, assistant, correction, next]), next);
});

test("a correction before or after its answer has exactly one owner even during poll reconciliation", () => {
  for (const rows of [[prompt, assistant, correction], [prompt, correction, assistant],
    [prompt, correction, assistant, { ...correction }]]) {
    const { byAssistantIndex, hiddenMessageIndices } = indexCourseCorrections(rows, [
      { id: correction.clientMessageId, content: correction.content, offset: 0, pending: true },
    ]);
    assert.deepEqual(rows.filter((_, i) => !hiddenMessageIndices.has(i)), [prompt, assistant]);
    assert.deepEqual([...byAssistantIndex.keys()], [rows.indexOf(assistant)]);
    const items = byAssistantIndex.get(rows.indexOf(assistant));
    assert.equal(items.length, 1);
    assert.equal(items[0].noteIndex, 2);
    assert.equal(items[0].content, correction.content);
  }
});

test("a targeted correction skips inline rows and never steals an unrelated answer", () => {
  const other = { ...assistant, clientMessageId: "another" };
  const inline = { ...other, textSelection: { mode: "inline" } };
  const { byAssistantIndex } = indexCourseCorrections([prompt, assistant, inline, correction, other]);
  assert.deepEqual([...byAssistantIndex.keys()], [1]);
  assert.equal(indexCourseCorrections([other, correction]).hiddenMessageIndices.size, 0);
  assert.equal(indexCourseCorrections([assistant, { ...correction, courseCorrectionTargetClientMessageId: undefined }, other]).byAssistantIndex.size, 1);
});

test("the saved steer settles one bubble without dropping local file previews or a quote", () => {
  const attachment = { type: "document", name: "notes.pdf", format: "pdf", blobId: "doc_" + "a".repeat(32) };
  const draft = {
    ...correction, courseCorrectionPending: true, clientMessageId: undefined, clientRequestId: "one", courseCorrection: true,
    attachments: [attachment], textSelection: { quote: "Original question", mode: "chat" },
    courseCorrectionNoteIndex: 1,
  };
  const saved = { ...correction, attachmentNames: ["notes.pdf"] };
  for (const messages of [[prompt, draft, assistant, saved], [prompt, saved, assistant, draft]]) {
    const corrections = indexCourseCorrections(messages).byAssistantIndex.get(2);
    assert.equal(corrections.length, 1);
    assert.equal(corrections[0].pending, undefined);
    assert.equal(corrections[0].noteIndex, 2);
    assert.deepEqual(corrections[0].attachments, [attachment]);
    assert.deepEqual(corrections[0].attachmentNames, ["notes.pdf"]);
    assert.equal(corrections[0].textSelection.quote, "Original question");
  }
  const queued = { id: correction.clientMessageId, offset: 0, pending: true, content: draft.content, attachments: [attachment] };
  const fromPoll = indexCourseCorrections([prompt, assistant, saved], [Object.freeze(queued)]).byAssistantIndex.get(1);
  assert.equal(fromPoll.length, 1);
  assert.equal(fromPoll[0].pending, undefined);
  assert.deepEqual(fromPoll[0].attachments, [attachment]);
});
