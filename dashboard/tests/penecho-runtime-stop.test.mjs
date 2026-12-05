import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isolatedServiceEvidenceEnvironment } from "../../qa/memory/service-evidence-environment.mjs";

test("managed PenEcho answers config and exits on a split Windows stop record with a preconnected socket", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-penecho-stop-"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/runtime-v2-penecho-service.mjs", import.meta.url))], {
    env: { ...isolatedServiceEvidenceEnvironment(tmp), HOST:"127.0.0.1", PORT:"0", AI_PROVIDER:"api",
      AI_API_URL:"http://127.0.0.1:1/v1", AI_API_KEY:"private-test", PENECHO_STATE_DIR:tmp },
    stdio:["pipe","pipe","pipe"], windowsHide:true,
  });
  const exited = once(child, "exit");
  child.stderr.resume();
  const lines = createInterface({input:child.stdout});
  let preconnect;
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10000) }),
      exited.then(() => { throw Error("PenEcho exited before accepting a request."); }),
    ]);
    const port = /^PenEcho: http:\/\/127\.0\.0\.1:(\d+)/u.exec(line)?.[1];
    assert.ok(port);
    preconnect = net.connect(Number(port), "127.0.0.1");
    await once(preconnect, "connect");
    child.stdin.write('{"type":"stop",');
    const response = await fetch("http://127.0.0.1:" + port + "/api/config");
    assert.equal(response.status, 200);
    await response.json();
    child.stdin.end('"force":false}\n');
    assert.deepEqual(await Promise.race([exited, delay(2500, "still running", {ref:false})]), [0, null]);
  } finally {
    preconnect?.destroy();
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(tmp, {recursive:true, force:true});
  }
});
