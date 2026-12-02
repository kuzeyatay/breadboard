import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { retainIngestRecovery } from "../scripts/runtime-v2-document-ingestion-worker.mjs";

async function loadRoute(entry, stubs) {
  const bundle = await build({
    entryPoints: [path.resolve(import.meta.dirname, "../src/app/api/gardens/[gardenId]/ingest-recovery", entry)],
    bundle: true, platform: "node", format: "cjs", write: false,
    plugins: [{ name: "recovery-route-fixture", setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => stubs[args.path] ? { path: args.path, namespace: "fixture" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: stubs[args.path], loader: "ts" }));
    } }],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  return module.exports;
}

test("recovery status distinguishes queued work, unavailable status, failure, and completion", async t => {
  const record = { recoveryId: "rec_test", gardenId: "telecom-1", userId: 1, resumedJobId: "job_test", failure: { kind: "runtime" } };
  let state = "queued", discarded = 0, cleared = 0;
  globalThis.__ingestRecoveryRoute = {
    list: () => [record, { ...record, recoveryId: "rec_other", userId: 2 }],
    inspect: async () => {
      if (state === "unavailable") throw Object.assign(new Error("offline"), { status: 503 });
      if (state === "missing") throw Object.assign(new Error("gone"), { status: 404 });
      return { state };
    },
    discard: () => { discarded++; },
    clear: () => { cleared++; return { ...record, resumedJobId: null }; },
  };
  t.after(() => { delete globalThis.__ingestRecoveryRoute; });
  const stubs = {
    "next/server": "export const NextResponse = Response;",
    "@/lib/server-auth": `export const requireOwnedClusterFromSlug = async () => ({userId:1,cluster:{slug:'telecom-1'}}); export const routeErrorResponse = e => Response.json({error:e.message},{status:500});`,
    "@/lib/supervisor-control": "export const inspectRuntimeJobForStatus = () => globalThis.__ingestRecoveryRoute.inspect();",
    "@/lib/runtime-v2/ingest-recovery-store": `
      export const listIngestRecoveries = () => globalThis.__ingestRecoveryRoute.list();
      export const discardIngestRecovery = () => globalThis.__ingestRecoveryRoute.discard();
      export const markIngestRecoveryResumed = () => globalThis.__ingestRecoveryRoute.clear();
      export const publicIngestRecovery = (record, resumedState = null) => ({recoveryId:record.recoveryId,resumedJobId:record.resumedJobId,resumedState});
    `,
  };
  const { GET } = await loadRoute("route.ts", stubs);
  const get = () => GET(new Request("http://localhost/recoveries"), { params: Promise.resolve({ gardenId: "telecom-1" }) }).then(response => response.json());
  assert.deepEqual((await get()).recoveries, [{ recoveryId: "rec_test", resumedJobId: "job_test", resumedState: "queued" }]);
  state = "running";
  assert.equal((await get()).recoveries[0].resumedState, "running");
  state = "unavailable";
  assert.equal((await get()).recoveries[0].resumedState, null);
  assert.equal(cleared, 0, "an outage must not allow a duplicate resume");
  for (state of ["failed", "cancelled", "missing"]) {
    assert.equal((await get()).recoveries[0].resumedJobId, null);
  }
  assert.equal(cleared, 3);
  state = "succeeded";
  assert.deepEqual((await get()).recoveries, []);
  assert.equal(discarded, 1);
  record.failure = { kind: "interrupted" };
  record.failedJobId = record.resumedJobId;
  for (state of ["uncertain", "interrupted"]) {
    assert.equal((await get()).recoveries[0].resumedJobId, null, "an interrupted original offers Resume");
  }
  state = "cancelled";
  assert.deepEqual((await get()).recoveries, [], "explicit cancellation retires the saved input");
});

