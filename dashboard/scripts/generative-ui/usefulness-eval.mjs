// Usefulness QA for chat companions (interactive views, photo strips, gadgets).
//
//   node --experimental-strip-types scripts/generative-ui/usefulness-eval.mjs \
//        --base-url http://127.0.0.1:<port>/v1 [--model gpt-6.2-sol] [--only id,id] [--skip-build] \
//        [--baseline real-turns.json] [--out qa/generative-ui]
//
// It replays a labelled set of turns (scripts/generative-ui/usefulness-testset.json:
// real questions where a view was built and added nothing, plus written cases
// for calculators, charts, quizzes and photos) through exactly what a chat turn
// runs, and reports three things:
//
//   1. DECISION  — did the turn get the kind of companion it should (none,
//      view, photos, gadget)? The number that matters most is how many turns
//      that should get nothing got something.
//   2. USEFULNESS — every view that would be shown is built, passed through
//      the in-app review, and then classified by a separate judge call with
//      the same rubric (ESSENTIAL, HELPFUL, REDUNDANT, DECORATIVE, CONFUSING).
//      A shown view judged below HELPFUL is a failure.
//   3. PHOTOS — for photo cases, the photos actually found, written to an
//      HTML sheet to look at, with the share of names that got one.
//
// --baseline takes views that were really shown before (an export with
// question, answer and program) and classifies them with the same judge, so
// "before" and "after" are measured the same way.
//
// The run exits 1 when a gate fails: an unwanted companion rate above 10%, a
// missed wanted companion rate above 34%, any shown view judged useless, or
// any shown picture that does not load.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : fallback;
};
const baseUrl = flag("--base-url");
if (!baseUrl) {
  console.error("Usage: usefulness-eval.mjs --base-url <ChatMock /v1 URL> [--model id] [--only id,id] [--skip-build] [--baseline file] [--out dir]");
  process.exit(2);
}
// --model builds (the app uses the user's fallback model); --check-model reviews and reads (the app uses their main model).
const model = flag("--model", "gpt-6.2-sol");
const checkModel = flag("--check-model", model);
// The judge is never the builder's model: it stands in for an independent reader.
const judgeModel = flag("--judge-model", "gpt-6.2-sol");
const only = flag("--only", "").split(",").filter(Boolean);
const skipBuild = argv.includes("--skip-build");
const baselineFile = flag("--baseline", "");
// The Garden content directory (QUARTZ_CONTENT_PATH); cases that read the user's own documents are skipped without it.
const contentPath = flag("--content", process.env.QUARTZ_CONTENT_PATH ?? "");
const outDir = path.resolve(flag("--out", path.join(here, "..", "..", "..", "qa", "generative-ui")));
fs.mkdirSync(outDir, { recursive: true });

// The pipeline module opens the database on import; give it a throwaway one.
process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bb-usefulness-"));
process.env.OPENAI_LOCAL_BASE_URL = baseUrl;
register(pathToFileURL(path.join(here, "..", "learn-worker-import-hook.mjs")));
const lib = (file) => pathToFileURL(path.join(here, "..", "..", "src", "lib", file)).href;
const answers = await import(lib("generative-ui/interactive-answers.ts"));
const rules = await import(lib("generative-ui/companion-decision.ts"));
const { findPhotos, imageLoads } = await import(lib("generative-ui/companion-photos.ts"));
const { searchImages } = await import(lib("hermes/image-search-service.ts"));

async function chat(messages, effort = "low") {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
    body: JSON.stringify({ model: judgeModel, messages, stream: false, reasoning_effort: effort }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`http_${response.status}`);
  return (await response.json()).choices?.[0]?.message?.content ?? "";
}

/** The judge sees what the reader sees and nothing of the pipeline's reasoning. */
async function judge(question, answer, program) {
  const reply = await chat([
    { role: "system", content: answers.readerGradePrompt() },
    { role: "user", content: `USER ASKED\n${question.slice(0, 3000)}\n\nANSWER (shown directly above the companion)\n${answer.slice(0, 6000)}\n\nCOMPANION\n${program}` },
  ], "medium");
  const { usefulness, rest } = rules.parseUsefulness(reply.trim());
  return { usefulness: usefulness ?? "UNREADABLE", why: rest.trim().split("\n")[0]?.slice(0, 240) ?? "" };
}

async function pool(items, size, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index], index);
    }
  }));
  return results;
}

const webSearch = async (query) => (await searchImages({ query, count: 4, safe: "medium" })).display.items;

