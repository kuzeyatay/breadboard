import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isolatedServiceEvidenceEnvironment } from "../memory/service-evidence-environment.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
// The prepared, embedded interpreters ignore PYTHONPATH. Select this checkout's
// service module while retaining the interpreter's actual installed libraries.
const runCandidate = [
  "import importlib.util, os, runpy, socketserver, stat, subprocess, sys",
  "candidate = os.path.realpath(sys.argv.pop(1))",
  "sys.path.insert(0, candidate)",
  "origin = os.path.realpath(importlib.util.find_spec(sys.argv[1]).origin)",
  "assert os.path.commonpath([origin, candidate]) == candidate, origin",
  "serve = socketserver.BaseServer.serve_forever",
  "def verify_stdin_then_serve(server, *args, **kwargs):",
  "    assert not stat.S_ISFIFO(os.fstat(0).st_mode), 'service children would inherit the Runtime control pipe'",
  "    subprocess.run([sys.executable, '-B', '-c', 'import os; assert os.read(0, 1) == bytes()'], check=True, timeout=10)",
  "    return serve(server, *args, **kwargs)",
  "socketserver.BaseServer.serve_forever = verify_stdin_then_serve",
  "runpy.run_module(sys.argv.pop(1), run_name='__main__', alter_sys=True)",
].join("\n");

for (const id of ["cad", "colpali", "humanizer"]) {
  const runtimeRoot = process.env.BREADBOARD_TEST_RUNTIME_ROOT || path.join(root, "desktop/build-resources/runtimes");
  const python = path.join(runtimeRoot, id + "-python", "python.exe");
  test(`${id} stays ready until the complete Runtime stop record arrives`, {
    skip: !process.env.BREADBOARD_TEST_RUNTIME_ROOT && !fs.existsSync(python) && "requires the prepared Windows service interpreter",
  }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-managed-http-"));
    const app = path.join(root, "services", id + "-service");
    const prefix = "BREADBOARD_" + id.toUpperCase();
    const child = spawn(python, ["-B", "-c", runCandidate, app, "breadboard_" + id, "serve", "--port", "0"], {
      cwd: app, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...isolatedServiceEvidenceEnvironment(dir), BREADBOARD_RUNTIME_V2_ACTIVE: "true",
        [prefix + "_SECRET"]: "qa-service-test", [prefix + "_HOME"]: dir,
        BREADBOARD_CAD_WORKSPACE: dir, HF_HOME: dir, HF_HUB_OFFLINE: "1",
      },
    });
    const exit = once(child, "exit");
    child.stderr.resume();
    const lines = createInterface({input: child.stdout});
    try {
      const output = await Promise.race([
        once(lines, "line", {signal: AbortSignal.timeout(30000)}).then(([line]) => line),
        exit.then(([code]) => { throw new Error(`${id} exited before readiness (${code})`); }),
      ]);
      const port = /(?:127\.0\.0\.1:|\bport=)(\d+)\b/u.exec(output)?.[1];
      assert.ok(Number(port) > 0 && Number(port) <= 65535, output);
      child.stdin.write('{"type":"stop",');
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: {authorization:"Bearer qa-service-test", "X-Breadboard-Readiness":"1"},
        signal: AbortSignal.timeout(5000), redirect: "error",
      });
      assert.equal(response.status, 200);
      await response.json();
      child.stdin.end('"force":false}\n');
      const [code, signal] = await once(child, "exit", {signal: AbortSignal.timeout(8000)});
      assert.equal(code, 0);
      assert.equal(signal, null);
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
      fs.rmSync(dir, {recursive:true, force:true});
    }
  });
}
