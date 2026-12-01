// A broad usefulness check on real chat turns, not hand-picked cases.
//
//   node --experimental-strip-types scripts/generative-ui/real-turns-eval.mjs \
//        --base-url http://127.0.0.1:<port>/v1 --turns <export.json> [--model id] [--out qa/generative-ui] [--limit N]
//
// Input: an export from export-real-turns.mjs. Every turn is replayed through
// what a chat turn runs today, in conversation order and with its earlier
// messages, so follow-ups are judged as follow-ups and the one-view-per-thread
// rule applies as it would have. Anything that would be shown is built,
// reviewed, and then classified by a separate judge call.
//
// It answers the question the labelled test set cannot: on the answers people
// actually got, how often does a companion appear now, and is what appears
// worth having? The export also records what the app attached at the time, so
// the report sets "then" beside "now" for the same turns.
//
// Pictures are decided but not fetched here (the labelled eval covers that).
// The report quotes real questions: it is written beside the other QA output
// and is not meant for the repository.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : fallback);
const baseUrl = flag("--base-url");
const turnsFile = flag("--turns");
if (!baseUrl || !turnsFile) {
  console.error("Usage: real-turns-eval.mjs --base-url <ChatMock /v1 URL> --turns <export.json> [--model id] [--out dir] [--limit N]");
  process.exit(2);
}
// --model builds (the app uses the user's fallback model); --check-model reviews and reads (the app uses their main model).
const model = flag("--model", "gpt-6.2-sol");
const checkModel = flag("--check-model", model);
// The judge is never the builder's model: it stands in for an independent reader.
const judgeModel = flag("--judge-model", "gpt-6.2-sol");
const limit = Number(flag("--limit", "0"));
const outDir = path.resolve(flag("--out", path.join(here, "..", "..", "..", "qa", "generative-ui")));
fs.mkdirSync(outDir, { recursive: true });

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bb-real-turns-"));
process.env.OPENAI_LOCAL_BASE_URL = baseUrl;
register(pathToFileURL(path.join(here, "..", "learn-worker-import-hook.mjs")));
const lib = (file) => pathToFileURL(path.join(here, "..", "..", "src", "lib", file)).href;
const answers = await import(lib("generative-ui/interactive-answers.ts"));
const rules = await import(lib("generative-ui/companion-decision.ts"));
const { interactiveGate, questionGate } = await import(lib("generative-ui/openui-program.ts"));

async function chat(messages, effort = "medium") {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
      body: JSON.stringify({ model: judgeModel, messages, stream: false, reasoning_effort: effort }), signal: AbortSignal.timeout(180_000),
    });
    if (response.ok) return (await response.json()).choices?.[0]?.message?.content ?? "";
    // The provider's rate limit: wait and go on rather than lose the run.
    if (response.status === 429 && attempt < 4) { await new Promise((resolve) => setTimeout(resolve, 30_000 * (attempt + 1))); continue; }
    throw new Error(`http_${response.status}`);
  }
}

async function judge(question, answer, program) {
  const reply = await chat([
    { role: "system", content: answers.readerGradePrompt() },
    { role: "user", content: `USER ASKED\n${question.slice(0, 3000)}\n\nANSWER (shown directly above the companion)\n${answer.slice(0, 6000)}\n\nCOMPANION\n${program}` },
  ]);
  const { usefulness, rest } = rules.parseUsefulness(reply.trim());
  return { usefulness: usefulness ?? "UNREADABLE", why: rest.trim().split("\n")[0]?.slice(0, 240) ?? "" };
}

const withRetry = async (work) => {
  for (let attempt = 0; ; attempt += 1) {
    try { return await work(); } catch (error) {
      if (!/429/.test(String(error)) || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 30_000 * (attempt + 1)));
    }
  }
};

async function runTurn(turn, recent) {
  const row = { id: turn.id, question: turn.question.replace(/\s+/g, " ").slice(0, 160), was: turn.was, wasShown: turn.was.status === "ready" ? turn.was.kind : null };
  try {
    if (!questionGate(turn.question).ok || !interactiveGate(turn.question, turn.answer).ok) { row.now = "none"; row.reason = "gate"; return row; }
    // The agent drew this answer's visual itself (its own visualizer or diagram): the companion steps aside, as in the app.
    if (turn.was.reason === "agent_visual") { row.now = "none"; row.reason = "agent_visual"; return row; }
    // The answer already carried its own cards: they are its companion.
    if (turn.hadCards) { row.now = "none"; row.reason = "answer_has_cards"; return row; }
    const input = { model: checkModel, question: turn.question, transcript: turn.transcript, recentView: recent.view, recentPhotos: recent.photos, gardens: false };
    let decision = rules.viewRuledOut(turn.question) ? { kind: "none", reason: rules.viewRuledOut(turn.question) } : await withRetry(() => answers.decideCompanion(input));
    if (decision.kind === "none" || decision.kind === "photos") decision = await withRetry(() => answers.decideCompanion({ ...input, answer: turn.answer }));
    row.decided = decision.kind;
    row.reason = decision.reason ?? decision.value ?? null;
    if (decision.kind === "photos" && !(decision.photos ?? []).length && (decision.figures ?? []).length) {
      // No Garden here: a figure subject becomes a drawn figure, as in a chat without documents.
      decision = { kind: "view", value: "figure", does: `see this drawn: ${decision.figures.join("; ")}` };
    }
    if (decision.kind === "view") {
      const built = await withRetry(() => answers.generateView({ checkModel, model: answers.builderFor(decision.value, rules.asksToSee(turn.question), model, checkModel), key: `real:${turn.id}`,  brief: answers.briefFor(turn.transcript, turn.question, turn.answer, [], decision), pictureUrls: [], value: decision.value, announce: false,
        ...(rules.asksToSee(turn.question) ? { askedReader: { question: turn.question, answer: turn.answer } } : { secondOpinion: { question: turn.question, answer: turn.answer } }) }));
      if (built && "program" in built) {
        row.now = "view"; row.value = decision.value; row.review = built.usefulness; row.program = built.program;
        row.judged = await withRetry(() => judge(turn.question, turn.answer, built.program));
      } else { row.now = "none"; row.reason = built ? `withheld: ${built.dropped}` : "withheld: invalid"; }
    } else if (decision.kind === "photos") { row.now = "photos"; row.names = decision.photos ?? []; }
    else if (decision.kind === "gadget") row.now = "gadget";
    else row.now = "none";
  } catch (error) {
    row.now = "error"; row.reason = error instanceof Error ? error.message : String(error);
  }
  return row;
}

