// Exercise the real test adapter with a stateful probe in place of the large
// workspace. The separate Electron benchmark loads the production component.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";

const dashboard = fileURLToPath(new URL("../", import.meta.url));
const cluster = n => ({ id: n, user_id: 17, isOwner: true, name: "Reading room " + n,
  slug: "reading-room-" + n, noteCount: 0, repo_connected: false, visibility: "private",
  chat_accessible: false, fork_allowed: false });
const html = "<!doctype html><meta charset=utf-8><div id=root></div>";
const origin = "http://127.0.0.1:31001";
const path = n => "/gardens/reading-room-" + n;

async function harness() {
  const bundle = await build({
    absWorkingDir: dashboard,
    stdin: { loader: "tsx", resolveDir: dashboard, contents: `
      import { createRoot } from "react-dom/client";
      import Fixture from "./tests/helpers/workspace-binding";
      window.effects = new Set();
      createRoot(document.getElementById("root")).render(
        <Fixture viewerUserId={17} gardenId={1} clusterSlug="reading-room-1" clusterName="Reading room 1"
          isOwner clusterVisibility="private" showNavbarFlowers chatAccessible={false} forkAllowed={false} />);
    ` },
    bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "stateful-workspace", setup(builder) {
      builder.onResolve({ filter: /\/workspace-client$/ }, () => ({ path: "probe", namespace: "demo" }));
      builder.onLoad({ filter: /.*/, namespace: "demo" }, () => ({ loader: "tsx", resolveDir: dashboard, contents: `
        import { useState, useEffect } from "react";
        export default function Workspace({ gardenId, clusterName }) {
          const [count, change] = useState(0);
          useEffect(() => {
            window.effects.add(gardenId);
            return () => { window.effects.delete(gardenId); };
          }, [gardenId]);
          return <section><button onClick={() => change(n => n + 1)}>{clusterName} ({count})</button>
            <textarea placeholder="Ask anything." /></section>;
        }
      ` }));
    } }],
  });
  return bundle.outputFiles[0].text;
}

test("single-renderer Garden adapter keeps only the requested workspace interactive", async t => {
  const script = await harness();
  const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
  t.after(() => browser.close());
  for (const strategy of ["fresh", "activity", "mounted"]) {
    await t.test(strategy, async () => {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      let rows = [cluster(1), cluster(2)];
      let calls = 0;
      await page.route("**/*", route => {
        if (route.request().url() === origin + "/api/clusters") {
          calls++;
          return route.fulfill({ json: { clusters: rows } });
        }
        if (route.request().url() === origin + path(1)) return route.fulfill({ contentType: "text/html", body: html });
        return route.abort();
      });
      await page.goto(origin + path(1));
      await page.addScriptTag({ content: script });
      await page.waitForFunction(() => window.__qaSelectPrivateGarden !== undefined);
      const select = n => page.evaluate(([url, strategy]) => window.__qaSelectPrivateGarden(url, strategy),
        [path(n), strategy]);
      const visible = page.getByRole("button");
      await visible.click();
      assert(await select(2));
      assert.equal(page.url(), origin + path(2));
      assert.equal(await visible.count(), 1);
      assert.equal(await visible.textContent(), "Reading room 2 (0)");
      assert.equal(await page.locator("section").count(), strategy === "fresh" ? 1 : 2);
      assert.deepEqual(await page.evaluate(() => Array.from(window.effects).sort()), strategy === "mounted" ? [1, 2] : [2]);
      assert.equal(await page.locator("[data-qa-workspace=inactive]:not([inert])").count(), 0);
      await page.getByRole("textbox").fill("draft");
      await assert.rejects(select(1), /acquired state/);
      assert.equal(await page.getByRole("textbox").inputValue(), "draft");
      await page.getByRole("textbox").fill("");
      assert(await select(1));
      // Blurring a composer hidden by the switch can be deferred until
      // style resolution. Require focus to leave it before sending input.
      await page.waitForFunction(() => !document.activeElement?.closest('[data-qa-workspace="inactive"]'),
        undefined, { timeout: 10000 });
      await page.getByRole("textbox").click();
      assert.equal(await page.evaluate(() =>
        document.activeElement === document.querySelector('[data-qa-workspace="current"] textarea')), true);
      assert.equal(await visible.textContent(), "Reading room 1 (" + (strategy === "fresh" ? 0 : 1) + ")");
      rows = [cluster(1), { ...cluster(2), name: "Reading room 3" }];
      assert(await select(2));
      assert.equal(await visible.textContent(), "Reading room 3 (0)");
      rows = [cluster(2)];
      await assert.rejects(select(1), /empty generated Garden/);
      assert.equal(await page.locator("section").count(), 0);
      assert.equal(await page.getByRole("alert").count(), 1);
      assert.equal(calls, 4);
      assert.deepEqual(errors, []);
      await page.close();
    });
  }
});
