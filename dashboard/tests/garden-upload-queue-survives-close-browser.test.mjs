import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Closing the app used to drop every queued file and strand the one in flight.
test("queued and interrupted uploads come back after the app closes", { timeout: 45_000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    absWorkingDir: root,
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React, {useSyncExternalStore} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useGardenRestoredUploads} from './src/app/components/use-garden-restored-uploads';
      import {RestoredGardenUploadRows} from './src/app/components/restored-garden-upload-rows';
      import {startGardenUploadTask, subscribeGardenUploads, gardenUploadTasksSnapshot} from './src/lib/garden-upload-store';
      function App() {
        const uploads = useGardenRestoredUploads('itec', {onEvent: () => {}, onSettled: () => {}});
        const tasks = useSyncExternalStore(subscribeGardenUploads, gardenUploadTasksSnapshot);
        return <section><RestoredGardenUploadRows uploads={uploads}/>
          <output>{JSON.stringify(tasks.map(t => ({state: t.state, statuses: t.statuses, steps: t.steps})))}</output>
          <button onClick={() => startGardenUploadTask({clusterSlug:'itec',files:[new File(['aaaa'],'a.pdf')],options:{label:'',handwriting:false,parseWithVlm:false,generateMap:true}})}>Upload A</button>
          <button onClick={() => startGardenUploadTask({clusterSlug:'itec',files:[new File(['bbbb'],'b.pdf')],options:{label:'',handwriting:false,parseWithVlm:false,generateMap:true}})}>Upload B</button>
        </section>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` }, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
  });
  let appOpen = true;
  const activeStreams = new Map();
  const success = name => `data: ${JSON.stringify({ type: "result", success: true, slug: name })}\n\ndata: [DONE]\n\n`;
  const submitted = [];
  const uploadedFiles = [];
  let reattachments = 0;
  const server = http.createServer(async (request, response) => {
    if (request.url === "/bundle.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      response.end(bundle.outputFiles[0].text);
    } else if (request.url === "/api/ingest") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const form = await new Response(body, { headers: { "content-type": request.headers["content-type"] } }).formData();
      const file = form.get("file");
      const name = file.name;
      uploadedFiles.push({ name, content: await file.text(), garden: form.get("clusterSlug"),
        parseWithVlm: form.get("parseWithVlm"), generateMap: form.get("generateMap") });
      submitted.push(name);
      response.writeHead(200, { "Content-Type": "text/event-stream", "X-Breadboard-Runtime-Job-Id": `job_${name.replace(".", "_")}` });
      if (appOpen) {
        activeStreams.set(name, response);
        response.write(`data: ${JSON.stringify({ type: "progress", step: "Reading page 1" })}\n\n`);
        return;
      }
      response.end(success(name));
    } else if (request.url.startsWith("/api/ingest/jobs/")) {
      if (++reattachments === 1) {
        response.writeHead(200, { "Content-Type": "text/event-stream", "X-Breadboard-Runtime-Job-State": "running" });
        response.end('data: {"type":"error","error":"Runtime job control failed.","reconnect":true}\n\ndata: [DONE]\n\n');
        return;
      }
      // After a restart the Runtime has abandoned the job it was running.
      response.writeHead(200, { "Content-Type": "text/event-stream", "X-Breadboard-Runtime-Job-State": "uncertain" });
      response.end(`data: ${JSON.stringify({ type: "error", error: "Runtime job execution failed." })}\n\ndata: [DONE]\n\n`);
    } else {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end('<div id="root"></div><script src="/bundle.js"></script>');
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "garden-upload-profile-"));
  const launch = () => chromium.launchPersistentContext(profile, { headless: true, ...(executablePath ? { executablePath } : {}) });
  let context = await launch();
  t.after(async () => { await context.close(); fs.rmSync(profile, { recursive: true, force: true }); });
  const errors = [];
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));

  let page = await context.newPage();
  await page.goto(origin);
  await page.getByText("Upload A", { exact: true }).click();
  await page.getByText("Upload B", { exact: true }).click();
  await page.waitForFunction(() => document.querySelector("output").textContent.includes('"a.pdf-4":"uploading"'));
  await page.waitForFunction(() => document.querySelector("output").textContent.includes('"b.pdf-4":"pending"'));
  await page.waitForFunction(() => document.querySelector("output").textContent.includes("Reading page 1"));
  await page.waitForFunction(() => new Promise(resolve => {
    const open = indexedDB.open("breadboard-garden-upload-queue", 1);
    open.onsuccess = () => {
      const db = open.result;
      const count = db.transaction("files").objectStore("files").count();
      count.onsuccess = () => { db.close(); resolve(count.result === 2); };
    };
  }));
  assert.deepEqual(submitted, ["a.pdf"], "b.pdf is still waiting its turn");

  // The app closes: a.pdf is mid-run, b.pdf never started.
  await context.close();
  appOpen = false;
  server.closeAllConnections();
  context = await launch();
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  page = await context.newPage();
  await page.goto(origin);
  const resume = page.getByRole("button", { name: "Resume upload of a.pdf" });
  await resume.waitFor({ timeout: 5000 });
  assert.equal(reattachments, 2, "a temporary runtime outage preserves the upload until restart is confirmed");
  await page.waitForFunction(() => document.querySelector("output").textContent.includes('"b.pdf-4":"done"'));
  assert.deepEqual(submitted, ["a.pdf", "b.pdf"], "the interrupted file waits for Resume");
  await page.reload();
  await resume.waitFor();
  assert.equal(submitted.length, 2, "the card survives a second reopen");
  await resume.click();
  await page.waitForFunction(() => {
    const tasks = JSON.parse(document.querySelector("output").textContent);
    const statuses = tasks.flatMap(t => Object.entries(t.statuses));
    return tasks.every(t => t.state === "done") && statuses.some(([k, v]) => k === "a.pdf-4" && v === "done");
  });
  assert.deepEqual([...submitted].sort(), ["a.pdf", "a.pdf", "b.pdf"], "both files were uploaded again from the kept copies");
  assert.deepEqual(uploadedFiles[2], uploadedFiles[0], "Resume sends the original file and processing options");
  assert.equal(await page.getByTestId("restored-uploads").count(), 0, "no dead row is left behind");

  // Settled uploads leave nothing to replay.
  await page.waitForTimeout(300);
  await page.reload();
  await page.getByText("Upload A", { exact: true }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(submitted.length, 3, "a settled upload is never replayed");

  // Two separate submissions also hand off in order without reopening the app.
  appOpen = true;
  const isUpload = res => res.url() === origin + "/api/ingest" && res.request().method() === "POST";
  const firstStream = page.waitForResponse(isUpload);
  await page.getByText("Upload A", { exact: true }).click();
  await page.getByText("Upload B", { exact: true }).click();
  await firstStream;
  await page.waitForFunction(() => document.querySelector("output").textContent.includes('"b.pdf-4":"pending"'));
  assert.deepEqual(submitted.slice(3), ["a.pdf"]);
  const secondStream = page.waitForResponse(isUpload);
  activeStreams.get("a.pdf").end(success("a.pdf"));
  await secondStream;
  assert.deepEqual(submitted.slice(3), ["a.pdf", "b.pdf"]);
  activeStreams.get("b.pdf").end(success("b.pdf"));
  await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).every(t => t.state === "done"));
  assert.deepEqual(errors, []);
});
