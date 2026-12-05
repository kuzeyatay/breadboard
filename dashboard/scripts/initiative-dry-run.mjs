#!/usr/bin/env node
// Run one initiative pass and print what Breadboard would have texted, without
// sending anything.
//
//   node --experimental-strip-types --import ./scripts/learn-worker-import-hook.mjs
//     scripts/initiative-dry-run.mjs [--user <id>] [--json] [--subjects-only] [--brief]
//
// Run it from the dashboard folder while Breadboard is open. It talks to the
// app's local model server; if that is not on the default port, pass its
// address in OPENAI_LOCAL_BASE_URL (for example http://127.0.0.1:64689/v1).
//
// --brief writes today's morning brief instead of looking for a discovery.
// --rescout chooses subjects afresh even when nothing new has come in.
// --subjects-only stops before research: it shows which subjects Breadboard
// thinks are worth looking into, for one background-model call.
//
// It uses the real models and the real data, so it spends a little of the
// allowance: up to a handful of background-model calls and up to two research
// turns on the main model. Findings are saved as candidates, so they also show
// under Settings → Telegram → "What it would have sent".
//
// The point is to judge quality before switching sending on: run it a few
// times over a few days and read the messages cold.

import process from "node:process";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const asJson = args.includes("--json");

const { runInitiativePass } = await import("../src/lib/initiative/engine.ts");
const { getInitiativeStore, initiativeDeps } = await import("../src/lib/initiative/runtime.ts");
const { getTelegramStore } = await import("../src/lib/telegram/instance.ts");

const userId = Number(flag("--user") ?? getTelegramStore().settings().ownerUserId ?? 0);
if (!Number.isSafeInteger(userId) || userId < 1) {
  console.error("No user: link Telegram first, or pass --user <id>.");
  process.exit(2);
}

const started = Date.now();
const deps = initiativeDeps();
if (args.includes("--brief")) {
  const { runMorningBrief } = await import("../src/lib/initiative/engine.ts");
  const brief = await runMorningBrief(userId, deps, { dryRun: true, force: true });
  console.log(`\nMorning brief: ${brief.outcome}${brief.reason ? ` (${brief.reason})` : ""}\n`);
  if (brief.message) {
    console.log(brief.message.split("\n").map((row) => `  ${row}`).join("\n"), "\n");
  }
  process.exit(0);
}
if (args.includes("--subjects-only")) deps.research = async () => "runtime_off";
const result = await runInitiativePass(userId, deps, {
  dryRun: true,
  force: true,
  rescout: args.includes("--rescout"),
});

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

const line = (label, value) => console.log(`${label.padEnd(18)} ${value}`);
console.log("");
line("Outcome", result.outcome + (result.reason ? ` (${result.reason})` : ""));
if (result.reason === "runtime_off" && !args.includes("--subjects-only")) {
  console.log(
    "\nResearch runs as an agent turn, which needs the app's agent runtime; this script\n" +
    "has no connection to it. Use Settings → Telegram → Look now to run a full pass in the app.",
  );
}
line("New signals", result.trace.newSignals);
line("Background calls", result.backgroundCalls);
line("Research turns", result.researchTurns);
line("Took", `${Math.round((Date.now() - started) / 1000)}s`);

if (result.trace.candidates.length) {
  console.log("\nSubjects it thought worth looking into:");
  for (const candidate of result.trace.candidates) {
    console.log(`  [${candidate.priority ?? 0}] ${candidate.title}`);
    console.log(`      ${candidate.question ?? ""}`);
  }
}
if (result.trace.researched.length) {
  console.log("\nWhat it looked into:");
  for (const entry of result.trace.researched) {
    const verdict = entry.rejected ? `not sent: ${entry.rejected}` : "passed";
    const score = entry.total === null ? "" : ` score ${entry.total}/10 ${JSON.stringify(entry.scores)}`;
    console.log(`  ${entry.key}: ${verdict}${score}`);
    if (entry.claim) console.log(`      ${entry.claim}`);
  }
}
if (result.message) {
  console.log("\nThe message it would have sent:\n");
  console.log(result.message.split("\n").map((row) => `  ${row}`).join("\n"));
} else {
  console.log("\nIt would have stayed quiet.");
}
const watching = getInitiativeStore().listItems(userId, "open");
if (watching.length) {
  console.log(`\nNow watching ${watching.length} subject(s): ${watching.slice(0, 8).map((item) => item.key).join(", ")}`);
}
console.log("");
process.exit(0);