test("after restart the garden lists and resumes an interrupted upload using only server storage", async t => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resume-garden-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const gardenId = "neuro-comp", jobId = "job_interrupted";
  const bytes = Buffer.from("%PDF-1.7\nretained document bytes");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const blobPath = path.join(dataRoot, "original.pdf");
  fs.writeFileSync(blobPath, bytes);
  const options = { sourceLabel: "Lecture", isHandwriting: false, parseWithVlm: true, parseWithAnydoc: false,
    vlmTask: "doc_parse", generateMap: true, model: "selected" };
  const recoveryId = retainIngestRecovery({
    launch: { dataRoot, identity: { jobId }, executionScope: { userId: 1, gardenId },
      inputBlob: { displayName: "lecture.pdf", sizeBytes: bytes.length, mediaType: "application/pdf", sha256 },
      request: options },
    blobPath, failureKind: "interrupted", publicMessage: "Upload interrupted.", lastStep: "",
  });
  fs.unlinkSync(blobPath);
  let state = "interrupted", submissions = 0;
  globalThis.__restartControl = {
    inspect: () => ({ state }),
    upload: async stream => {
      assert.deepEqual(Buffer.from(await new Response(stream).arrayBuffer()), bytes);
      return { uploadId: "saved_input", sizeBytes: bytes.length, sha256 };
    },
    submit: (authority, request) => {
      assert.equal(authority.gardenId, gardenId);
      for (const [k,v] of Object.entries(options)) assert.equal(request.requestPayload[k], v);
      submissions++;
      state = "running";
      return { jobId: "job_resumed" };
    },
  };
  t.after(() => { delete globalThis.__restartControl; });
  const stubs = {
    "next/server": "export const NextResponse = Response;",
    "@/lib/runtime-paths": `export const dashboardDataDir = () => ${JSON.stringify(dataRoot)};`,
    "@/lib/server-auth": `export const requireOwnedClusterFromSlug = async slug => ({userId:1,cluster:{slug}});
      export class RouteError extends Error {constructor(status, message){super(message);this.status=status;}}
      export const routeErrorResponse = e => Response.json({error:e.message},{status:e.status ?? 500});`,
    "@/lib/supervisor-control": `export const inspectRuntimeJobForStatus = () => globalThis.__restartControl.inspect();
      export const reserveRuntimeJobInput = async () => ({uploadId:"saved_input"});
      export const uploadRuntimeJobInput = (authority, reservation, stream) => globalThis.__restartControl.upload(stream);
      export const submitRuntimeJob = (authority, request) => globalThis.__restartControl.submit(authority, request);
      export const abandonRuntimeJobInput = () => {};`,
    "@/lib/ingest-upload": "export const uploadLimitBytes = () => 1000000;",
    "@/lib/chatmock-server": "export const resolveChatmockBaseUrl = () => ({baseURL:'http://localhost/v1'});",
    "@/lib/selected-model": "export const selectedModelForUser = () => 'selected';",
    "@/lib/runtime-v2/ingest-compatibility": `export const createRuntimeIngestSseResponse = ({job}) => Response.json(job);
      export const runtimeControlErrorEvent = e => ({error:e.message});
      export const createIngestErrorSseResponse = e => Response.json(e);`,
  };
  const { GET } = await loadRoute("route.ts", stubs);
  const { POST } = await loadRoute("[recoveryId]/resume/route.ts", stubs);
  const params = Promise.resolve({ gardenId, recoveryId });
  const get = async () => (await (await GET(new Request("http://localhost/list"), { params })).json()).recoveries;
  const resume = () => POST(new Request("http://localhost/resume", { method: "POST" }), { params });
  const [card] = await get();
  assert.equal(card.filename, "lecture.pdf");
  assert.equal(card.failure.kind, "interrupted");
  assert.equal(card.resumedJobId, null);
  assert.deepEqual(await (await resume()).json(), { jobId: "job_resumed" });
  assert.equal((await get())[0].resumedState, "running");
  assert.equal((await resume()).status, 409);
  state = "succeeded";
  assert.deepEqual(await get(), []);
  assert.equal(submissions, 1);
});
