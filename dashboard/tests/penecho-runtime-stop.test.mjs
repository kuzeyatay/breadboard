import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isolatedServiceEvidenceEnvironment } from "../../qa/memory/service-evidence-environment.mjs";

function launch(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-penecho-stop-"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/runtime-v2-penecho-service.mjs", import.meta.url))], {
    env: { ...isolatedServiceEvidenceEnvironment(tmp), HOST:"127.0.0.1", PORT:"0", AI_PROVIDER:"api",
      NODE_ENV:"test", PENECHO_TEST_OPEN_ACCESS:"1",
      AI_API_URL:"http://127.0.0.1:1/v1", AI_API_KEY:"private-test", PENECHO_STATE_DIR:tmp },
    stdio:["pipe","pipe","pipe"], windowsHide:true,
  });
  const exited = once(child, "exit");
  child.stderr.resume();
  const lines = createInterface({input:child.stdout});
  child.stdin.on("error", () => {});
  t.after(async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(tmp, {recursive:true, force:true});
  });
  async function ready() {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10000) }),
      exited.then(() => { throw Error("PenEcho exited before accepting a request."); }),
    ]);
    const port = /^PenEcho: http:\/\/127\.0\.0\.1:(\d+)/u.exec(line)?.[1];
    assert.ok(port);
    return Number(port);
  }
  return { child, exited, ready };
}

test("managed PenEcho answers config and exits on a split Windows stop record with a preconnected socket", async t => {
  const { child, exited, ready } = launch(t);
  const port = await ready();
  let preconnect;
  try {
    preconnect = net.connect(port, "127.0.0.1");
    await once(preconnect, "connect");
    child.stdin.write('{"type":"stop",');
    const response = await fetch("http://127.0.0.1:" + port + "/api/config");
    assert.equal(response.status, 200);
    await response.json();
    child.stdin.end('"force":false}\n');
    assert.deepEqual(await Promise.race([exited, delay(2500, "still running", {ref:false})]), [0, null]);
  } finally {
    preconnect?.destroy();
  }
});

test("PenEcho accepts Stop sent before its HTTP listener starts", async t => {
  const { child, exited } = launch(t);
  child.stdin.write('{"type":"stop","force":false}\n');
  assert.deepEqual(await Promise.race([exited, delay(3500, "still starting", {ref:false})]), [0, null]);
});

for (const finish of [false, true]) {
  test("PenEcho drains an active request on Stop with " + (finish ? "a completed body" : "a stalled body"),
    {timeout: 15_000}, async t => {
    const { child, exited, ready } = launch(t);
    const port = await ready();
    const upload = http.request({
      host: "127.0.0.1", port, method: "POST", path: "/api/ai/command",
      headers: { "content-type": "application/json", "content-length": 2, expect: "100-continue" },
    });
    t.after(() => upload.destroy());
    const reply = new Promise(resolve => {
      upload.on("error", () => resolve("closed"));
      upload.on("response", response => { response.resume(); resolve(response.statusCode); });
    });
    const admitted = once(upload, "continue");
    upload.flushHeaders();
    await admitted;
    upload.write("{");
    assert.equal(await Promise.race([reply, delay(80, "pending")]), "pending");
    child.stdin.write('{"type":"stop","force":false}\n');
    if (finish) {
      await delay(80);
      upload.end("}");
      // An empty object is invalid, so this never invokes a provider.
      assert.equal(await reply, 400);
    }
    assert.deepEqual(await Promise.race([exited, delay(3250, "still running", {ref:false})]), [0, null]);
    if (!finish) assert.equal(await reply, "closed");
  });
}
