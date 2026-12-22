import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";

test("the Terminal keeps polling sessions without committing a changed observation time", async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const { outputFiles } = await build({
    absWorkingDir: root, bundle: true, write: false, jsx: "automatic", platform: "browser",
    stdin: { loader: "tsx", resolveDir: root, contents: `
      import { act, useLayoutEffect } from "react";
      import { createRoot } from "react-dom/client";
      import { useAgentActivity } from "./src/app/new-tab/use-agent-activity";
      let refresh, current, commits = 0, requests = 0;
      const interval = window.setInterval;
      window.setInterval = (fn, delay) => {
        if (delay === 2000) { refresh = fn; return 0; }
        return interval(fn, delay);
      };
      const entry = { id: "local", name: "Course", detail: "Running", state: "working", since: "2026-03-01" };
      let payload = { anthropic: [entry] };
      window.fetch = async () => ({
        ok: true, json: async () => ({
          providers: structuredClone(payload), captured_at: new Date(++requests * 2000).toISOString(),
        }),
      });
      function Status() {
        const { providers } = useAgentActivity();
        useLayoutEffect(() => { commits++; current = providers; });
        return null;
      }
      window.checkActivity = async () => {
        const app = createRoot(document.createElement("div"));
        await act(async () => app.render(<Status/>));
        if (current.anthropic?.[0]?.state !== "working") throw new Error("Initial activity missing");
        const first = commits;
        for (let i = 0; i < 10; i++) await act(refresh);
        const unchanged = commits - first;
        entry.state = "waiting";
        entry.waiting_for = "Permission";
        await act(refresh);
        const waiting = current.anthropic[0];
        entry.name = "Changed name";
        await act(refresh);
        const name = current.anthropic[0].name;
        payload = {};
        await act(refresh);
        await act(async () => app.unmount());
        return { requests, unchanged, transitions: commits - first - unchanged,
          waiting: waiting.waiting_for, name, empty: !current.anthropic };
      };
    ` },
  });
  const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  const browser = await chromium.launch({ headless: true, ...(existsSync(edge) ? { executablePath: edge } : {}) });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: outputFiles[0].text });
    const result = await page.evaluate(() => window.checkActivity());
    t.diagnostic(JSON.stringify(result));
    assert.deepEqual(result, { requests: 14, unchanged: 0, transitions: 3, waiting: "Permission", name: "Changed name", empty: true });
  } finally { await browser.close(); }
});
