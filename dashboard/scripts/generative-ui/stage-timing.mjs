// Where the wait between an answer and its companion goes.
//
//   node --experimental-strip-types scripts/generative-ui/stage-timing.mjs \
//        --base-url http://127.0.0.1:<port>/v1 --turns <export.json> --ids 123,456 [--garden slug]
//
// Runs what a chat turn runs for the given real turns and prints how long each
// step took: every model call (named by what it is for), the Garden figure
// search and the web lookups. Timings and counts only; no question text.
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : fallback);
const baseUrl = flag("--base-url");
// --model builds (the app uses the user's fallback model); --check-model reviews and reads (the app uses their main model).
const model = flag("--model", "gpt-6.2-sol");
const checkModel = flag("--check-model", model);
// The judge is never the builder's model: it stands in for an independent reader.
const judgeModel = flag("--judge-model", "gpt-6.2-sol");
const ids = new Set(flag("--ids", "").split(",").filter(Boolean).map(Number));
const gardenSlug = flag("--garden", "");
process.env.OPENAI_LOCAL_BASE_URL = baseUrl;

const calls = [];
const realFetch = globalThis.fetch;
const KINDS = [["You decide whether", "decide"], ["You choose which found pictures", "pick pictures"], ["You grade a companion", "second reader"], ["You are checking a companion view", "review"]];
globalThis.fetch = async (url, init) => {
  const started = performance.now();
  let label = new URL(String(url)).host;
  if (String(url).includes("/chat/completions")) {
    const body = JSON.parse(init.body);
    const system = body.messages[0]?.content ?? "";
    label = (KINDS.find(([start]) => system.includes(start)) ?? [null, body.messages.length > 2 ? "build (repair)" : "build"])[1];
    label += ` [${body.reasoning_effort ?? "default"}, ${Math.round(JSON.stringify(body.messages).length / 4000)}k tokens in]`;
  }
  try { return await realFetch(url, init); } finally { calls.push({ label, ms: Math.round(performance.now() - started) }); }
};

register(pathToFileURL(path.join(here, "..", "learn-worker-import-hook.mjs")));
const lib = (file) => pathToFileURL(path.join(here, "..", "..", "src", "lib", file)).href;
const answers = await import(lib("generative-ui/interactive-answers.ts"));
const rules = await import(lib("generative-ui/companion-decision.ts"));
const photos = await import(lib("generative-ui/companion-photos.ts"));

const timed = async (name, work) => { const started = performance.now(); const result = await work(); console.log(`  ${name.padEnd(34)} ${String(Math.round(performance.now() - started)).padStart(6)} ms`); return result; };
const turns = JSON.parse(fs.readFileSync(flag("--turns"), "utf8")).filter((turn) => ids.has(turn.id));
for (const turn of turns) {
  calls.length = 0;
  console.log(`turn ${turn.id}`);
  const started = performance.now();
  const input = { model: checkModel, question: turn.question, transcript: turn.transcript, recentView: false, recentPhotos: false, gardens: Boolean(gardenSlug) };
  let decision = await timed("decide (question only)", () => answers.decideCompanion(input));
  if (decision.kind === "none" || decision.kind === "photos") decision = await timed("decide (with the answer)", () => answers.decideCompanion({ ...input, answer: turn.answer }));
  console.log(`  -> ${decision.kind}${decision.value ? ` (${decision.value})` : ""}`);
  if (decision.kind === "photos" || (decision.figures ?? []).length) {
    const gardenSearch = gardenSlug ? answers.gardenFigureSearch(process.env.QUARTZ_CONTENT_PATH, [{ slug: gardenSlug, name: gardenSlug }]) : undefined;
    const names = rules.photoNames(decision.photos ?? [], turn.question, turn.answer);
    const candidates = await timed("find pictures", () => photos.findPhotos({ names, figures: decision.figures ?? [], gardenSearch }));
    const found = candidates.length ? await timed("pick pictures", () => answers.relevantPhotos(model, turn.question, turn.answer, candidates)) : [];
    console.log(`  -> ${candidates.length} candidates, ${found.length} kept`);
  }
  if (decision.kind === "view") {
    const built = await timed("build + review (+ second reader)", () => answers.generateView({ checkModel, model: answers.builderFor(decision.value, rules.asksToSee(turn.question), model, checkModel),
      key: `timing:${turn.id}`,  brief: answers.briefFor(turn.transcript, turn.question, turn.answer, [], decision), pictureUrls: [], value: decision.value, announce: false,
      ...(rules.asksToSee(turn.question) ? { askedReader: { question: turn.question, answer: turn.answer } } : { secondOpinion: { question: turn.question, answer: turn.answer } }),
    }));
    console.log(`  -> ${built && "program" in built ? "shown" : "withheld"}`);
  }
  console.log(`  total ${Math.round(performance.now() - started)} ms; calls:`);
  for (const call of calls) console.log(`     ${String(call.ms).padStart(6)} ms  ${call.label}`);
}
process.exit(0);