async function runCase(testCase) {
  const row = { id: testCase.id, expect: testCase.expect, note: testCase.note, question: testCase.question };
  const caseStarted = Date.now();
  try {
    // As in a chat: a question that rules a view out is routed once, with the
    // answer; otherwise from the question first and again with the answer if
    // the first look said none.
    const input = { model: checkModel, question: testCase.question, transcript: "", recentView: testCase.recentView === true, gardens: Boolean(contentPath && testCase.gardens) };
    let decision = rules.viewRuledOut(testCase.question)
      ? { kind: "none", reason: rules.viewRuledOut(testCase.question) }
      : await answers.decideCompanion(input);
    if (decision.kind === "none" && testCase.answer.trim().length >= 160) {
      decision = await answers.decideCompanion({ ...input, answer: testCase.answer });
    } else if (decision.kind === "photos" && testCase.answer) {
      decision = await answers.decideCompanion({ ...input, answer: testCase.answer });
    }
    row.decision = decision;
    row.kind = decision.kind;
    row.decideSeconds = Math.round((Date.now() - caseStarted) / 1000);
    if (skipBuild) return row;
    if (decision.kind === "photos") {
      row.names = [...(decision.figures ?? []), ...(decision.photos ?? [])];
      const gardenSearch = contentPath && testCase.gardens
        ? answers.gardenFigureSearch(contentPath, testCase.gardens.map((slug) => ({ slug, name: slug })))
        : undefined;
      // As in a chat: find candidates, then keep only those the relevance check accepts.
      row.candidates = await findPhotos({ names: decision.photos ?? [], figures: decision.figures ?? [], gardenSearch, webSearch });
      row.photos = await answers.relevantPhotos(model, testCase.question, testCase.answer, row.candidates);
      // What the reader would actually see: a picture that does not load is a blank box.
      row.broken = [];
      for (const photo of row.photos) {
        const loads = photo.url.startsWith("/")
          ? Boolean(contentPath) && fs.existsSync(path.join(contentPath, decodeURIComponent(photo.url)))
          : await imageLoads(photo.url);
        if (!loads) row.broken.push(photo.url);
      }
      if (!row.photos.length) row.kind = "none";
    }
    if (decision.kind === "view") {
      const brief = answers.briefFor("", testCase.question, testCase.answer, [], decision);
      const buildStarted = Date.now();
      const built = await answers.generateView({ checkModel, model: answers.builderFor(decision.value, rules.asksToSee(testCase.question), model, checkModel),
        key: `eval:${testCase.id}`,  brief, pictureUrls: [], value: decision.value,
        // As in a chat: a view nobody asked for also has to pass a second reader.
        ...(rules.asksToSee(testCase.question) ? { askedReader: { question: testCase.question, answer: testCase.answer } } : { secondOpinion: { question: testCase.question, answer: testCase.answer } }),
      });
      row.buildSeconds = Math.round((Date.now() - buildStarted) / 1000);
      if (!built) row.build = { outcome: "invalid" };
      else if ("dropped" in built) row.build = { outcome: "dropped", why: built.dropped, review: built.usefulness };
      else {
        row.build = { outcome: "shown", review: built.usefulness, program: built.program };
        row.judged = await judge(testCase.question, testCase.answer, built.program);
      }
      // What the reader ends up with.
      if (row.build.outcome !== "shown") row.kind = "none";
    }
  } catch (error) {
    row.error = error instanceof Error ? error.message : String(error);
  }
  return row;
}

// A partial rerun (--only) replaces those rows in the last full run instead of discarding it.
const resultsFile = path.join(outDir, "usefulness-results.json");
const previous = only.length && fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, "utf8")).rows ?? [] : [];
const testset = JSON.parse(fs.readFileSync(path.join(here, "usefulness-testset.json"), "utf8"))
  .filter((testCase) => !only.length || only.includes(testCase.id))
  .filter((testCase) => !testCase.gardens || (contentPath && testCase.gardens.every((slug) => fs.existsSync(path.join(contentPath, slug)))));
console.log(`Replaying ${testset.length} turns with ${model}…`);
// --parallel 1 keeps the load on a gateway that someone else is using to a single call at a time.
const parallel = Math.max(1, Number(flag("--parallel", "3")) || 3);
const fresh = await pool(testset, parallel, async (testCase) => {
  const row = await runCase(testCase);
  const shown = row.error ? `ERROR ${row.error}` : row.kind + (row.decision?.kind !== row.kind ? ` (decided ${row.decision.kind})` : "");
  console.log(`  ${row.error || !row.expect.includes(row.kind) ? "✗" : "✓"} ${row.id.padEnd(18)} want ${row.expect.join("|").padEnd(11)} got ${shown}${row.judged ? ` · judged ${row.judged.usefulness}` : ""}${row.buildSeconds !== undefined ? ` · built in ${row.buildSeconds}s` : ""}`);
  return row;
});

