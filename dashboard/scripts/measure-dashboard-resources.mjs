// Standalone deterministic comparison. The production TS runs against local
// fakes only. No account data, app process or external services are involved.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { cacheWeight } from "../src/lib/cache-weight.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const baseline = "994d39ffe84c010b";
function load(path, candidate, imports, globals) {
  const file = "dashboard/src/" + path;
  const source = candidate
    ? fs.readFileSync(new URL("../../" + file, import.meta.url), "utf8")
    : execFileSync("git", ["show", baseline + ":" + file], { cwd: root, encoding: "utf8", windowsHide: true });
  const { code } = transformSync(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), code)(
    name => imports[name] ?? {}, module, module.exports, ...Object.values(globals),
  );
  return module.exports;
}

async function sample(candidate) {
  let probes = 0, hiddenCaptureDebounces = 0, hiddenFrameRequests = 0;
  const voice = load("app/api/profile/voice-assistant/route.ts", candidate, {
    "@/lib/server-auth": { requireUserId: async () => 1 },
    "@/lib/speech/assistant-store": { readVoiceAssistantPreferences: () => ({ voiceModel: "fixture" }) },
    "@/lib/chatmock-server": { resolveChatmockBaseUrl: () => ({}) },
    "@/lib/speech/voice-quota-fallback": { voiceModelWithQuotaFallback: async () => { probes++; return "fixture"; } },
  }, {});
  const request = new Request("http://fixture.invalid", {
    headers: candidate ? { "X-Breadboard-Preferences-Only": "1" } : {},
  });
  for (let i = 0; i < 100; i++) await (await voice.GET(request)).json();
  const scene = load("app/components/hermes/liquid-glass-scene.ts", candidate, {
    "@/lib/resource-experiments": { presentedWorkEnabled: true },
  }, {
    window: { clearTimeout() {}, setTimeout: () => ++hiddenCaptureDebounces },
    document: { hidden: true }, requestAnimationFrame: () => ++hiddenFrameRequests,
  }).createPageSceneSource({});
  scene.setPresented?.(false);
  for (let i = 0; i < 100; i++) { scene.scheduleCapture(); scene.repaint(); }
  const session = load("lib/hermes/session-client.ts", candidate, {
    "../cache-weight.ts": { cacheWeight }, "../resource-experiments.ts": { cacheBoundsEnabled: true },
  }, {
    fetch: async () => ({ ok: true, json: async () => ({ session: { messages: [{ text: "x".repeat(524_288) }] } }) }),
  });
  const ids = Array.from({ length: 12 }, (_, i) => String(i + 1));
  for (const id of ids) await session.prefetchHermesSessionDetail("garden_chat", id);
  const retained = ids.map(id => session.cachedHermesSessionDetail("garden_chat", id)).filter(Boolean);
  return {
    preferenceQuotaCalls: probes, hiddenCaptureDebounces, hiddenFrameRequests,
    warmedTranscripts: retained.length, estimatedTranscriptBytes: retained.reduce((n, item) => n + cacheWeight(item), 0),
  };
}
console.log(JSON.stringify({
  baseline, node: process.version, inputs: { preferenceReads: 100, hiddenMutations: 100, syntheticTranscripts: 12, charsPerTranscript: 524_288 },
  before: await sample(false), after: await sample(true),
}, null, 2));
