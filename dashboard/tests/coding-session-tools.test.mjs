import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { brokerCapabilities } from "../src/lib/hermes/capability-broker.ts";
import { SKILL_FOR_TOOL } from "../src/lib/hermes/capability-escalation.ts";
import {
  CODING_SESSION_SKILLS,
  codingSessionCommandText,
  codingSessionRequest,
} from "../src/lib/hermes/coding-session-intent.ts";
import { planTask } from "../src/lib/hermes/task-plan.ts";
import { allowedToolsForSurface, CODING_SESSION_TOOLS } from "../src/lib/hermes/tool-scopes.ts";

const DASHBOARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY = path.resolve(DASHBOARD, "..");
const read = (...parts) => fs.readFileSync(path.join(REPOSITORY, ...parts), "utf8");
const TOOLS = ["coding_sessions_list", "coding_session_send", "coding_session_read", "coding_session_start"];

const turn = (text, priorMessages = []) => codingSessionCommandText({
  text, surface: "dashboard_terminal", authenticated: true, priorMessages,
});

test("an instruction aimed at Codex or Claude Code selects that tool's skill", () => {
  const codex = [
    "tell codex to rerun the failing tests",
    "Ask my Codex session whether the migration finished",
    "can you ask codex what it changed in the installer?",
    "send this plan to Codex",
    "forward the error above to my codex thread",
    "have codex fix the lint errors",
    "start a new Codex thread to review the diff",
    "start a session in codex for the installer bug",
    "steer the codex session away from the dashboard folder",
    "what did codex say?",
    "check on my codex session",
    "is codex done yet?",
  ];
  for (const text of codex) assert.equal(codingSessionRequest(text), "codex", text);
  const claude = [
    "tell claude code to stop and summarise",
    "ask Claude Code how far it got",
    "send that to my claude code session",
    "open a claude code session for the docs cleanup",
    "what is claude code doing right now?",
    "hand this over to Claude-Code",
  ];
  for (const text of claude) assert.equal(codingSessionRequest(text), "claude-code", text);
  assert.equal(codingSessionRequest("tell claude code to stop, then ask codex to take over"), "claude-code", "the first one named gets the turn");
});

test("talking about the products, or reporting something already done, selects nothing", () => {
  for (const text of [
    "is codex better at rust than claude code?",
    "what is codex?",
    "tell me about codex",
    "I have codex installed already",
    "I asked codex to do this yesterday and it failed",
    "we already told claude code about the bug",
    "the codex usage ring is wrong",
    "how much codex do I have left?",
    "write a codex of house rules",
    "send this to my phone",
    "fix the failing tests",
  ]) assert.equal(codingSessionRequest(text), null, text);
});

test("a plain sentence becomes the slash command, and an explicit command is left alone", () => {
  assert.deepEqual(turn("Tell Codex to rerun the tests"), { text: "/codex Tell Codex to rerun the tests", automatic: true, skill: "codex" });
  assert.deepEqual(turn("ask claude code how far it got"), { text: "/claude-code ask claude code how far it got", automatic: true, skill: "claude-code" });
  assert.deepEqual(turn("/codex rerun the tests"), { text: "/codex rerun the tests", automatic: false, skill: null });
  assert.deepEqual(turn("/humanize tell codex to rerun the tests"), { text: "/humanize tell codex to rerun the tests", automatic: false, skill: null });
  assert.equal(turn("fix the failing tests").automatic, false);
  for (const input of [
    { surface: "quartz_ai", authenticated: true },
    { surface: "dashboard_terminal", authenticated: false },
  ]) {
    assert.equal(codingSessionCommandText({ text: "tell codex to rerun the tests", ...input }).automatic, false);
  }
});

test("a short follow-up stays with the tool the previous message reached", () => {
  const afterAutomatic = [{ role: "user", content: "tell codex to rerun the tests" }, { role: "assistant", content: "Sent to Codex." }];
  assert.equal(turn("what did it say?", afterAutomatic).skill, "codex");
  assert.equal(turn("is it done?", afterAutomatic).text, "/codex is it done?");
  const afterCommand = [{ role: "user", content: "/claude-code summarise your progress" }, { role: "assistant", content: "Sent." }];
  assert.equal(turn("also ask it to run the linter", afterCommand).skill, "claude-code");
  assert.equal(turn("thanks, now write me a haiku", afterCommand).automatic, false, "an unrelated message is not a follow-up");
  assert.equal(turn("what did it say?", [{ role: "user", content: "fix the tests" }]).automatic, false);
  assert.equal(turn(`${"x".repeat(250)} what did it say?`, afterAutomatic).automatic, false, "only short messages count as follow-ups");
});