let turns = JSON.parse(fs.readFileSync(turnsFile, "utf8"));
if (limit > 0) turns = turns.slice(-limit);
const threads = [...Map.groupBy(turns, (turn) => turn.conversation).values()].map((list) => list.sort((a, b) => a.position - b.position));
console.log(`Replaying ${turns.length} real turns from ${threads.length} conversations with ${model}…`);
const rows = [];
let next = 0;
await Promise.all(Array.from({ length: 3 }, async () => {
  for (;;) {
    const thread = threads[next++];
    if (!thread) return;
    // Within a conversation the turns run in order: what one turn got decides what the next may get.
    let recent = { view: false, photos: false };
    let lastPosition = null;
    for (const turn of thread) {
      // Only an answer directly before this one counts as "recent".
      if (lastPosition === null || turn.position - lastPosition > 2) recent = { view: false, photos: false };
      const row = await runTurn(turn, recent);
      rows.push(row);
      recent = { view: row.now === "view", photos: row.now === "photos" };
      lastPosition = turn.position;
      console.log(`  ${String(row.id).padEnd(9)} then ${String(row.wasShown ?? "nothing").padEnd(8)} now ${String(row.now).padEnd(7)}${row.judged ? ` judged ${row.judged.usefulness}` : ""}  ${row.question.slice(0, 70)}`);
    }
  }
}));
rows.sort((a, b) => a.id - b.id);

const ok = rows.filter((row) => row.now !== "error");
const count = (list, test) => list.filter(test).length;
const percent = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : "n/a");
const shownThen = count(ok, (row) => row.wasShown);
const shownNow = count(ok, (row) => row.now !== "none");
const viewsNow = ok.filter((row) => row.now === "view");
const useless = viewsNow.filter((row) => !rules.shownWhen(row.judged.usefulness));
const cell = (text) => String(text ?? "").replace(/[&<>|]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "|": "/" }[char]));
const lines = [
  `# Real turns: what the app attached then, and what it would attach now`,
  ``,
  `${ok.length} real answers from ${threads.length} conversations, replayed with \`${model}\` on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC${rows.length - ok.length ? ` (${rows.length - ok.length} more failed and are left out)` : ""}.`,
  ``,
  `| | Then | Now |`,
  `|---|---:|---:|`,
  `| Answers that got a companion | ${shownThen} (${percent(shownThen, ok.length)}) | ${shownNow} (${percent(shownNow, ok.length)}) |`,
  `| ...an interactive view | ${count(ok, (row) => row.wasShown === "view")} | ${viewsNow.length} |`,
  `| ...photos | ${count(ok, (row) => row.wasShown === "photos")} | ${count(ok, (row) => row.now === "photos")} |`,
  `| ...a gadget | ${count(ok, (row) => row.wasShown === "gadget")} | ${count(ok, (row) => row.now === "gadget")} |`,
  `| Answers left as text | ${ok.length - shownThen} | ${ok.length - shownNow} |`,
  ``,
  `Of the ${viewsNow.length} views that would be shown now, a separate judge classed ${viewsNow.length - useless.length} as essential or helpful and ${useless.length} as redundant, decorative or confusing.`,
  `Of the ${count(ok, (row) => row.wasShown === "view")} answers that had a view then, ${count(ok, (row) => row.wasShown === "view" && row.now === "none")} are plain text now.`,
  ``,
  `## Views that would be shown now`,
  ``,
  `| Question | Purpose | In-app review | Judge | Judge's reason |`,
  `|---|---|---|---|---|`,
  ...viewsNow.map((row) => `| ${cell(row.question)} | ${row.value ?? ""} | ${row.review ?? ""} | ${row.judged.usefulness} | ${cell(row.judged.why)} |`),
  ``,
  `## Every turn`,
  ``,
  `| Question | Then | Now | Why |`,
  `|---|---|---|---|`,
  ...rows.map((row) => `| ${cell(row.question)} | ${row.wasShown ?? "text"} | ${row.now === "none" ? "text" : row.now} | ${cell(row.reason ?? (row.names ?? []).join(", "))} |`),
  ``,
];
fs.writeFileSync(path.join(outDir, "real-turns-report.md"), lines.join("\n"));
fs.writeFileSync(path.join(outDir, "real-turns-results.json"), JSON.stringify({ model, rows: rows.map((row) => ({ ...row, build: row.program ? { outcome: "shown", program: row.program } : undefined, id: `real-${row.id}` })) }, null, 1));
console.log(`\nThen: ${shownThen} of ${ok.length} answers got a companion. Now: ${shownNow}. Views now: ${viewsNow.length}, judged useless: ${useless.length}. Errors: ${rows.length - ok.length}.`);
console.log(`Report: ${path.join(outDir, "real-turns-report.md")}`);
