import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { hermesToolNames } from "./helpers/hermes-tool-names.mjs";
import { brokerCapabilities } from "../src/lib/hermes/capability-broker.ts";
import { issueCapabilityToken, tokenAllows, verifyCapabilityToken } from "../src/lib/hermes/capability-token.ts";
import { planTask } from "../src/lib/hermes/task-plan.ts";
import { allowedToolsForSurface, QUARTZ_TOOLS, RECALL_TOOLS } from "../src/lib/hermes/tool-scopes.ts";

const manifest = parse(fs.readFileSync(
  new URL("../../hermes-agent/plugins/breadboard/plugin.yaml", import.meta.url), "utf8",
));

function grant(surface) {
  const isolated = surface === "quartz_ai";
  return brokerCapabilities({
    surface, isolated, userId: isolated ? null : 1, superAgent: true,
    grants: [], workspaceRoot: process.cwd(),
    plan: planTask({ request: "Read this garden.", authenticated: !isolated, isolated }),
  }).allowedTools;
}

test("the Hermes catalog, plugin manifest and surface tokens agree on every callback", async (t) => {
  t.after(restoreRecall());
  process.env.RECALL_ENABLED = "true";
  const plugin = manifest.provides_tools;
  assert.equal(new Set(plugin).size, plugin.length);
  const terminal = allowedToolsForSurface("dashboard_terminal");
  assert.deepEqual(terminal.sort(), [...plugin, "computer_use"].sort());
  const discovered = await hermesToolNames();
  assert.deepEqual(discovered.sort(), [
    ...terminal, "web_search", "web_extract", "expand_output", "delegate_task",
    "clarify", "tool_search", "tool_describe", "tool_call",
  ].sort());

  for (const surface of ["dashboard_terminal", "garden_chat", "quartz_ai"]) {
    const allowedTools = allowedToolsForSurface(surface);
    assert.equal(new Set(allowedTools).size, allowedTools.length, surface);
    const { token } = verifyCapabilityToken(issueCapabilityToken({
      surface, userId: surface === "quartz_ai" ? 0 : 1, hermesSessionId: "test", allowedTools,
    }));
    const broker = grant(surface);
    for (const tool of plugin) {
      const allowed = tokenAllows(token, { tool });
      if (surface === "quartz_ai") {
        assert.equal(allowed, QUARTZ_TOOLS.includes(tool), tool);
        if (!allowed) assert.ok(!broker[tool], tool);
      } else {
        // The MCP registry, linked tab and Terminal capability lookup are
        // selected separately from the capability broker.
        if (["mcp_call", "browser_terminal", "capability_gap", "capability_search"].includes(tool)) continue;
        assert.equal(broker[tool], allowed, surface + " / " + tool);
      }
    }
    assert.equal(tokenAllows(token, { tool: "skill_lesson" }), surface !== "quartz_ai");
  }
});

function restoreRecall() {
  const saved = process.env.RECALL_ENABLED;
  return () => {
    if (saved === undefined) delete process.env.RECALL_ENABLED;
    else process.env.RECALL_ENABLED = saved;
  };
}

test("disabling Recall removes it from discovery, tokens and broker grants", async (t) => {
  t.after(restoreRecall());
  process.env.RECALL_ENABLED = "false";
  const discovered = await hermesToolNames();
  for (const surface of ["dashboard_terminal", "garden_chat"]) {
    const broker = grant(surface);
    for (const tool of RECALL_TOOLS) {
      assert.ok(!discovered.includes(tool));
      assert.ok(!allowedToolsForSurface(surface).includes(tool));
      assert.equal(broker[tool], false);
    }
  }
});
