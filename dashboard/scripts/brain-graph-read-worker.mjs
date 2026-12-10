import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

process.on("disconnect", () => process.exit(0));
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packaged = path.join(root, "worker-src");
// The supervisor spells its canonical paths `\\?\C:\...`; Node module loading
// rejects that namespace, so present the ordinary drive spelling.
const development = (process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR?.trim() || root)
  .replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
const sourceRoot = fs.existsSync(packaged) ? packaged : path.join(development, "src");
process.env.BREADBOARD_LEARN_SOURCE_ROOT = sourceRoot;
await import("./learn-worker-import-hook.mjs");
const { buildBrainGraph, buildBrainGraphAccessContext } = await import(
  pathToFileURL(path.join(sourceRoot, "lib", "profile", "brain-graph.ts")).href
);
const { parseBrainScope } = await import(
  pathToFileURL(path.join(sourceRoot, "lib", "profile", "brain-graph-auth.ts")).href
);

process.on("message", async ({ userId, query, revisionOnly, knownRevision, gzip }) => {
  let reply;
  try {
    // Recheck the viewer's current grants even on a cached revision probe.
    const context = buildBrainGraphAccessContext(userId);
    const scope = parseBrainScope(new URLSearchParams(query), context);
    const graph = await buildBrainGraph(context, scope);
    if (!graph.nodes.length && graph.warnings.some(warning => warning.code === "source_unavailable")) {
      throw Object.assign(new Error("Knowledge map source is unavailable."), { status: 503 });
    }
    const body = revisionOnly || graph.revision === knownRevision ? { revision: graph.revision, generatedAt: graph.generatedAt } : graph;
    // Send ready-to-serve bytes. The parent never holds the private vector
    // caches or recreates the full graph object to serialize the HTTP body.
    const json = JSON.stringify(body);
    reply = { result: gzip ? gzipSync(json, { level: 1 }) : Buffer.from(json) };
  } catch (error) {
    const status = error?.code === "SQLITE_BUSY" || error?.code === "SQLITE_LOCKED" ? 503 : error?.status;
    reply = { error: "Thought Topology could not be loaded.", status };
  }
  if (process.connected) process.send(reply);
});
