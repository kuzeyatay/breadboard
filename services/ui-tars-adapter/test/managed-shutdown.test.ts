import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startAdapter } from "../src/server.ts";

test("a busy private port rejects startup and the adapter can retry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ui-tars-busy-port-"));
  const blocker = net.createServer();
  blocker.listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const address = blocker.address();
  assert.ok(address && typeof address !== "string");
  const config = {host:"127.0.0.1", port:address.port, secret:"private-port-retry", dataDir:root, runtime:"fake" as const};
  try {
    await assert.rejects(startAdapter(config), {code:"EADDRINUSE"});
    await new Promise<void>(resolve => blocker.close(() => resolve()));
    const adapter = await startAdapter(config);
    await Promise.all([adapter.stop(), adapter.stop()]);
  } finally {
    if (blocker.listening) await new Promise<void>(resolve => blocker.close(() => resolve()));
    fs.rmSync(root, {recursive:true, force:true});
  }
});

test("the managed UI-TARS adapter stops on a split native control record with an idle connection", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ui-tars-stop-"));
  const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../src/server.ts", import.meta.url))], {
    env: { ...process.env, BREADBOARD_RUNTIME_V2_ACTIVE:"1", UI_TARS_ADAPTER_HOST:"127.0.0.1",
      UI_TARS_ADAPTER_PORT:"0", UI_TARS_ADAPTER_SECRET:"local-shutdown-fixture",
      UI_TARS_RUNTIME:"fake", UI_TARS_DATA_DIR:root },
    stdio:["pipe","pipe","pipe"], windowsHide:true,
  });
  const exited = once(child, "exit");
  child.stderr.resume();
  const lines = createInterface({input: child.stdout});
  try {
    const [ready] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10000) }),
      exited.then(() => { throw Error("adapter exited before readiness"); }),
    ]);
    const port = /^\[ui-tars-adapter\] listening on 127\.0\.0\.1:(\d+)$/u.exec(String(ready))?.[1];
    assert.ok(port);
    const url = "http://127.0.0.1:" + port + "/health";
    const response = await fetch(url);
    assert.equal(response.status, 200);
    await response.text();
    child.stdin.write('{"type":"stop",');
    const before = await fetch(url);
    assert.equal(before.status, 200);
    await before.text();
    child.stdin.end('"force":false}\n');
    assert.deepEqual(await Promise.race([exited, delay(2500, "still running", {ref:false})]), [0, null]);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(root, {recursive:true, force:true});
  }
});
