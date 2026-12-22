import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = (relativePath) =>
  fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");

const modes = await import("../src/lib/intelligence-modes.ts");
const selection = await import("../src/lib/hermes/model-selection.ts");

test("modes come from what the model reports, in ladder order", () => {
  const claude = modes.toIntelligenceModes(["high", "low", "medium"]);
  assert.deepEqual(claude.map((mode) => mode.value), ["low", "medium", "high"]);
  assert.equal(claude[0].label, "Light");

  const gpt = modes.toIntelligenceModes(["low", "medium", "high", "xhigh", "max"]);
  assert.equal(gpt.at(-1).label, "Ultra");
});

test("a model with no reasoning notion offers no modes at all", () => {
  // Showing a ladder that the model ignores is a control that silently does
  // nothing — worse than showing none.
  assert.deepEqual(modes.toIntelligenceModes([]), []);
  assert.deepEqual(modes.toIntelligenceModes(undefined), []);
  assert.deepEqual(modes.toIntelligenceModes(null), []);
  assert.deepEqual(modes.toIntelligenceModes(["nonsense", 7]), []);
});

test("switching to a weaker model clamps down instead of keeping a lie", () => {
  const claude = modes.toIntelligenceModes(["low", "medium", "high"]);
  // GPT-5.6 Ultra -> Claude, which tops out at High.
  assert.equal(modes.clampIntelligenceMode("max", claude), "high");
  assert.equal(modes.clampIntelligenceMode("xhigh", claude), "high");
  // A level the model has is left alone.
  assert.equal(modes.clampIntelligenceMode("low", claude), "low");
});

test("clamping picks the nearest weaker level, not simply the strongest", () => {
  const sparse = modes.toIntelligenceModes(["low", "high"]);
  assert.equal(modes.clampIntelligenceMode("medium", sparse), "low");
});

test("clamping a model with no modes yields nothing to select", () => {
  assert.equal(modes.clampIntelligenceMode("high", []), null);
  assert.equal(modes.defaultIntelligenceMode([]), null);
});

test("a fresh model starts on the default level when it exists", () => {
  const full = modes.toIntelligenceModes(["low", "medium", "high", "xhigh", "max"]);
  assert.equal(modes.defaultIntelligenceMode(full), "medium");
  // Otherwise it falls to the nearest weaker one.
  assert.equal(modes.defaultIntelligenceMode(modes.toIntelligenceModes(["low"])), "low");
});

test("provider models reach the runtime through the chat sentinel", () => {
  // The runtime cannot register every provider model, so a provider-prefixed
  // choice uses `chat`, which follows the shared default until a turn pins it.
  const engine = selection.resolveHermesEngine("anthropic/claude-opus-4-5", "high");
  assert.equal(engine.model.modelID, "chat");
  assert.equal(engine.model.providerID, "chatmock");
  assert.equal(engine.selectedModelID, "anthropic/claude-opus-4-5");
});

test("an unregistered bare model is still an error, not a silent substitution", () => {
  // `gpt-5` exists in ChatMock but is not registered with the runtime.
  // Substituting the sentinel would quietly answer with a different model.
  assert.throws(
    () => selection.resolveHermesEngine("gpt-5", "high"),
    (error) => error?.code === "unsupported_model",
  );
});

test("the sentinel keeps its max reasoning variant", () => {
  // It stands in for the background model, so downgrading here would cap a
  // GPT-5.6 background model that does support max.
  const engine = selection.resolveHermesEngine("default", "max");
  assert.equal(engine.variant, "max");
  assert.equal(engine.adjusted, false);
});

test("the Intelligence menu overrides the profile fallback locally", () => {
  const hook = source("src/app/components/use-assistant-intelligence.ts");
  // Only the explicit fallback can change ChatMock's recovery model. A chat
  // provider like Decisions v1 cannot take over background completions.
  assert.doesNotMatch(hook, /patchAssistantPreferences/);
  assert.match(hook, /writeOverride\(key,/);
  const route = source("src/app/api/assistant-preferences/route.ts");
  assert.match(route, /await setFallbackModel\(request, fallbackModel\)/);
  assert.doesNotMatch(route, /await set(?:Default|Fallback)Model\(request, model\)/);
  assert.match(route, /DECISIONS_MODEL\]\.includes\(fallbackModel/);
  assert.match(hook, /clampIntelligenceMode/);

  // Settings shows it but must not offer a second, rival control.
  const settings = source("src/app/components/settings-providers.tsx");
  assert.doesNotMatch(settings, /Use this model/);
  assert.match(settings, /profile owns the default model/);
});

test("the composer renders modes from the active model", () => {
  const composer = (source("src/app/components/assistant-intelligence-menu.tsx") + source("src/app/components/assistant-composer.tsx"));
  assert.match(composer, /intelligenceModes\?: IntelligenceMode\[\]/);
  assert.match(composer, /effortOptions\.map/);
});

test("the settings tab no longer restates the background model", () => {
  const settings = source("src/app/components/settings-providers.tsx");
  assert.doesNotMatch(settings, /Background model/);
  // …and the code that only fed that panel is gone with it.
  assert.doesNotMatch(settings, /modelChoices/);
  assert.doesNotMatch(settings, /pendingModel/);
  assert.doesNotMatch(settings, /saveDefaultModel/);
});
