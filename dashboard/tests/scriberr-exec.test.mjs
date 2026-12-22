import test from "node:test";
import assert from "node:assert/strict";
import { runCommand } from "../src/lib/scriberr/exec.ts";

test("the command drains both pipes and limits each in bytes even across UTF-8 boundaries", async () => {
  const size = 128 * 1024;
  const program = `
    process.stdout.write(Buffer.from([0xf0, 0x9f]));
    process.stderr.write("err!");
    setTimeout(() => {
      process.stdout.write(Buffer.from([0x93, 0xa1]));
      for (const stream of [process.stdout, process.stderr]) {
        stream.write(Buffer.alloc(${size}, 65));
        stream.write("€".repeat(${size}));
      }
      process.exitCode = 7;
    }, 40);
  `;
  const result = await runCommand(process.execPath, ["-e", program], {
    timeoutMs: 15_000, maxOutputBytes: size + 6,
  });
  const expected = "A".repeat(size) + "\ufffd";
  assert.deepEqual(result, { stdout: "📡" + expected, stderr: "err!" + expected, code: 7, timedOut: false });
});

test("zero capture still drains a large subprocess and returns its exit code", async () => {
  const result = await runCommand(process.execPath, ["-e", "process.stdout.write(Buffer.alloc(1024 ** 2))"], {
    timeoutMs: 15_000, maxOutputBytes: 0,
  });
  assert.deepEqual(result, { stdout: "", stderr: "", code: 0, timedOut: false });
});
