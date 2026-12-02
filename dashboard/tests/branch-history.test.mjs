import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  parseConversationBranchHistory,
  projectConversationBranchMessages,
  runtimeMessagesForBranch,
  selectConversationBranchHistory,
} from "../src/lib/conversations/branch-history.ts";

function row(id, clientMessageId, role, content, orderIndex, metadata = null) {
  return {
    id,
    conversation_id: 1,
    client_message_id: clientMessageId,
    role,
    surface: "dashboard_terminal",
    content,
    status: "complete",
    order_index: orderIndex,
    metadata,
    sources: null,
    token_usage: null,
    error: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:01.000Z",
  };
}

test("recreated and branched runtime histories retain the main chat and label inline exchanges", () => {
  const metadata = JSON.stringify({ textSelection: {
    id: "inline:1", mode: "inline", sourceMessageId: "msg_2", start: 0, end: 7, quote: "caching",
  } });
  const messages = [
    row(1, "main", "user", "Review the whole architecture, including storage and auth.", 0),
    row(2, "main", "assistant", "Architecture review with caching details.", 1),
    row(3, "aside", "user", "Why?", 2, metadata),
    row(4, "aside", "assistant", "A local caching explanation.", 3, metadata),
    row(5, "next", "user", "Continue the review.", 4),
  ];
  const history = runtimeMessagesForBranch(messages);
  assert.equal(history.length, messages.length);
  assert.equal(history[0].content, messages[0].content);
  assert.match(history[2].content, /^[[]Ask here: a side question about the highlighted excerpt "caching";/);
  assert.equal(history[3].content, "A local caching explanation.", "answers are not wrapped, or the model copies the wrapper");
  assert.equal(history[4].content, "Continue the review.");
  assert.equal(messages[2].content, "Why?", "model context must not modify saved message text");
});

test("nested regenerations keep the earliest visible identity through repeated rewinds", () => {
  const rows = [];
  let visible = [];
  for (let i = 0; i < 2500; i++) {
    const group = i % 23 === 0 ? "m" + (i % 83) : null;
    const role = i % 2 ? "assistant" : "user";
    const message = row(i, "m" + (i % 137), role, "", i, group ? JSON.stringify({ branchGroupId: group }) : null);
    if (role === "user" && group) {
      const start = visible.findIndex(m => m.client_message_id === group || JSON.parse(m.metadata)?.branchGroupId === group);
      if (start >= 0) visible = visible.slice(0, start);
    }
    visible.push(message);
    rows.push(message);
  }
  assert.deepEqual(projectConversationBranchMessages(rows), visible);
});

test("session restoration replaces regenerated siblings instead of displaying every retry", () => {
  const branchMetadata = JSON.stringify({ branchGroupId: "turn-2" });
  const attempts = [
    row(1, "turn-1", "user", "First question", 0),
    row(2, "turn-1", "assistant", "First answer", 1),
    row(3, "turn-2", "user", "Visualize this", 2),
    row(4, "turn-2", "assistant", "Interrupted", 3),
    row(5, "turn-2-retry-1", "user", "Visualize this", 4, branchMetadata),
    row(6, "turn-2-retry-1", "assistant", "Interrupted", 5, branchMetadata),
    row(7, "turn-2-retry-2", "user", "Visualize this", 6, branchMetadata),
    row(8, "turn-2-retry-2", "assistant", "Interrupted", 7, branchMetadata),
    row(9, "turn-2-retry-3", "user", "Visualize this", 8, branchMetadata),
    row(10, "turn-2-retry-3", "assistant", "Latest answer", 9, branchMetadata),
  ];

  assert.deepEqual(
    projectConversationBranchMessages(attempts).map((message) => message.id),
    [1, 2, 9, 10],
  );
});

test("messages sent after a regenerated branch remain on its active path", () => {
  const branchMetadata = JSON.stringify({ branchGroupId: "turn-2" });
  const attempts = [
    row(1, "turn-1", "user", "First question", 0),
    row(2, "turn-1", "assistant", "First answer", 1),
    row(3, "turn-2", "user", "Original prompt", 2),
    row(4, "turn-2", "assistant", "Original answer", 3),
    row(5, "turn-3", "user", "Old follow-up", 4),
    row(6, "turn-3", "assistant", "Old follow-up answer", 5),
    row(7, "turn-2-retry", "user", "Edited prompt", 6, branchMetadata),
    row(8, "turn-2-retry", "assistant", "Regenerated answer", 7, branchMetadata),
    row(9, "turn-4", "user", "New follow-up", 8),
    row(10, "turn-4", "assistant", "New follow-up answer", 9),
  ];

  assert.deepEqual(
    projectConversationBranchMessages(attempts).map((message) => message.id),
    [1, 2, 7, 8, 9, 10],
  );
});

test("the sessions endpoint restores only the projected active branch", () => {
  const sessionsRoute = readFileSync(
    new URL(
      "../src/app/api/hermes/sessions/route.ts",
      import.meta.url,
    ),
    "utf8",
  );

  // Presentation was extracted from the route into session-presentation.ts,
  // which the route imports. What has to stay true is that the transcript a
  // session hands back is branch-projected somewhere on that path -- the
  // projection itself is exercised behaviourally above -- so this asserts the
  // wiring at the module that now holds it rather than at the old location.
  const sessionPresentation = readFileSync(
    new URL("../src/lib/hermes/session-presentation.ts", import.meta.url),
    "utf8",
  );
  assert.match(sessionsRoute, /from "@\/lib\/hermes\/session-presentation\.ts"/);
  assert.match(
    sessionPresentation,
    /const conversationMessages = projectConversationBranchMessages\(\s*listConversationTranscript\(conversation\.id\),?\s*\);[\s\S]{0,100}conversationMessages\.map/,
  );
});

const canonical = [
  row(1, "turn-1", "user", "First question", 0),
  row(2, "turn-1", "assistant", "First answer", 1),
  row(3, "turn-2", "user", "Prompt being regenerated", 2),
  row(4, "turn-2", "assistant", "Stale MCP failure", 3),
  row(5, "turn-2-branch", "user", "Prompt being regenerated", 4),
  row(6, "turn-2-branch", "assistant", "New branch answer", 5),
];

test("branch history resolves canonical content only along the selected prefix", () => {
  const references = parseConversationBranchHistory([
    {
      role: "user",
      clientMessageId: "turn-1",
      content: "browser content is deliberately ignored",
    },
    { role: "assistant", messageId: "msg_2" },
  ]);
  assert.ok(references);

  const selected = selectConversationBranchHistory(canonical, references);
  assert.deepEqual(
    runtimeMessagesForBranch(selected),
    [
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
    ],
  );
  assert.doesNotMatch(
    runtimeMessagesForBranch(selected).map((message) => message.content).join("\n"),
    /Stale MCP failure|New branch answer/,
  );
});

test("stale or reordered branch references fail instead of leaking linear history", () => {
  assert.throws(
    () =>
      selectConversationBranchHistory(canonical, [
        { role: "assistant", clientMessageId: "turn-1" },
        { role: "user", clientMessageId: "turn-1" },
      ]),
    (error) => error?.code === "branch_history_stale",
  );
});

test("the client prepares a clean runtime before opening the regenerated stream", () => {
  const sessionHook = readFileSync(
    new URL(
      "../src/app/components/hermes/use-agent-session.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const branchEndpoint = sessionHook.indexOf("/branch-runtime");
  const eventStream = sessionHook.indexOf(
    "const streamPromise = streamEvents(",
    branchEndpoint,
  );
  assert.ok(branchEndpoint >= 0);
  assert.ok(eventStream > branchEndpoint);
  assert.match(sessionHook, /branchHistory,\s+branchContextId,/);
});

test("selecting an older visible branch also prepares its history for the next follow-up", () => {
  const sessionHook = readFileSync(
    new URL(
      "../src/app/components/hermes/use-agent-session.ts",
      import.meta.url,
    ),
    "utf8",
  );

  assert.match(
    sessionHook,
    /options\?\.historyOverride \?\? pendingHistoryOverrideRef\.current/,
  );
  assert.match(
    sessionHook,
    /pendingHistoryOverrideRef\.current = nextMessages;\s+setMessages\(nextMessages\)/,
  );
  assert.match(sessionHook, /setMessages: setMessagesExternal/);
});
