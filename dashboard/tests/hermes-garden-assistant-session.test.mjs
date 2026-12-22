import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative) => fs.readFileSync(path.join(repoRoot, relative), "utf8");

const assistant = read("dashboard/src/app/garden/garden-assistant.tsx");
const adapter = read("dashboard/src/lib/hermes/garden-chat-adapter.ts");
const chatSessionsRoute = read("dashboard/src/app/api/chat-sessions/route.ts");
const legacyActivity = read(
  "dashboard/src/app/components/hermes/use-legacy-agent-activity.ts",
);

/* ------------------------------------------------------------------ */
/* Session identity                                                    */
/* ------------------------------------------------------------------ */

// The component used to mint `id: Date.now()` into localStorage and POST it as
// `chatSessionId`. The Hermes garden adapter authorizes that id against
// chat_sessions(id, user_id, cluster_id), so a timestamp could never match a
// row: every turn failed with `chat_session_not_found` before reaching the
// runtime. Session ids must be server-issued.
test("chat sessions are created server-side, not from a timestamp", () => {
  const createBlock = assistant.slice(
    assistant.indexOf("async function createChatSession"),
    assistant.indexOf("async function persistChatSession"),
  );
  assert.ok(createBlock.length > 0, "createChatSession should still exist");
  // A knowledge-scoped chat (no Garden) lives only in this browser and its
  // route never reads a chat session id, so it may key itself locally. Every
  // Garden chat must still get its id from the server.
  const knowledgeBranch = createBlock.match(/if \(knowledge\) \{[\s\S]*?\} else \{/)?.[0] ?? "";
  assert.doesNotMatch(read("dashboard/src/app/api/knowledge-chat/route.ts"), /chatSessionId/);
  assert.match(assistant, /if \(knowledge\) return true;/, "knowledge chats are not persisted server-side");
  assert.doesNotMatch(
    createBlock.replace(knowledgeBranch, ""),
    /id:\s*Date\.now\(\)/,
    "a timestamp must never be used as an authoritative chat session id",
  );
  assert.match(createBlock, /fetch\('\/api\/chat-sessions'/);
  assert.match(createBlock, /method:\s*'POST'/);
});

test("no authoritative timestamp session id remains anywhere in the component", () => {
  // `Date.now()` is still legitimate for prompt ids and elapsed timing; what
  // must not exist is a chat/session id derived from it.
  assert.doesNotMatch(assistant, /id:\s*Date\.now\(\),\s*\n\s*title/);
});

test("locally cached sessions are reconciled against the server", () => {
  assert.match(assistant, /\/api\/chat-sessions\?clusterSlug=/);
  assert.match(assistant, /serverIds/);
  // A cached id the server no longer knows about must not stay selected.
  assert.match(assistant, /serverIds\.has\(current\)/);
});

test("new and restored Garden chats are canonically bound before their first turn", () => {
  assert.match(
    chatSessionsRoute,
    /ensureConversationForLegacyChatSession\(\s*Number\(result\.lastInsertRowid\),\s*userId/,
  );
  assert.match(adapter, /ensureConversationForLegacyChatSession\(/);
  assert.doesNotMatch(adapter, /getConversationForLegacyChatSession\(/);
});

test("Garden Chat receives the same durable memory bundle as Terminal", () => {
  // The invariant is that both surfaces load the bundle through one shared
  // function, not what that function is called — asserting the name alone
  // would pass while Garden Chat quietly drifted onto its own loader.
  const loaderName = (source) =>
    source.match(/(loadConversationMemoryBundle\w*)\(\{/)?.[1] ?? null;
  const gardenLoader = loaderName(adapter);
  assert.ok(gardenLoader, "Garden Chat must load a conversation memory bundle");
  assert.equal(
    gardenLoader,
    loaderName(turnService),
    "Garden Chat and Terminal must load the same bundle",
  );
  assert.match(adapter, /projectScopeId: "breadboard"/);
  // Garden turns leave the profile to the Garden context and drop history the runtime already holds.
  assert.match(adapter, /composeMemoryContext\(memory(?:\)|, \{)/);
  assert.ok(
    adapter.indexOf("composeMemoryContext(memory") <
      adapter.indexOf("gardenTurnContext("),
    "shared memory must be composed before the narrower active-Garden context",
  );
});

/* ------------------------------------------------------------------ */
/* Permission request and resumption                                   */
/* ------------------------------------------------------------------ */

test("a blocked turn surfaces an approval prompt instead of a refusal", () => {
  assert.match(assistant, /event\.type === 'permission'/);
  assert.match(assistant, /event\.type === 'blocked'/);
  assert.match(assistant, /setPermissionRequest/);
  assert.match(assistant, /Allow and remember/);
  assert.match(assistant, /Allow once/);
});

test("approving resumes the original task without the user restating it", () => {
  const approveBlock = assistant.slice(
    assistant.indexOf("async function approvePermission"),
    assistant.indexOf("async function handleAttachmentInput"),
  );
  assert.ok(approveBlock.length > 0);
  assert.match(approveBlock, /\/api\/hermes\/filesystem-grants/);
  // The stored request text is re-dispatched, not the composer's current value.
  assert.match(approveBlock, /request\.originalText/);
  assert.match(approveBlock, /request\.history/);
  assert.match(approveBlock, /request\.selectedText/);
  assert.match(approveBlock, /request\.selectionContext/);
  assert.match(approveBlock, /request\.attachments/);
});

test("Garden sends Super Agent and its automatic-approval mode with the turn", () => {
  assert.match(assistant, /const superAgentEnabled = isSuperAgentEnabled\(\)/);
  assert.match(assistant, /const yoloModeEnabled = isYoloModeEnabled\(\)/);
  assert.match(assistant, /superAgent: superAgentEnabled/);
  assert.match(assistant, /yoloMode: yoloModeEnabled/);
  assert.match(adapter, /superAgent: payload\.superAgent === true|const superAgent = payload\.superAgent === true/);
});

test("the reported recordings request reaches Super Agent without a permission pause", async () => {
  const { prepareTurn } = await import("../src/lib/hermes/dispatch-core.ts");
  const prepared = prepareTurn({
    request:
      "in video and audio there are 25 recordings from 2024 to 2025 can you make a table by placing when the lectures are and their contents, like a map of what was taught and when",
    surface: "garden_chat",
    userId: 1,
    grants: [],
    workspaceRoot: "C:/tmp/breadboard-turn",
    superAgent: true,
  });
  assert.equal(prepared.blocked, false);
  assert.deepEqual(prepared.pendingPermissions, []);
  assert.equal(prepared.grant.allowedTools.agent_launch, true);
});

test("Garden auto-grants YOLO preflight server-side before it can become a blank pause", () => {
  const prepare = adapter.indexOf("const preflight = prepareChatTurn(");
  assert.ok(prepare >= 0 && prepare < adapter.indexOf("if (prepared.blocked)"));
  assert.match(adapter, /commandBypass/);
});

test("a Garden preflight cannot be submitted to the cancelled run's permission endpoint", () => {
  assert.match(adapter, /preflight: \{/);
  assert.match(legacyActivity, /event\.preflight/);
  const preflightGuard = legacyActivity.slice(
    legacyActivity.indexOf('event.type === "permission" &&'),
    legacyActivity.indexOf('if (event.type === "permission")', legacyActivity.indexOf('event.type === "permission" &&') + 1),
  );
  assert.match(preflightGuard, /return;/);
});

test("a supervised pause is durable and is not rewritten as a completed blank answer", () => {
  assert.match(adapter, /metadata: \{ pendingPermissions: prepared\.pendingPermissions \}/);
  assert.match(assistant, /if \(awaitingPermission\)[\s\S]*updateSessionMessages\(session\.id, pausedMessages, sessionTitle\);\s*return;/);
  assert.match(assistant, /permissionRequestFromMessages/);
  assert.match(chatSessionsRoute, /pendingPermissions/);
  assert.match(chatSessionsRoute, /runtimeError/);
});

test("approval requests only the operations the paused turn needed", () => {
  const approveBlock = assistant.slice(
    assistant.indexOf("async function approvePermission"),
    assistant.indexOf("async function handleAttachmentInput"),
  );
  // Permissions are built from request.operations, so approving a read task
  // cannot silently confer write or delete.
  assert.match(approveBlock, /request\.operations\.map\(\(operation\) => \[operation, true\]\)/);
  assert.doesNotMatch(approveBlock, /delete:\s*true/);
});

test("one-time and remembered scopes are both offered", () => {
  assert.match(assistant, /'remembered'/);
  assert.match(assistant, /'one_time'/);
});

/* ------------------------------------------------------------------ */
/* Server side of the same contract                                    */
/* ------------------------------------------------------------------ */

test("the adapter plans the turn instead of using the legacy surface gate", () => {
  assert.match(adapter, /prepareChatTurn/);
  assert.doesNotMatch(
    adapter,
    /decideCapabilityMode/,
    "garden chat must no longer use the surface-gated capability policy",
  );
  assert.match(adapter, /listFilesystemGrants/);
});

test("a blocked turn never prompts the model", () => {
  const streamBlock = adapter.slice(adapter.indexOf("if (prepared.blocked)"));
  assert.ok(streamBlock.length > 0, "the adapter should short-circuit a blocked turn");
  // The DONE sentinel is emitted and the stream closed before sendMessage runs,
  // so a turn that cannot act cannot produce prose that sounds like it acted.
  const shortCircuit = streamBlock.slice(0, streamBlock.indexOf("try {"));
  assert.match(shortCircuit, /sink\.close\(\)/);
  assert.match(shortCircuit, /return;/);
});

/* ------------------------------------------------------------------ */
/* Surface parity in the wiring, not just in the broker's unit tests    */
/* ------------------------------------------------------------------ */

const terminalRoute = read(
  "dashboard/src/app/api/hermes/sessions/[sessionId]/messages/route.ts",
);
const turnService = read("dashboard/src/lib/conversations/turn-service.ts");

test("the terminal route delegates to the canonical turn planner", () => {
  assert.match(terminalRoute, /startConversationTurn/);
  assert.match(turnService, /prepareChatTurn/);
  assert.match(turnService, /listFilesystemGrants/);
  assert.doesNotMatch(
    terminalRoute,
    /decideCapabilityMode/,
    "the terminal must no longer use the surface-gated capability policy",
  );
});

const quartzRoute = read("dashboard/src/app/api/quartz-ai/chat/route.ts");

test("the quartz route uses the same planner as the other surfaces", () => {
  assert.match(quartzRoute, /prepareTurn/);
  assert.match(quartzRoute, /startConversationTurn/);
  assert.doesNotMatch(quartzRoute, /decideCapabilityMode/);
  // Both branches (existing session and freshly created session) converted.
  assert.equal((quartzRoute.match(/prepareTurn\(\{/g) ?? []).length, 2);
});

test("quartz isolation keys off authentication, not the surface", () => {
  // An anonymous reader is isolated and contributes no grants; an
  // authenticated reader gets the same capability as any other surface.
  assert.equal((quartzRoute.match(/isolated: userId === null/g) ?? []).length, 2);
  assert.equal(
    (quartzRoute.match(/grants: userId === null \? \[\] : listFilesystemGrants\(userId\)/g) ?? [])
      .length,
    2,
  );
});

test("an anonymous quartz turn cannot reach private capability", async () => {
  const { prepareTurn } = await import("../src/lib/hermes/dispatch-core.ts");
  const prepared = prepareTurn({
    request: "Organize my Downloads folder and fix the failing tests.",
    surface: "quartz_ai",
    userId: null,
    grants: [],
    workspaceRoot: "/ws",
    isolated: true,
  });
  const enabled = Object.entries(prepared.grant.allowedTools)
    .filter(([, on]) => on)
    .map(([tool]) => tool);
  for (const forbidden of ["read", "write", "edit", "bash", "task", "skill"]) {
    assert.ok(!enabled.includes(forbidden), `${forbidden} must stay off for anonymous quartz`);
  }
  assert.equal(prepared.plan.requiresCoding, false);
  assert.equal(prepared.decision.mode, "knowledge");
});

test("an authenticated quartz turn reaches the same capability as the terminal", async () => {
  const { prepareTurn } = await import("../src/lib/hermes/dispatch-core.ts");
  const grants = [
    {
      id: "1",
      userId: 1,
      canonicalPath: "/home/me/Documents",
      displayName: "Documents",
      permissions: {
        read: true,
        create: false,
        modify: false,
        move: false,
        delete: false,
        execute: false,
      },
      scope: "remembered",
      createdAt: "now",
      revokedAt: null,
    },
  ];
  const forSurface = (surface) =>
    prepareTurn({
      request: "Summarize the files in my Documents folder.",
      surface,
      userId: 1,
      grants,
      workspaceRoot: "/ws",
    }).grant.grantedCapabilities.sort().join(",");

  const quartz = forSurface("quartz_ai");
  assert.equal(quartz, forSurface("dashboard_terminal"));
  assert.equal(quartz, forSurface("garden_chat"));
  assert.ok(quartz.includes("filesystem_read"));
});

test("no surface still imports the legacy capability policy", () => {
  for (const [name, source] of [
    ["garden chat adapter", adapter],
    ["canonical turn service", turnService],
    ["quartz chat route", quartzRoute],
  ]) {
    assert.doesNotMatch(
      source,
      /from "[^"]*capability-policy\.ts"/,
      `${name} should not import capability-policy`,
    );
  }
});

test("both surfaces short-circuit a blocked turn and preserve it for retry", () => {
  assert.match(turnService, /if \(prepared\.blocked\)/);
  assert.match(adapter, /if \(prepared\.blocked\)/);
  // The terminal returns the request so approval can resume it.
  assert.match(turnService, /pendingPermissions: prepared\.pendingPermissions/);
  assert.match(turnService, /request: input\.text/);
});

test("both surfaces apply the brokered tool map through one shared helper", () => {
  for (const source of [adapter, turnService]) {
    assert.match(source, /mergeSelectedTools\(\s*prepared\.grant\.allowedTools/);
    assert.match(source, /from "[^"]*dispatch-core\.ts"/);
  }
  // Exactly one implementation exists, in the shared core.
  const core = read("dashboard/src/lib/hermes/dispatch-core.ts");
  assert.match(core, /export function mergeSelectedTools/);
  assert.doesNotMatch(adapter, /function mergeSelectedTools/);
  assert.doesNotMatch(turnService, /function mergeSelectedTools/);
});

test("the brokered tool map is authoritative over selected tools", async () => {
  const { mergeSelectedTools } = await import(
    "../src/lib/hermes/dispatch-core.ts"
  );
  // A brokered `false` is final: a slash-selected skill or MCP connection can
  // never switch a tool the broker withheld back on.
  const brokered = { read: true, write: false, bash: false };
  const widened = mergeSelectedTools(brokered, { write: true, bash: true });
  assert.equal(widened.write, false);
  assert.equal(widened.bash, false);

  // A selector may narrow.
  const narrowed = mergeSelectedTools(brokered, { read: false });
  assert.equal(narrowed.read, false);

  // A tool the broker does not govern (an MCP server's own namespaced tool)
  // may still be selected.
  const mcp = mergeSelectedTools(brokered, { "github_list_issues": true });
  assert.equal(mcp.github_list_issues, true);
});

test("an empty Hermes stream becomes an explicit retryable assistant response", () => {
  assert.match(adapter, /message\.empty_response/);
  assert.match(
    adapter,
    /The assistant returned no answer\. Please try again\./,
  );
  assert.match(
    adapter,
    /emit\(\{ type: "replace", text: assistantText \}\)/,
  );
});