// The baseline is judged once and kept: it does not change with the code.
const baselineStore = path.join(outDir, "usefulness-baseline.json");
const rows = [...previous.filter((row) => !fresh.some((other) => other.id === row.id)), ...fresh];
let baseline = fs.existsSync(baselineStore) ? JSON.parse(fs.readFileSync(baselineStore, "utf8")) : null;
if (baselineFile) {
  const shownBefore = JSON.parse(fs.readFileSync(baselineFile, "utf8")).filter((row) => row.program && row.status === "ready");
  console.log(`Judging ${shownBefore.length} views shown before this change…`);
  baseline = await pool(shownBefore, 3, async (row) => ({
    id: row.id, question: row.question.replace(/\s+/g, " ").slice(0, 140), shape: rules.viewUselessness(row.program),
    ...(await judge(row.question, row.answer, row.program).catch((error) => ({ usefulness: "ERROR", why: String(error) }))),
  }));
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const ok = rows.filter((row) => !row.error);
const wantsNothing = ok.filter((row) => row.expect.length === 1 && row.expect[0] === "none");
const wantsSomething = ok.filter((row) => !row.expect.includes("none"));
const unwanted = wantsNothing.filter((row) => row.kind !== "none");
const missed = wantsSomething.filter((row) => !row.expect.includes(row.kind));
const shown = ok.filter((row) => row.build?.outcome === "shown");
const uselessShown = shown.filter((row) => !rules.shownWhen(row.judged.usefulness));
const photoRows = ok.filter((row) => row.names);
const named = photoRows.reduce((sum, row) => sum + row.names.length, 0);
const pictured = photoRows.reduce((sum, row) => sum + new Set(row.photos.map((photo) => photo.subject)).size, 0);
const fromGarden = photoRows.reduce((sum, row) => sum + row.photos.filter((photo) => photo.from === "garden").length, 0);
const rejectedPhotos = (row) => row.candidates.filter((photo) => !row.photos.includes(photo));
const notFound = (row) => row.names.filter((name) => !row.candidates.some((photo) => photo.subject === name));
const rejected = photoRows.reduce((sum, row) => sum + rejectedPhotos(row).length, 0);
const cell = (text) => escapeHtml(text).replace(/\|/g, "/");
const brokenPhotos = photoRows.reduce((sum, row) => sum + (row.broken?.length ?? 0), 0);
const tally = (list, key) => list.reduce((counts, item) => ({ ...counts, [key(item)]: (counts[key(item)] ?? 0) + 1 }), {});
const percent = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : "n/a");
const rate = (part, whole) => (whole ? part / whole : 0);

