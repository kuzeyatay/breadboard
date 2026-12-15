import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const dashboard = fileURLToPath(new URL("../", import.meta.url));

// Run both real effects, NextAuth and the Recall lifecycle. The fixture
// provides the path, a fake desktop bridge and a local session endpoint.
async function bundle(rollback) {
  const result = await build({
    absWorkingDir: dashboard,
    stdin: { loader: "tsx", resolveDir: dashboard, contents: `
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import Recall from "./src/app/components/recall-autostart";
      import Relay from "./src/app/components/chatgpt-web-tab-agent";
      import { getNavigationSession } from "./src/app/components/navigation-session";
      const root = createRoot(document.querySelector("main"));
      window.go = path => {
        history.replaceState(null, "", path);
        flushSync(() => root.render(<><Recall /><Relay /></>));
      };
      window.read = getNavigationSession;
    ` },
    bundle: true, write: false, jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_BREADBOARD_SHARE_NAVIGATION_SESSION": rollback ? '"0"' : "undefined",
      "process.env": "{}",
    },
    plugins: [{ name: "desktop", setup(builder) {
      builder.onResolve({ filter: /^(next\/navigation|@\/lib\/desktop-browser-tabs)$/ },
        args => ({ path: args.path, namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
        export const usePathname = () => location.pathname;
        export const chatgptWebTabRelayAvailable = () => window.hasBridge;
        export const requestChatgptWebTabInDesktop = () => { throw Error("Unexpected desktop request"); };
      ` }));
    } }],
  });
  return result.outputFiles[0].text;
}

test("navigation checks the current session once for both root effects", async t => {
  const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
  t.after(() => browser.close());
  for (const rollback of [true, false]) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => route.request().isNavigationRequest()
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html><main></main>" }) : route.abort());
    await page.goto("http://127.0.0.1:31001/");
    await page.evaluate(() => {
      window.hasBridge = true;
      window.owner = null;
      window.counts = { session: 0, recall: 0, relay: 0 };
      window.held = [];
      Object.defineProperty(navigator, "locks", { value: {
        async request(name, { signal }) {
          if (!signal.aborted && name === "breadboard:chatgpt-web-tab-relay") window.counts.relay++;
        },
      } });
      window.fetch = async (url, opts) => {
        if (url === "/api/auth/session") {
          window.counts.session++;
          const data = window.owner ? { user: { id: window.owner } } : {};
          if (window.hold) await new Promise(resolve => window.held.push(resolve));
          return Response.json(data);
        }
        if (url === "/api/recall/autostart" && opts.method === "POST") {
          window.counts.recall++;
          return Response.json({ result: { outcome: "disabled" } });
        }
        throw Error("Unexpected fetch");
      };
    });
    await page.addScriptTag({ content: await bundle(rollback) });
    const read = () => page.evaluate(() => window.counts);
    const perPath = rollback ? 2 : 1;
    await page.evaluate(() => window.go("/auth/login"));
    assert.deepEqual(await read(), { session: perPath, recall: 0, relay: 0 });
    await page.evaluate(async () => {
      window.owner = "7";
      for (let i = 0; i < 50; i++) {
        window.go("/gardens/room-" + (i % 2));
        // Let this selection finish before the next switch. The separate
        // rapid sequence below deliberately cancels pending effects.
        const deadline = performance.now() + 3000;
        while (window.counts.relay < i + 1) {
          if (performance.now() > deadline) throw Error("Session check did not reach the relay");
          await new Promise(resolve => setTimeout(resolve, 1));
        }
      }
    });
    await page.waitForFunction(() => sessionStorage.getItem("breadboard:recall-autostart:v2:7") === "1",
      undefined, { timeout: 3000 });
    assert.deepEqual(await read(), { session: 51 * perPath, recall: 1, relay: 50 });
    assert.equal(await page.evaluate(() => localStorage.getItem("nextauth.message")), null);

    // Old replies after A -> B -> A cannot announce or start the relay.
    await page.evaluate(() => {
      window.hold = true;
      window.owner = "8";
      window.go("/a");
      window.go("/b");
      window.hold = false;
      window.owner = "9";
      window.go("/a");
    });
    assert.equal(await page.evaluate(() => window.held.length), 2 * perPath);
    await page.evaluate(() => window.held.splice(0).reverse().forEach(release => release()));
    await page.waitForFunction(() => window.counts.relay === 51 &&
      sessionStorage.getItem("breadboard:recall-autostart:v2:9") === "1", undefined, { timeout: 3000 });
    assert.deepEqual(await read(), { session: 54 * perPath, recall: 2, relay: 51 });
    assert.deepEqual(await page.evaluate(() => ["7", "8", "9"].map(id =>
      sessionStorage.getItem("breadboard:recall-autostart:v2:" + id))), ["1", null, "1"]);
    await page.evaluate(() => {
      window.hasBridge = false;
      window.go("/alone");
    });
    assert.deepEqual(await read(), { session: 54 * perPath + 1, recall: 2, relay: 51 });
    // An unpaired request expires at the microtask boundary even if unresolved.
    const distinct = await page.evaluate(async () => {
      window.hold = true;
      const a = window.read("/a", "recall");
      await Promise.resolve();
      const b = window.read("/a", "relay");
      const c = window.read("/b", "recall");
      const d = window.read("/b", "recall");
      window.held.splice(0).forEach(release => release());
      await Promise.all([a, b, c, d]);
      return new Set([a, b, c, d]).size;
    });
    assert.equal(distinct, 4);
    assert.deepEqual(errors, []);
    await page.close();
  }
});
