// A skill typed with "/" names the tools that do its work, on every provider.
// 2026-12-02: /humanize on a Word document removed a footer and never called
// humanize_text, which sat behind tool_search like most skill tools.

import assert from "node:assert/strict";
import test from "node:test";
import { resolveCommandMessage, skillToolInstruction } from "../src/lib/hermes/commands.ts";

test("/humanize tells the turn to call its own tools, reachable through tool_call", async () => {
  const resolved = await resolveCommandMessage(
    1,
    "/humanize this paragraph: In today's fast-paced digital landscape, leveraging tools is paramount.",
    undefined,
    { mode: "knowledge", surface: "dashboard_terminal" },
  );
  assert.deepEqual(resolved.invocations.map((item) => [item.kind, item.slug]), [["skill", "humanize"]]);
  assert.match(resolved.text, /\[Invoked skill tools\] The user typed \/humanize/);
  assert.match(resolved.text, /`humanize_check`, `humanize_status`/);
  assert.match(resolved.text, /call it through tool_call/);
  // The guidance comes before the request, as with every reviewed skill.
  assert.ok(resolved.text.indexOf("[Invoked skill tools]") < resolved.text.indexOf("[User request]"));
});

test("a skill with no tools of its own adds no tool instruction", () => {
  assert.equal(skillToolInstruction({ slug: "plan", capabilityContract: null }), "");
  assert.equal(
    skillToolInstruction({ slug: "plan", capabilityContract: { requiredTools: [] } }),
    "",
  );
});
