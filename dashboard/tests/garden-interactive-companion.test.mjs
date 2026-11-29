import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const workspace = fs.readFileSync(
  new URL("../src/app/gardens/[clusterSlug]/workspace-client.tsx", import.meta.url),
  "utf8",
);
const transcript = workspace.slice(
  workspace.indexOf("const ChatTranscript = memo(function ChatTranscript("),
  workspace.indexOf("const ChatTranscript = memo(function ChatTranscript(") + 120_000,
);

// The Garden workspace draws its own transcript, not the Terminal panel. Without
// this wiring a view or gadget built after the answer only showed up once the
// chat was reopened, and the thinking row settled on "Thought" meanwhile.
test("the Garden transcript follows the newest answer's companion live", () => {
  // Through the hook the Terminal uses too, so both surfaces end a turn and
  // follow its companion by the same rules.
  assert.match(transcript, /useTurnCompanion\(\{\s*conversationPublicId: chatSessionId \? String\(chatSessionId\) : null,\s*newestAssistant,/);
});

test("its progress continues the thinking row instead of a separate line", () => {
  assert.match(transcript, /interactiveActivity \? \[\.\.\.activities, interactiveActivity\] : activities/);
});

test("the companion appears under the newest answer once ready, unless already saved there", () => {
  assert.match(
    transcript,
    /i === lastAssistantIndex && msg\.clientMessageId \? \(\s*<InteractiveAnswerContent[\s\S]{0,200}existingResourceIds=\{\(msg\.uiResources \?\? \[\]\)\.map\(\(resource\) => resource\.id\)\}/,
  );
});
