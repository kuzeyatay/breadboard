import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { waitForOpenworkListener } from "../src/lib/openwork/service-startup.ts";

test("the OpenWork listener accepts the complete banner across writes to one pipe", async (t) => {
  const child = spawn(process.execPath, ["-e", `
    process.stdout.write("OpenWork server listening on http://127.0.0.1:12");
    setTimeout(() => {
      process.stderr.write("worker initialising\\n");
      process.stdout.write("345\\n");
    }, 40);`], { windowsHide: true });
  t.after(() => child.kill());
  assert.equal(await waitForOpenworkListener(child, "openwork", 12345, 5_000, "OpenWork"), "http://127.0.0.1:12345");
});

test("a child that never announces the assigned port is retired after the startup deadline", async (t) => {
  const child = spawn(process.execPath, ["-e", 'console.log("opencode server listening on http://127.0.0.1:12346"); setInterval(() => {}, 1000)'], { windowsHide: true });
  t.after(() => child.kill());
  const exited = once(child, "exit");
  await once(child, "spawn");
  await assert.rejects(waitForOpenworkListener(child, "opencode", 12345, 150, "OpenCode"), /did not start/u);
  assert.equal(child.killed, true);
  await exited;
});
