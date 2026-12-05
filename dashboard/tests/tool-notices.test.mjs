// A tool that finishes with a limitation must not leave the person in the
// dark: its notice reaches the answer, said by the agent or added after it.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const { toolResultNotices, answerMentionsNotice, withToolNotices } = await import("../src/lib/hermes/tool-notices.ts");

test("notices are found in the shared fields at any depth, as objects or JSON text", () => {
  const result = {
    tell_the_user: ["The detector did not run, so there are no AI-likelihood scores."],
    data: { detector: { unavailable: { error: "detector_installing", detail: "Not enough free disk space (3.9 GB free)." } } },
    pages: [{ degraded: "Two pages failed to load and were skipped." }],
  };
  const expected = [
    "The detector did not run, so there are no AI-likelihood scores.",
    "Not enough free disk space (3.9 GB free).",
    "Two pages failed to load and were skipped.",
  ];
  assert.deepEqual(toolResultNotices(result), expected);
  assert.deepEqual(toolResultNotices(JSON.stringify(result)), expected);
  assert.deepEqual(toolResultNotices('{"tell_the_user": "Cut short \\"here\\"", "data": [1, 2'), ['Cut short "here"']);
});

test("ordinary results carry no notices", () => {
  for (const result of [
    { ok: true, unavailable: null, degraded: false, data: [1, 2] },
    { ok: true, unavailable: ["video"], counts: { done: 3 } },
    "plain text output",
    null,
  ]) {
    assert.deepEqual(toolResultNotices(result), [], JSON.stringify(result));
  }
});

test("an answer that already says it is left alone", () => {
  const notice = "The AI-text detector did not run (not enough free disk space), so there are no scores.";
  const said = "Here is the rewrite.\n\nThe detector couldn't run because the disk is full, so I could only check facts and style.";
  assert.equal(answerMentionsNotice(said, notice), true);
  assert.equal(withToolNotices(said, [notice]), said);
});

test("an answer that leaves it out gets one closing line", () => {
  const notice = "The AI-text detector did not run (not enough free disk space), so there are no scores";
  const answer = "I revised 13 paragraphs to make the wording more direct and natural.";
  const out = withToolNotices(answer, [notice]);
  assert.equal(out, `${answer}\n\nOne thing didn't work as expected: ${notice}.`);
  // Unrelated failure language elsewhere does not count as saying it.
  const unrelated = "I didn't change the references. The rewrite is attached.";
  assert.notEqual(withToolNotices(unrelated, [notice]), unrelated);
  // Several are listed together, at most three; an empty answer stays empty.
  const many = withToolNotices(answer, ["Alpha source failed.", "Bravo index unavailable.", "Charlie skipped.", "Delta missing."]);
  assert.match(many, /^[\s\S]*Some things didn't work as expected: Alpha source failed\. Bravo index unavailable\. Charlie skipped\.$/);
  assert.equal(withToolNotices("", [notice]), "");
});

test("the event stream collects notices from every tool and applies them to the stable answer", () => {
  const stream = fs.readFileSync(new URL("../src/lib/hermes/event-stream.ts", import.meta.url), "utf8");
  assert.ok(stream.includes("toolResultNotices(event.payload.details?.result)"));
  const stable = stream.slice(stream.indexOf("const emitStableAnswer = () => {"));
  assert.ok(stable.indexOf("withToolNotices(assistantText, toolNotices)") > 0);
  assert.ok(stable.indexOf("withToolNotices(") < stable.indexOf('type: "assistant.completed"'));
});

test("the runtime prompt tells every agent to say what did not work", async () => {
  const { RUNTIME_SYSTEM_PROMPT } = await import("../src/lib/system-prompts/defaults.ts");
  const text = Array.isArray(RUNTIME_SYSTEM_PROMPT) ? RUNTIME_SYSTEM_PROMPT.join("\n") : String(RUNTIME_SYSTEM_PROMPT);
  assert.ok(text.includes("Never leave the person in the dark about what did not work"));
  assert.ok(text.includes("tell_the_user"));
});

test("end to end: a degraded tool result reaches the answer through plugin, gateway event and backstop", async () => {
  const { execFileSync } = await import("node:child_process");
  const path = await import("node:path");
  const { presentHumanizerCheck } = await import("../src/lib/humanizer/check-presentation.ts");
  const { createHermesEventNormalizationState, normalizeHermesEvent } = await import("../src/lib/agent-runtime/hermes-events.ts");

  // 1. The tool route's answer for a check whose detector could not install.
  const routeResult = { ok: true, data: presentHumanizerCheck({
    detectorAvailable: false, target: 0.5, overall: { original: null, rewrite: null },
    paragraphs: [{ index: 0, kind: "prose", opening: "x", words: 9, aiLikelihood: { original: null, rewrite: null }, flags: [] }],
    documentFlags: [], revise: [], review: [], done: true,
    detector: { model: "d", revision: "r", device: "", unavailable: { error: "detector_install_failed", detail: "Not enough free disk space (3.9 GB free)." } },
  }) };

  // 2. The real Hermes plugin, as the agent's tool call returns it.
  const hermes = path.resolve(import.meta.dirname, "../../hermes-agent");
  const python = path.join(hermes, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  if (!fs.existsSync(python)) return; // no hermes venv on this machine
  const toolOutput = execFileSync(python, ["-c",
    "import json,sys; import plugins.breadboard as b; print(json.dumps(b._hoist_user_notices(json.loads(sys.stdin.read()))))"],
    { cwd: hermes, input: JSON.stringify(routeResult), encoding: "utf8" });
  const hoisted = JSON.parse(toolOutput);
  assert.equal(Object.keys(hoisted)[0], "tell_the_user");

  // 3. The gateway's tool.complete event (it parses the tool's JSON for the UI), normalized.
  const [completed] = normalizeHermesEvent(
    { type: "tool.complete", session_id: "live-1", payload: { tool_id: "c1", name: "humanize_check", result: hoisted } },
    "live-1", "runtime-1", createHermesEventNormalizationState());
  assert.equal(completed.type, "tool.completed");
  assert.equal(completed.payload.success, true, "a degraded result is still a successful call");

  // 4. The event stream's collection and the stable-answer backstop.
  const notices = toolResultNotices(completed.payload.details.result);
  assert.ok(notices.some((notice) => notice.includes("did not run (Not enough free disk space")));
  const silent = "I revised 13 paragraphs to make the wording more direct and natural.";
  const answer = withToolNotices(silent, notices);
  assert.ok(answer.startsWith(silent));
  assert.match(answer, /didn't work as expected: .*detector did not run \(Not enough free disk space/);
  const honest = "I revised 13 paragraphs. The AI-text detector couldn't run because the disk is full, so only facts and style were checked.";
  assert.equal(withToolNotices(honest, notices), honest);
});
