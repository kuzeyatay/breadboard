// The server-side /humanize loop behind "Rewrite naturally", artifacts, garden
// notes and Learn: a model writes, humanize_check judges, the model revises
// only what the check lists, at most three checks, and only clean paragraphs
// are adopted. The model and the check are both faked here.
import assert from "node:assert/strict";
import test from "node:test";

const { runHumanizeLoop, splitBlocks, assemble, MAX_CHECKS } = await import("../src/lib/humanizer/loop.ts");

const P0 = "In today's fast-paced world, regular exercise offers a multitude of benefits for adults of every age.";
const P1 = "Moreover, according to the World Health Organization, adults should do 150 minutes of activity each week.";
const DOC = `# Exercise\n\n${P0}\n\n\`\`\`sh\nnpm run build\n\`\`\`\n\n${P1}\n`;

function modelFrom(rounds) {
  const prompts = [];
  const fetcher = async (_url, init) => {
    const body = JSON.parse(init.body);
    prompts.push(body.messages[1].content);
    const answer = rounds[prompts.length - 1] ?? {};
    const content = Object.entries(answer).map(([id, text]) => `<p id="${id}">${text}</p>`).join("\n");
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  };
  return { fetcher, prompts };
}

/** A check that scores by keyword and flags a missing "World Health Organization". */
function fakeCheck() {
  const calls = [];
  const check = async ({ original, rewrite }) => {
    calls.push(rewrite);
    const before = splitBlocks(original);
    const after = splitBlocks(rewrite);
    const paragraphs = after.map((block, index) => {
      const flags = [];
      if (before[index].text.includes("World Health Organization") && !block.text.includes("World Health Organization")) {
        flags.push({ severity: "fact", code: "literal_removed", message: "missing", values: ["World Health Organization"] });
      }
      if (/\bnot\b/.test(block.text) && !/\bnot\b/.test(before[index].text)) {
        flags.push({ severity: "meaning", code: "negation_changed", message: "check", values: ["added: not"] });
      }
      const score = block.kind !== "prose" ? null : /fast-paced|Moreover|multitude/.test(block.text) ? 0.99 : 0.2;
      return { index, kind: block.kind, opening: "", words: 20, aiLikelihood: { original: 0.99, rewrite: score }, flags };
    });
    const revise = paragraphs.filter((p) => (p.aiLikelihood.rewrite ?? 0) > 0.5 || p.flags.some((f) => f.severity === "fact")).map((p) => p.index);
    const review = paragraphs.filter((p) => p.flags.some((f) => f.severity === "meaning")).map((p) => p.index);
    return {
      ok: true,
      report: {
        detectorAvailable: true, target: 0.5, overall: { original: 0.99, rewrite: revise.length ? 0.7 : 0.2 },
        paragraphs, documentFlags: [], revise, review, done: revise.length === 0,
        detector: { model: "fake", revision: "r", device: "cpu", unavailable: null },
      },
    };
  };
  return { check, calls };
}

test("blocks reassemble byte for byte, and only prose is rewritable", () => {
  const blocks = splitBlocks(DOC);
  assert.deepEqual(blocks.map((b) => [b.kind, b.rewritable]), [["heading", false], ["prose", true], ["code", false], ["prose", true]]);
  assert.equal(assemble(DOC, blocks, new Map()), DOC);
  const crlf = DOC.replace(/\n/g, "\r\n");
  assert.equal(assemble(crlf, splitBlocks(crlf), new Map()), crlf);
});

test("a clean rewrite is adopted after one check, code and headings untouched", async () => {
  const model = modelFrom([{ 1: "Exercise pays off at any age.  It does, honestly, for nearly everyone who tries it.", 3: "The World Health Organization's number is 150 minutes a week for adults." }]);
  const { check, calls } = fakeCheck();
  const result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: model.fetcher, check });
  assert.equal(result.ok, true);
  assert.match(result.rewrittenText, /^# Exercise\n\nExercise pays off/);
  assert.match(result.rewrittenText, /```sh\nnpm run build\n```/);
  assert.equal(model.prompts.length, 1);
  assert.equal(calls.length, 2, "one loop check plus the final verification");
  assert.deepEqual(result.detector && [result.detector.original, result.detector.rewrite], [0.99, 0.2]);
  assert.equal(result.chunks.rewritten, 2);
});

test("only the listed paragraphs are revised, and a dropped fact is restored or the original kept", async () => {
  const model = modelFrom([
    { 1: "Exercise pays off at any age, for nearly everyone who actually tries it.", 3: "The WHO says 150 minutes a week of activity is the target for adults." },
    { 3: "The World Health Organization says 150 minutes a week of activity is the target for adults." },
  ]);
  const { check } = fakeCheck();
  const result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: model.fetcher, check });
  assert.equal(result.ok, true);
  assert.match(model.prompts[1], /Paragraph 3/);
  assert.doesNotMatch(model.prompts[1], /Paragraph 1/);
  assert.match(model.prompts[1], /World Health Organization/);
  assert.match(result.rewrittenText, /The World Health Organization says 150 minutes/);
});

