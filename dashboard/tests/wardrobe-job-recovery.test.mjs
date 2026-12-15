import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { wardrobeImportApi } from "../../vendor/wardrobe/scripts/import-job-api.mjs";

const onePixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=", "base64");

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-recovery-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const jobs = path.join(root, "data", "jobs");
  await mkdir(jobs, { recursive: true });
  const plugin = wardrobeImportApi({ env: {
    WARDROBE_DATA_DIR: path.join(root, "data"), OPENAI_API_KEY: "fixture",
    OPENAI_API_BASE_URL: "http://wardrobe-provider.invalid",
  } });
  const id = randomUUID();
  const dir = path.join(jobs, id);
  await mkdir(dir);
  const job = {
    id, status: "active", metadata: { name: "test jacket" },
    stages: { crop: { status: "review" }, garment: { status: "pending", attempts: 0 }, modeled: { status: "pending", attempts: 0 } },
    internal: { cropFile: "crop.png", originalFile: "crop.png" },
  };
  await writeFile(path.join(dir, "job.json"), JSON.stringify(job));
  await writeFile(path.join(dir, "crop.png"), onePixel);
  const start = async () => {
    await plugin.configResolved({ root });
    let server;
    plugin.configureServer({ middlewares: { use: handler => { server = createServer(handler); } } });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    });
    return `http://127.0.0.1:${server.address().port}/api/import`;
  };
  return { root, jobs, id, start };
}

test("a damaged saved Wardrobe job does not prevent other jobs from opening", async t => {
  const { jobs, id, start } = await fixture(t);
  const broken = path.join(jobs, randomUUID());
  await mkdir(broken);
  const file = path.join(broken, "job.json");
  await writeFile(file, '{"stages":');
  const base = await start();
  const healthy = await fetch(`${base}/jobs/${id}`);
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).id, id);
  const listed = await fetch(`${base}/jobs`);
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).map(job => job.id), [id]);
  assert.equal(await readFile(file, "utf8"), '{"stages":');
});

test("refreshing the gallery leaves a finishing job available for recovery", async t => {
  const { jobs, id, start } = await fixture(t);
  const base = await start();
  const file = path.join(jobs, id, "job.json");
  const job = JSON.parse(await readFile(file, "utf8"));
  job.status = "complete";
  await writeFile(file, JSON.stringify(job));
  assert.deepEqual(await (await fetch(`${base}/jobs`)).json(), []);
  assert.equal(JSON.parse(await readFile(file, "utf8")).id, id);
});

test("deleting an active import stops its provider request and keeps the Wardrobe service available", { timeout: 5000 }, async t => {
  const { id, start } = await fixture(t);
  const base = await start();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const request = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "http://wardrobe-provider.invalid/images/edits");
    started.resolve(options.signal);
    await release.promise;
    options.signal?.throwIfAborted();
    return Response.json({ error: { message: "provider offline" } }, { status: 503 });
  });
  t.after(() => release.resolve());
  const approved = await request(`${base}/jobs/${id}/stages/crop/approve`, { method: "POST" });
  assert.equal(approved.status, 200);
  const signal = await started.promise;
  assert.equal((await request(`${base}/jobs/${id}`, { method: "DELETE" })).status, 200);
  release.resolve();
  assert.equal(signal?.aborted, true);
  assert.equal((await request(`${base}/jobs/${id}`)).status, 404);
  assert.equal((await request(`${base}/config`)).status, 200);
});

test("overlapping approvals and removals preserve every other Wardrobe library entry", async t => {
  const { jobs, start } = await fixture(t);
  const base = await start();
  async function approve() {
    const id = randomUUID();
    const dir = path.join(jobs, id);
    await mkdir(dir);
    await Promise.all([
      writeFile(path.join(dir, "garment-1.png"), onePixel),
      writeFile(path.join(dir, "modeled-1.png"), onePixel),
      writeFile(path.join(dir, "job.json"), JSON.stringify({
        id, status: "active", metadata: { name: id },
        stages: { garment: { status: "approved", attempts: 1 }, modeled: { status: "review", attempts: 1 } },
      })),
    ]);
    const approved = await fetch(`${base}/jobs/${id}/stages/modeled/approve`, { method: "POST" });
    assert.equal(approved.status, 200);
    return `import-${id}`;
  }
  const ids = await Promise.all(Array.from({ length: 10 }, approve));
  const listed = async () => (await (await fetch(`${base}/wardrobe`)).json()).map(item => item.id).sort();
  assert.deepEqual(await listed(), [...ids].sort());
  const remove = id => fetch(`${base}/wardrobe/${id}`, { method: "DELETE" }).then(r => assert.equal(r.status, 200));
  const [added] = await Promise.all([approve(), ...ids.slice(0, 5).map(remove)]);
  assert.deepEqual(await listed(), [added, ...ids.slice(5)].sort());
});

test("cancelling photo detection closes the upstream request before it creates any jobs", { timeout: 5000 }, async t => {
  const { root, id, start } = await fixture(t);
  await writeFile(path.join(root, "data/model-reference.png"), onePixel);
  const request = globalThis.fetch;
  const base = await start();
  const started = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.after(() => finish.resolve());
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    assert.equal(url, "http://wardrobe-provider.invalid/responses");
    started.resolve();
    signal?.addEventListener("abort", () => { ended.resolve(); finish.resolve(); }, { once: true });
    await finish.promise;
    return Response.json({ output_text: '{"items":[]}' });
  });
  const controller = new AbortController();
  const upload = request(`${base}/jobs`, { method: "POST", signal: controller.signal,
    body: JSON.stringify({ imageDataUrl: `data:image/png;base64,${onePixel.toString("base64")}` }) });
  await started.promise;
  controller.abort();
  await assert.rejects(upload, { name: "AbortError" });
  let deadline;
  try {
    await Promise.race([ended.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Detection kept running after cancellation")), 1000);
    })]);
  } finally { clearTimeout(deadline); }
  assert.deepEqual((await (await request(`${base}/jobs`)).json()).map(job => job.id), [id]);
});
