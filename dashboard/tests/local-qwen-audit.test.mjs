import test from "node:test";
import assert from "node:assert/strict";
import { completionAuditModels } from "../src/lib/hermes/completion-audit.ts";

test("Qwen completion checks stay on the local model across profile changes", () => {
  const profile = { defaultModel: "primary", fallbackModel: "previous" };
  const qwen = "custom/qwen3.5-4b";
  assert.deepEqual(completionAuditModels(qwen, profile), [qwen]);
  assert.deepEqual(completionAuditModels("qwen3.5-4b", profile), [qwen]);
  assert.deepEqual(completionAuditModels(undefined, { ...profile, defaultModel: qwen }), [qwen]);
  assert.deepEqual(completionAuditModels("other", { ...profile, defaultModel: qwen }), [qwen]);
  assert.deepEqual(completionAuditModels("primary", profile), ["primary", "previous"]);
});
