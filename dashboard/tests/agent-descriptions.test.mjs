import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const dashboardRoot = path.resolve(import.meta.dirname, "..");
const source = (relative) => fs.readFileSync(path.join(dashboardRoot, relative), "utf8");

test("the Agents picker explains every first-party agent in user-facing terms", () => {
  const hub = source("src/app/components/hermes/command-hub.tsx");
  for (const description of [
    "Research an idea, plan experiments, and produce a report you can review",
    "Clicks, types, and completes visual tasks",
    "Browse websites, fill forms, and gather information",
    "Search social platforms, video sites, GitHub, and the web for answers with sources",
    "Investigate a question through several rounds of web research and get a report with sources",
    "Investigate a complex problem and map its questions, findings, and suggested changes",
    "Draft posts for each social platform. Review them before choosing what to schedule",
    "Reads, edits, and tests the local project linked to this Garden",
    "Use Codex to build, fix, and test the project linked to this Garden",
    "Use a team of coding agents to plan, implement, and review larger changes in the linked project",
  ]) {
    assert.ok(hub.includes(description), "Missing agent description: " + description);
  }

  assert.doesNotMatch(
    hub,
    /Insert its command|Investigates recursively|native post per social|queen-led hive-mind|cloned Codex coding agent/,
  );
});

test("agent metadata uses the same plain-language descriptions", () => {
  const aris = source("src/lib/aris/agent.ts");
  const agentBrowser = source("src/lib/agent-browser/store.ts");
  const agentTars = source("src/lib/ui-tars/store.ts");

  assert.match(aris, /Takes a research project from idea to report/);
  assert.match(agentBrowser, /Opens a real browser to visit sites/);
  assert.match(agentBrowser, /PREVIOUS_DEFAULT_DESCRIPTION/);
  assert.match(agentBrowser, /adoptDefaultDescription\(existing\)/);
  assert.match(agentTars, /Clicks, types, and completes visual tasks/);
  assert.match(agentTars, /PREVIOUS_DEFAULT_AGENT_DESCRIPTION/);
});
