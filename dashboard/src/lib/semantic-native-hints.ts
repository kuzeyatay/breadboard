// Optional desktop accelerator for *building* the in-memory direction index.
// Only the isolated search worker uses this. Keep completely off the main
// request path for small scopes and already warm Gardens.
import type Database from "better-sqlite3";
import { externalRuntimeSpawn as spawn } from "./external-runtime-process.ts";
import { externalRuntimePath as path } from "./external-runtime-path.ts";
import { runtimeProcessPath, sameRuntimePath } from "../../scripts/runtime-v2-paths.mjs";
import type { VectorHints } from "./semantic-vector-hints.ts";
import type { VectorQuery } from "./semantic-vectors.ts";

const MIN_ROWS = 30_000;
const MAX_ROWS = 200_000;
const MAX_GARDENS = 256;

// See native/runtime-core/src/garden_vectors.rs. A batch is private until
// the last record, count, magic and process exit have all been checked.
export async function receiveVectorHints(
  stream: AsyncIterable<Buffer>, success: Promise<boolean>, slugs: string[],
  count: number, hints: VectorHints,
) {
  const sink = hints.collect(slugs,count);
  if (!sink) return false;
  const d = hints.dimension;
  let pending: Buffer = Buffer.alloc(0);
  let rows = 0, header = false;
  for await (const chunk of stream) {
    const data = pending.length ? Buffer.concat([pending,chunk]) : chunk;
    if (!header && data.length < 8) { pending = data; continue; }
    let at = 0;
    if (!header) {
      if (data.toString("latin1",0,4) !== "BBV1" || data.readUInt32LE(4) !== d) return false;
      header = true;
      at = 8;
    }
    const bytes = new Int8Array(data.buffer, data.byteOffset, data.length);
    for (; at + 28 + d <= data.length; at += 28 + d) {
      const slug = slugs[data.readUInt32LE(at+8)];
      if (++rows > count || !sink.addPacked(slug, data.readDoubleLE(at),
          data.readDoubleLE(at+12), data.readDoubleLE(at+20), bytes.subarray(at+28,at+28+d))) return false;
    }
    pending = data.subarray(at);
  }
  return header && pending.length === 8 && pending.toString("latin1",0,4) === "END1"
    && pending.readUInt32LE(4) === rows && await success && sink.finish();
}

export async function prepareNativeHints(
  db: Database.Database, query: VectorQuery, hints: VectorHints, executable: string, root: string,
): Promise<boolean> {
  const { snapshot, dimension } = hints;
  if (!snapshot || !db.inTransaction || !db.readonly || db.memory || query.queryVector.length !== dimension
      || !path.isAbsolute(executable) || !path.isAbsolute(root)
      || !sameRuntimePath(db.name, path.join(root,"database","brain.db"))) return false;
  const gardens = hints.missing(query.gardens);
  if (!gardens.length || gardens.length > MAX_GARDENS) return false;
  const inScope = db.prepare(`SELECT count(*) FROM semantic_chunks WHERE garden_slug IN (${gardens.map(()=>"?").join(",")})`)
    .pluck().get(...gardens) as number;
  if (inScope < MIN_ROWS || inScope > MAX_ROWS || !hints.collect(gardens,inScope)) return false;
  const total = db.prepare("SELECT count(*) FROM semantic_chunks").pluck().get() as number;
  if (inScope * 3 < total) return false;
  const child = spawn(runtimeProcessPath(executable), ["--garden-vector-hints"], {
    windowsHide: true, stdio: ["pipe","pipe","ignore"],
    // Keep service credentials out of the reader. Next requires an explicit
    // NODE_ENV in child process environments, even for native executables.
    env: { NODE_ENV: "production", SystemRoot: process.env.SystemRoot, BREADBOARD_DATA_DIR: root },
  });
  const success = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  child.stdin.on("error", () => { /* An unsupported host can exit before reading. */ });
  const deadline = setTimeout(() => child.kill(), 12_000);
  try {
    child.stdin.end(JSON.stringify({gardens, model:query.model, dimension, ...snapshot}));
    return await receiveVectorHints(child.stdout, success, gardens, inScope, hints);
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

export async function tryNativeHints(db: Database.Database, query: VectorQuery, hints: VectorHints) {
  // The host supplies its own absolute path. Neither a chat, a file in
  // a Garden, the current directory nor PATH selects the program to run.
  const exe = process.env.BREADBOARD_GARDEN_VECTOR_READER;
  const root = process.env.BREADBOARD_DATA_DIR;
  if (!exe || !root || !/^breadboard-runtime(?:\.exe)?$/i.test(path.basename(exe))) return false;
  try {
    return await prepareNativeHints(db,query,hints,exe,root);
  } catch {
    // All errors leave the original, exact TypeScript scan available.
    return false;
  }
}
