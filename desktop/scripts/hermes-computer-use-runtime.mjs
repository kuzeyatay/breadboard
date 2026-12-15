import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The driver binary is only half the transport. Release installs omit dev
// extras, so they must explicitly install the lockfile's computer-use extra.
export function ensureHermesComputerUseClient(python, uv, hermesRoot) {
  // Cold imports can touch hundreds of files on a slow build volume.
  // Distinguish a process timeout from a missing package before reinstalling.
  const timeout = Number(process.env.BREADBOARD_MCP_IMPORT_TIMEOUT_MS ?? 30_000);
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
    throw new Error("BREADBOARD_MCP_IMPORT_TIMEOUT_MS must be a positive 32-bit integer");
  }
  const probe = () => {
    const result = spawnSync(python, ["-c", "from mcp.client.session import ClientSession"], {
      encoding: "utf8", windowsHide: true, timeout,
    });
    if (result.error) {
      throw new Error("Hermes MCP import probe failed (" + timeout + " ms limit) " +
        result.error.message, { cause: result.error });
    }
    return result;
  };
  if (probe().status === 0) return;
  const requirements = path.join(os.tmpdir(), `breadboard-computer-use-${process.pid}.txt`);
  try {
    const exported = spawnSync(uv, [
      "export", "--project", hermesRoot, "--frozen", "--no-dev",
      "--extra", "computer-use", "--no-emit-project", "--format", "requirements-txt",
      "--output-file", requirements,
    ], { encoding: "utf8", windowsHide: true });
    if (exported.status !== 0) throw new Error(`Hermes dependency export failed: ${exported.stderr}`);
    const installed = spawnSync(uv, [
      "pip", "install", "--python", python, "--requirements", requirements,
    ], { encoding: "utf8", windowsHide: true });
    if (installed.status !== 0) throw new Error(`Hermes computer-use dependencies failed: ${installed.stderr}`);
    const verified = probe();
    if (verified.status !== 0) throw new Error(`Hermes MCP client remains unavailable: ${verified.stderr}`);
  } finally {
    if (fs.existsSync(requirements)) fs.unlinkSync(requirements);
  }
}