test("the tools are offered to signed-in Terminal and Garden chats and never to Quartz", () => {
  assert.deepEqual([...CODING_SESSION_TOOLS], TOOLS);
  for (const surface of ["dashboard_terminal", "garden_chat", "quartz_ai"]) {
    for (const authenticated of [true, false]) {
      const isolated = surface === "quartz_ai";
      const plan = planTask({ request: "Tell Codex to rerun the tests", authenticated, isolated });
      const grant = brokerCapabilities({ plan, surface, userId: authenticated ? 1 : null,
        grants: [], workspaceRoot: "/runtime/coding-session-test", isolated });
      for (const tool of TOOLS) assert.equal(grant.allowedTools[tool], authenticated && !isolated, `${tool} on ${surface}`);
    }
    for (const tool of TOOLS) assert.equal(allowedToolsForSurface(surface).includes(tool), surface !== "quartz_ai");
  }
  for (const tool of TOOLS) assert.ok(CODING_SESSION_SKILLS.includes(SKILL_FOR_TOOL[tool]), "a switched-off tool can be requested mid-turn");
});

test("the route answers only on a turn that selected one of the two skills", () => {
  const route = read("dashboard", "src", "app", "api", "hermes", "tools", "coding-sessions", "route.ts");
  assert.match(route, /capabilityForInternalToolRequest\(request\)/);
  assert.match(route, /tokenAllows\(verified\.token, \{ tool \}\)/);
  assert.match(route, /getActiveRuntimeRun\(session\.id\)/);
  assert.match(route, /decision\.allowedTools\.includes\(tool\)/);
  assert.match(route, /CODING_SESSION_SKILLS\.some\(\(skill\) => decision\.selectedConditionalSkills\.includes\(skill\)\)/);
  assert.match(route, /coding_session\.\$\{tool === "coding_session_send" \? "send" : "start"\}_started/, "sends and starts are audited");
  assert.ok(route.indexOf("selectedConditionalSkills") < route.indexOf("await run(tool as Tool, args)"), "the gate runs before anything is sent");
});

test("the assistant's plugin, manifest and skills describe the same four tools", () => {
  const plugin = read("hermes-agent", "plugins", "breadboard", "__init__.py");
  const manifest = read("hermes-agent", "plugins", "breadboard", "plugin.yaml");
  for (const tool of TOOLS) {
    assert.match(plugin, new RegExp(`\\(\\s*"${tool}",\\s*"/api/hermes/tools/coding-sessions",\\s*"coding_sessions",`), tool);
    assert.match(manifest, new RegExp(`^  - ${tool}$`, "m"), tool);
  }
  assert.match(plugin, /else 170\s+if route_kind == "coding_sessions"/, "a send may wait for the other agent");
  for (const [slug, product] of [["codex", "Codex"], ["claude-code", "Claude Code"]]) {
    const skill = read("hermes-skills", "prebuilt", slug, "SKILL.md");
    assert.match(skill, new RegExp(`^name: ${slug}$`, "m"));
    assert.match(skill, new RegExp(`# ${product}`));
    assert.match(skill, /surfaces: \[dashboard_terminal, garden_chat\]/);
    const required = skill.slice(skill.indexOf("requiredTools:"), skill.indexOf("requiredArtifactKinds:"));
    for (const tool of TOOLS) {
      assert.match(required, new RegExp(`- ${tool}\\b`), `${slug} requires ${tool}`);
      assert.match(skill.slice(0, skill.indexOf("\n---", 4)), new RegExp(`- ${tool}\\b`), `${slug} allows ${tool}`);
    }
    assert.match(skill, /Do not answer\s+it yourself/);
  }
  for (const file of ["turn-service.ts"]) {
    const source = read("dashboard", "src", "lib", "conversations", file);
    assert.match(source, /codingSessionCommandText\(\{\s*text: messagingSelection\.text/);
    assert.match(source, /goalCommandText\(\{\s*text: codingSessionSelection\.text/);
    assert.match(source, /!codingSessionSelection\.automatic &&/);
  }
  const garden = read("dashboard", "src", "lib", "hermes", "garden-chat-adapter.ts");
  assert.match(garden, /codingSessionCommandText\(\{\s*text: messagingSelection\.text/);
  assert.match(garden, /text: codingSessionSelection\.text \}\)/);
});
