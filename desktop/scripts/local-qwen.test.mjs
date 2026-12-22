import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { qwenArgs } from "./local-qwen.mjs";

const profile = { modelPath: path.resolve("models/Qwen3.5-4B-Q4_K_M.gguf"), port: 18081 };

test("Qwen uses one loopback slot and the matching projector on the same drive", () => {
  const args = qwenArgs(profile, "  Vulkan0: AMD Radeon\r\n  Vulkan1: NVIDIA RTX 1000\r\n");
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value("--host"), "127.0.0.1");
  assert.equal(value("--device"), "Vulkan1");
  assert.equal(value("-m"), profile.modelPath);
  assert.equal(value("-np"), "1");
  assert.equal(value("-c"), "65536");
  assert.equal(value("--mmproj"), path.join(path.dirname(profile.modelPath), "mmproj-F16.gguf"));
});

test("A different GPU layout cannot change which weights are loaded", () => {
  const args = qwenArgs(profile, "Available devices: CPU");
  assert.equal(args[args.indexOf("-m") + 1], profile.modelPath);
  assert.throws(() => qwenArgs({ ...profile, modelPath: path.resolve("older.gguf") }, ""));
  assert.throws(() => qwenArgs({ ...profile, port: 0 }, ""));
});
