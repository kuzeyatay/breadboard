import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isTabsCommand } from "../src/shared/ipc-contract";

test("Google attachment commands accept a question, never a renderer-supplied file path", () => {
  assert.ok(isTabsCommand({ type: "browser-google-attachment" }));
  assert.ok(isTabsCommand({ type: "browser-google-attachment", query: "Explain this PDF" }));
  for (const value of [42, "x".repeat(8193)]) assert.equal(isTabsCommand({ type: "browser-google-attachment", query: value }), false);
  for (const field of ["path", "filePath", "files"]) assert.equal(isTabsCommand({ type: "browser-google-attachment", [field]: "C:/private.pdf" }), false);
});

test("Google document handoff uses real Chromium file inputs in an isolated profile", { skip: process.platform !== "win32" }, () => {
  const desktop = path.resolve(__dirname, "../..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-google-attachment-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(path.join(desktop, "node_modules/electron/dist/electron.exe"),
    [path.join(desktop, "tests/fixtures/google-search-attachment.cjs"), dir],
    { encoding: "utf8", timeout: 30_000, windowsHide: true, env });
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
});
