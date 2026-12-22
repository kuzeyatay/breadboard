import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-intelligence-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;

const { default: db } = await import("../src/lib/db.ts");
const {
  getHermesUserSettings,
  setHermesUserSettings,
} = await import("../src/lib/hermes/runtime-store.ts");

const source = (relativePath) =>
  fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");

after(() => {
  db.close();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

test("the profile intelligence preference remains a durable user default", () => {
  db.prepare(
    "INSERT INTO users(id, username, email, password_hash) VALUES (1, 'alice', 'alice@example.test', 'x')",
  ).run();

  assert.deepEqual(getHermesUserSettings(1), {
    filesystemMode: "restricted",
    lastActiveDirectory: null,
    defaultModel: "gpt-5.6-sol",
    fallbackModel: "gpt-5.6-sol",
    reasoningEffort: "medium",
    reasoningEffortByModel: {},
    reasoningEffortChosen: false,
    intelligencePreferenceSet: false,
    autonomyTier: "autonomous",
    // "Rewrite naturally" as a standing preference. Off until asked for: it
    // rewrites what Breadboard says.
    humanizerAuto: false,
    composerSwitches: {},
  });

  setHermesUserSettings(1, {
    defaultModel: "gpt-5.6-terra",
    reasoningEffort: "xhigh",
  });
  assert.deepEqual(getHermesUserSettings(1), {
    filesystemMode: "restricted",
    lastActiveDirectory: null,
    defaultModel: "gpt-5.6-terra",
    fallbackModel: "gpt-5.6-sol",
    reasoningEffort: "xhigh",
    reasoningEffortByModel: { "gpt-5.6-terra": "xhigh" },
    reasoningEffortChosen: true,
    intelligencePreferenceSet: true,
    autonomyTier: "autonomous",
    // Choosing a model or an effort must not disturb the rewriting preference.
    humanizerAuto: false,
    composerSwitches: {},
  });

  setHermesUserSettings(1, { filesystemMode: "full" });
  const restored = getHermesUserSettings(1);
  assert.equal(restored.defaultModel, "gpt-5.6-terra");
  assert.equal(restored.reasoningEffort, "xhigh");
  assert.equal(restored.intelligencePreferenceSet, true);
});

test("the effort is remembered per model, so a shallower model cannot erase it", () => {
  // A model whose ladder stops lower clamps the selection down. Without a
  // per-model record that clamp would silently become the choice for the model
  // it was never made on.
  setHermesUserSettings(1, { defaultModel: "gpt-5.6-sol", reasoningEffort: "max" });
  setHermesUserSettings(1, { defaultModel: "cliproxy/claude-opus-5" });
  setHermesUserSettings(1, { reasoningEffort: "high" });

  const onClaude = getHermesUserSettings(1);
  assert.equal(onClaude.defaultModel, "cliproxy/claude-opus-5");
  assert.equal(onClaude.reasoningEffort, "high");
  assert.equal(onClaude.reasoningEffortByModel["gpt-5.6-sol"], "max");

  // Coming back restores the depth chosen there, not the clamped one.
  const back = setHermesUserSettings(1, { defaultModel: "gpt-5.6-sol" });
  assert.equal(back.reasoningEffort, "max");
  assert.equal(getHermesUserSettings(1).reasoningEffort, "max");

  // A model never chosen before keeps whatever is active rather than resetting.
  const fresh = setHermesUserSettings(1, { defaultModel: "gpt-5.6-luna" });
  assert.equal(fresh.reasoningEffort, "max");
});

test("an effort nobody chose follows the built-in default, whatever the row holds", () => {
  db.prepare(
    "INSERT INTO users(id, username, email, password_hash) VALUES (2, 'bob', 'bob@example.test', 'x')",
  ).run();
  // Every save writes reasoning_effort, so an account that only ever toggled a
  // switch or picked a default model holds the old built-in 'high'.
  setHermesUserSettings(2, { humanizerAuto: true });
  setHermesUserSettings(2, { defaultModel: "gpt-5.6-terra" });
  db.prepare(
    `UPDATE hermes_user_settings
     SET reasoning_effort = 'high', reasoning_effort_by_model = '{"gpt-5.6-sol":"high"}'
     WHERE user_id = 2`,
  ).run();

  const implicit = getHermesUserSettings(2);
  assert.equal(implicit.reasoningEffort, "medium");
  assert.deepEqual(implicit.reasoningEffortByModel, {});
  assert.equal(implicit.reasoningEffortChosen, false);
  // Switching the default model must not revive the stale per-model 'high'.
  assert.equal(setHermesUserSettings(2, { defaultModel: "gpt-5.6-sol" }).reasoningEffort, "medium");
  assert.equal(getHermesUserSettings(2).reasoningEffortChosen, false);

  // Picking one in Profile is durable, including across unrelated saves.
  setHermesUserSettings(2, { reasoningEffort: "low" });
  setHermesUserSettings(2, { filesystemMode: "full" });
  const chosen = getHermesUserSettings(2);
  assert.equal(chosen.reasoningEffort, "low");
  assert.equal(chosen.reasoningEffortChosen, true);
  assert.deepEqual(chosen.reasoningEffortByModel, { "gpt-5.6-sol": "low" });
});

test("Profile offers the default effort and saves it on the account", () => {
  const panel = source("../src/app/profile/default-model-panel.tsx");
  const profile = source("../src/app/profile/profile-client.tsx");
  assert.match(panel, /export function DefaultEffortPanel/);
  assert.match(panel, /patchAssistantPreferences\(\{ reasoningEffort: value \}\)/);
  assert.match(panel, /PROFILE_REASONING_EFFORTS/);
  assert.match(profile, /<DefaultEffortPanel \/>/);
});

test("a new launch drops the previous launch's chat pick so chats open on the profile defaults", () => {
  const hook = source("../src/app/components/use-assistant-intelligence.ts");
  const route = source("../src/app/api/assistant-preferences/route.ts");
  assert.match(route, /const LAUNCH_ID = randomUUID\(\)/);
  assert.match(route, /launch: LAUNCH_ID/);
  assert.match(hook, /previousLaunch !== chatStartup\.launch\)[\s\S]{0,80}writeStorage\(ASSISTANT_CURRENT_SELECTION_STORAGE_KEY, null\)/);
});

test("the picker is handed the whole per-model record, not just the active pair", () => {
  const hook = source("../src/app/components/use-assistant-intelligence.ts");
  const route = source("../src/app/api/assistant-preferences/route.ts");
  assert.match(route, /reasoningEffortByModel: settings\.reasoningEffortByModel/);
  // Local model and effort changes share one scoped write.
  assert.match(hook, /const effort = remembered\[normalized\] \?\? reasoningEffort/);
  assert.match(hook, /reasoningEffortByModel: remembered/);
  assert.doesNotMatch(hook, /patchAssistantPreferences/);
});

test("dashboard chat surfaces share the active picker", () => {
  for (const file of [
    "../src/app/components/hermes/dashboard-agent-terminal.tsx",
    "../src/app/components/hermes/garden-agent-chat.tsx",
    "../src/app/components/knowledge-terminal.tsx",
    "../src/app/components/pdf-assistant.tsx",
    "../src/app/artifacts/[artifactId]/markdown/markdown-artifact-editor.tsx",
    "../src/app/garden/garden-assistant.tsx",
    "../src/app/gardens/[clusterSlug]/workspace-client.tsx",
  ]) {
    const contents = source(file);
    assert.match(contents, /useAssistantIntelligence\(\{[\s\S]*?sessionId:/s, file);
    // ...and shares the pick itself, so a model chosen on one chat surface is
    // the model the next one opens with.
    assert.match(contents, /shared: (?:true|!voicePresentation)/, file);
    assert.doesNotMatch(contents, /useState(?:<[^>]+>)?\(DEFAULT_MODEL\)/, file);
    assert.doesNotMatch(contents, /useState(?:<[^>]+>)?\(DEFAULT_ASSISTANT_REASONING_EFFORT\)/, file);
  }
});

test("only profile saves change the account; dashboard and Quartz chat picks remain local", () => {
  const hook = source("../src/app/components/use-assistant-intelligence.ts");
  const route = source("../src/app/api/assistant-preferences/route.ts");
  const quartz = source("../../quartz/quartz/components/scripts/breadboardAI.inline.ts");

  assert.match(hook, /breadboard:assistant-model/);
  assert.match(hook, /breadboard:assistant-reasoning-effort/);
  assert.match(hook, /localStorage\.setItem/);
  assert.match(hook, /breadboard:intelligence-override:/);
  assert.doesNotMatch(hook, /patchAssistantPreferences/);
  const profile = source("../src/app/profile/default-model-panel.tsx");
  assert.match(profile, /patchAssistantPreferences\(\{ \[field\]: normalized \}\)/);
  assert.match(route, /intelligencePreferenceSet/);
  assert.match(route, /setHermesUserSettings/);
  assert.match(quartz, /api\/assistant-preferences/);
  assert.doesNotMatch(quartz, /saveIntelligencePreference|method: "PATCH"|localStorage\.setItem/);
  assert.match(quartz, /restoreChatIntelligence\(item\.id\)/);
});
