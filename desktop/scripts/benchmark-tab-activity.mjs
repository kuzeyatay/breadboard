// Compare the same hidden-window fixture across two compiled distributions.
// Pass a separate output directory. Never launch the user's profile.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { assertWindowsCommitHeadroom } from "./commit-preflight.mjs";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const electron = createRequire(import.meta.url)("electron");
const [baseline, output, pairCount = "5", presses = "50"] = process.argv.slice(2);
if (!baseline || !output || !existsSync(path.join(baseline, "main/window-manager.js")) ||
    !/^(?:[1-9]|10)$/.test(pairCount)) throw Error("Expected baseline dist directory, output, [1–10 pairs], [even switches]");
mkdirSync(output, {recursive:true});
const dir = mkdtempSync(path.resolve(output, "matched-"));
const rows = [];
const run = (kind, pair) => {
  assertWindowsCommitHeadroom({ operation: "Six-tab activity fixture", estimateMb: 900 });
  const dist = kind === "candidate" ? path.join(root, "dist") : path.resolve(baseline);
  const env = { ...process.env, BREADBOARD_COALESCE_BACKGROUND_TABS: kind === "candidate" ? "1" : "0" };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [path.join(root,"tests/fixtures/tab-switch-activity.cjs"), dir, dist, presses],
    { windowsHide: true, env, encoding:"utf8", timeout:150000 });
  const json = result.stdout?.split(/\r?\n/).find(line => line.startsWith('{"electron"'));
  const row = { kind, pair, ok: result.status === 0 && !!json, ...(json ? JSON.parse(json) : {}) };
  rows.push(row);
  writeFileSync(path.join(dir, "comparison.json"), JSON.stringify(rows, null, 2));
  if (!row.ok) throw Error((result.error?.message ?? result.stderr ?? "no response").slice(-500));
  console.log(kind, pair, row.sends.others, row.firstMatchingFrameMs.p95);
};
console.log(dir);
run("unchanged", 0);
run("unchanged", 0);
for (let pair = 1; pair <= Number(pairCount); pair++) {
  for (const kind of (pair % 2 ? ["baseline","candidate"] : ["candidate","baseline"])) run(kind,pair);
}
