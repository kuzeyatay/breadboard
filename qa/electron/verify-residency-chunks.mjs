// Verify a completed standalone build before timing. QA may never repair it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkServerChunks } from "../../desktop/scripts/dashboard-server-chunks.mjs";

export function verifyResidencyChunks(output) {
  const chunks = checkServerChunks(output, ".next-desktop");
  const file = join(output, "breadboard-build-manifest.json");
  assert(lstatSync(file).isFile(), "Missing or indirect build manifest");
  const manifest = readFileSync(file);
  assert.match(JSON.parse(manifest).fingerprint, /^[a-f0-9]{64}$/);
  return { ...chunks, manifestSha256: createHash("sha256").update(manifest).digest("hex") };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert(process.argv.length === 3, "Pass the completed dashboard output directory");
  console.log(JSON.stringify(verifyResidencyChunks(resolve(process.argv[2])), null, 2));
}