const gates = [
  ["Unwanted companions (turns that should get nothing) at most 10%", rate(unwanted.length, wantsNothing.length) <= 0.1, `${unwanted.length} of ${wantsNothing.length}`],
  ["Missed companions (turns that should get one) at most 34%", rate(missed.length, wantsSomething.length) <= 0.34, `${missed.length} of ${wantsSomething.length}`],
  ...(skipBuild ? [] : [["No shown view judged REDUNDANT, DECORATIVE or CONFUSING", uselessShown.length === 0, `${uselessShown.length} of ${shown.length}`]]),
  ...(skipBuild ? [] : [["Every shown picture loads", brokenPhotos === 0, `${brokenPhotos} broken`]]),
  ["No errors", rows.length === ok.length, `${rows.length - ok.length} of ${rows.length}`],
];

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
const lines = [
  `# Companion usefulness QA`,
  ``,
  `Model \`${model}\`, ${rows.length} turns, ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`,
  ``,
  `## Gates`,
  ``,
  ...gates.map(([name, pass, detail]) => `- ${pass ? "PASS" : "FAIL"}: ${name} (${detail})`),
  ``,
  `## Decision`,
  ``,
  `| Turn | Want | Got | Why |`,
  `|---|---|---|---|`,
  ...rows.map((row) => `| ${row.id} | ${row.expect.join(" or ")} | ${row.error ? `error: ${row.error}` : `${row.expect.includes(row.kind) ? "" : "**"}${row.kind}${row.expect.includes(row.kind) ? "" : "**"}`} | ${escapeHtml(row.decision?.reason ?? row.decision?.does ?? (row.names ? row.names.join(", ") : "")).replace(/\|/g, "/")}${row.build && row.build.outcome !== "shown" ? ` (built, then ${row.build.outcome}: ${escapeHtml(row.build.why ?? "").replace(/\|/g, "/")})` : ""} |`),
  ``,
];
const builds = ok.filter((row) => row.buildSeconds !== undefined).map((row) => row.buildSeconds).sort((a, b) => a - b);
if (!skipBuild && builds.length) {
  lines.push(`## How long a view takes to build and review`, ``,
    `${builds.length} views: median ${builds[Math.floor(builds.length / 2)]} s, fastest ${builds[0]} s, slowest ${builds[builds.length - 1]} s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.`, ``);
}
if (!skipBuild) {
  lines.push(`## Usefulness of the views that would be shown`, ``, `| Turn | In-app review | Judge | Judge's reason |`, `|---|---|---|---|`,
    ...shown.map((row) => `| ${row.id} | ${row.build.review ?? "not graded"} | ${row.judged.usefulness} | ${escapeHtml(row.judged.why).replace(/\|/g, "/")} |`), ``,
    `## Photos`, ``, `${pictured} of ${named} subjects got a picture (${percent(pictured, named)}); ${fromGarden} pictures came from the user's own Garden documents; the relevance check rejected ${rejected} found candidates. Look at them: \`photos.html\`.`, ``,
    `| Turn | Shown (source) | Rejected or not found |`, `|---|---|---|`,
    ...photoRows.map((row) => `| ${row.id} | ${row.photos.map((photo) => `${cell(photo.name)} (${photo.from})`).join("; ")} | ${[...rejectedPhotos(row).map((photo) => `rejected: ${cell(photo.name)} (${photo.from})`), ...notFound(row).map((name) => `not found: ${cell(name)}`)].join("; ")} |`), ``);
}
if (baseline) {
  const counts = tally(baseline, (row) => row.usefulness);
  const useless = baseline.filter((row) => !rules.shownWhen(row.usefulness)).length;
  lines.push(`## Before: views that were really shown`, ``,
    `${baseline.length} views, judged with the same rubric: ${rules.USEFULNESS_CLASSES.map((name) => `${name} ${counts[name] ?? 0}`).join(", ")}. ${useless} of ${baseline.length} (${percent(useless, baseline.length)}) added nothing or confused. The shape check alone (no model) catches ${baseline.filter((row) => row.shape).length} of them.`, ``,
    `| Question | Judge | Shape check | Judge's reason |`, `|---|---|---|---|`,
    ...baseline.map((row) => `| ${escapeHtml(row.question).replace(/\|/g, "/")} | ${row.usefulness} | ${row.shape ?? ""} | ${escapeHtml(row.why).replace(/\|/g, "/")} |`), ``);
}
fs.writeFileSync(path.join(outDir, "usefulness-report.md"), lines.join("\n"));
fs.writeFileSync(path.join(outDir, "usefulness-results.json"), JSON.stringify({ model, rows }, null, 1));
if (baseline) fs.writeFileSync(baselineStore, JSON.stringify(baseline, null, 1));
if (photoRows.length) {
  fs.writeFileSync(path.join(outDir, "photos.html"), `<!doctype html><meta charset="utf-8"><title>Photo strips</title>
<style>body{font:14px system-ui;margin:24px;max-width:1100px}section{margin:0 0 32px}.strip{display:flex;gap:12px;flex-wrap:wrap}figure{margin:0;width:220px}img{width:220px;height:165px;object-fit:cover;border-radius:14px;background:#eee}figcaption{font-size:12px;color:#555;margin-top:4px}.missing{color:#a33}</style>
${photoRows.map((row) => `<section><h3>${escapeHtml(row.question)}</h3><div class="strip">${row.photos.map((photo) => `<figure><img src="${escapeHtml(photo.url)}" referrerpolicy="no-referrer"><figcaption>${escapeHtml(photo.name)}<br><small>${escapeHtml(photo.from)} · ${escapeHtml(photo.source ?? "")}</small></figcaption></figure>`).join("")}</div>
<p class="missing">${escapeHtml([...notFound(row).map((name) => `nothing found: ${name}`), ...rejectedPhotos(row).map((photo) => `rejected as not relevant: ${photo.name} (${photo.from})`)].join(" · "))}</p></section>`).join("\n")}`);
}

console.log(`\n${gates.map(([name, pass, detail]) => `${pass ? "PASS" : "FAIL"}  ${name} (${detail})`).join("\n")}`);
console.log(`\nReport: ${path.join(outDir, "usefulness-report.md")}`);
process.exit(gates.every(([, pass]) => pass) ? 0 : 1);