test("the loop stops after three checks and keeps the original where nothing passed", async () => {
  const stubborn = "Moreover, the WHO says adults should do 150 minutes of activity each and every week.";
  const model = modelFrom([{ 1: "Exercise pays off at any age, for nearly everyone who actually tries it.", 3: stubborn }, { 3: stubborn + " Really." }, { 3: stubborn + " Truly." }, { 3: "never asked" }]);
  const { check, calls } = fakeCheck();
  const result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: model.fetcher, check });
  assert.equal(model.prompts.length, MAX_CHECKS, "first write plus two revisions");
  assert.equal(calls.length, MAX_CHECKS + 1, "three loop checks plus the final verification");
  assert.match(result.rewrittenText, /Exercise pays off/);
  assert.ok(result.rewrittenText.includes(P1), "paragraph 3 never passed, so its original stays");
  assert.equal(result.chunks.reverted, 1);
});

test("a meaning flag is adopted only when the model confirms it", async () => {
  const negated = "Exercise is not optional at any age, and nearly everyone who tries it feels better.";
  const confirm = modelFrom([{ 1: negated, 3: "The World Health Organization's number is 150 minutes a week for adults." }, { 1: negated }]);
  let result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: confirm.fetcher, check: fakeCheck().check });
  assert.match(confirm.prompts[1], /meaning note/);
  assert.ok(result.rewrittenText.includes(negated));

  const silent = modelFrom([{ 1: negated, 3: "The World Health Organization's number is 150 minutes a week for adults." }, {}]);
  result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: silent.fetcher, check: fakeCheck().check });
  assert.ok(result.rewrittenText.includes(P0), "an unconfirmed meaning change keeps the original");
});

test("a model that breaks a list's shape or adds a blank line is ignored for that paragraph", async () => {
  const list = "- First item that explains the setup in some detail here\n- Second item that explains the result in some detail";
  const text = `${list}\n\n${P0}`;
  const model = modelFrom([{ 0: "First, the setup.\n\nThen the result, explained.", 1: "Exercise pays off at any age, for nearly everyone who actually tries it." }]);
  const result = await runHumanizeLoop({ requestId: "r", text, fetcher: model.fetcher, check: fakeCheck().check });
  assert.ok(result.rewrittenText.startsWith(list));
  assert.match(result.rewrittenText, /Exercise pays off/);
});

test("model and check failures are reported, never thrown, and cancel stops it", async () => {
  const down = async () => new Response("no", { status: 502 });
  let result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: down, check: fakeCheck().check });
  assert.deepEqual([result.ok, result.reason], [false, "inference_failed"]);

  const model = modelFrom([{ 1: "Exercise pays off at any age, for nearly everyone who actually tries it." }]);
  result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: model.fetcher,
    check: async () => ({ ok: false, reason: "unavailable", detail: "down" }) });
  assert.deepEqual([result.ok, result.reason], [false, "unavailable"]);

  const controller = new AbortController();
  controller.abort();
  const aborting = async (_url, init) => { if (init.signal.aborted) throw new Error("aborted"); return new Response("{}"); };
  result = await runHumanizeLoop({ requestId: "r", text: DOC, fetcher: aborting, check: fakeCheck().check, signal: controller.signal });
  assert.deepEqual([result.ok, result.reason], [false, "cancelled"]);
});

test("text with nothing to rewrite comes back unchanged without a model call", async () => {
  const model = modelFrom([]);
  const result = await runHumanizeLoop({ requestId: "r", text: "# Title\n\nShort.", fetcher: model.fetcher, check: fakeCheck().check });
  assert.equal(result.ok, true);
  assert.equal(result.rewrittenText, "# Title\n\nShort.");
  assert.equal(model.prompts.length, 0);
});

test("a check without the detector is never presented as done", async () => {
  const { presentHumanizerCheck } = await import("../src/lib/humanizer/check-presentation.ts");
  const report = {
    detectorAvailable: false, target: 0.5, overall: { original: null, rewrite: null },
    paragraphs: [{ index: 0, kind: "prose", opening: "x", words: 9, aiLikelihood: { original: null, rewrite: null }, flags: [] }],
    documentFlags: [], revise: [], review: [], done: true,
    detector: { model: "d", revision: "r", device: "", unavailable: { error: "detector_install_failed", detail: "not enough free disk space (3.9 GB free)" } },
  };
  const shown = presentHumanizerCheck(report);
  assert.equal(shown.done, false);
  assert.equal(shown.factsAndStyleClear, true);
  assert.ok(shown.next.startsWith("NO AI-LIKELIHOOD SCORES: not enough free disk space"));
  assert.ok(!shown.next.includes("Done."));
  assert.equal(presentHumanizerCheck({ ...report, detectorAvailable: true }).done, true);
});
