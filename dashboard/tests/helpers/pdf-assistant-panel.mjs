import assert from "node:assert/strict";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");
const origin = "https://pdf-panel.test";
const field = '#pdf-assistant-panel textarea[aria-label="Ask about this PDF."]';
const launch = '[aria-label="Open PDF assistant"]';

// Exercise the real session restore, draft, hidden panel and composer.
// Only the reader page, document bytes and backend are simulated.
export async function assistantBundle(mode) {
  const bundle = await build({
    absWorkingDir: root, write: false, bundle: true, minify: true,
    format: "iife", platform: "browser", target: "es2022", outfile: "reader.js",
    jsx: "automatic", loader: { ".module.css": "local-css" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}",
      "process.env.NEXT_PUBLIC_BREADBOARD_PDF_PANEL_ON_INTENT": JSON.stringify(mode) ?? "undefined" },
    stdin: { loader: "tsx", resolveDir: root, contents: `
      import { useRef } from "react";
      import { createRoot } from "react-dom/client";
      import Assistant from "./src/app/components/pdf-assistant";
      import { chatDraftKey, writeChatDraft } from "./src/lib/conversations/drafts";
      if (window.scenario === "draft") {
        writeChatDraft(localStorage, chatDraftKey("fixture", null), "Unsent question");
      }
      function Reader() {
        const container = useRef(null);
        return <><main ref={container}><div className="page" data-page-number="1">
          <div className="textLayer"><span>Measured passage</span></div>
        </div></main>
          <Assistant title="Reader" documentKey="fixture" fileName="fixture.pdf" pageNumber={1}
            pageCount={64} loading={false} selectionEnabled containerRef={container}
            pdfDocumentRef={useRef(null)} getBytes={async()=>new Uint8Array()}
            onAskInChat={window.scenario === "embedded" ? ()=>{} : undefined} /></>;
      }
      createRoot(document.getElementById("root")).render(<Reader/>);
    ` },
    plugins: [{ name: "standalone-reader", setup(b) {
      // The script exercises no dynamic dialogs. Avoid packaging the app's
      // optional editors and media drivers into this single test bundle.
      b.onResolve({ filter: /.*/ }, args => {
        if (args.kind === "dynamic-import") return { external: true, path: args.path };
        if (args.path === "next/navigation") return { path: args.path, namespace: "fixture" };
      });
      b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: "export const useRouter=()=>({}), usePathname=()=>location.pathname, useSearchParams=()=>new URLSearchParams(location.search);",
      }));
    } }],
  });
  return bundle.outputFiles.find(f => f.path.endsWith(".js")).text;
}

export async function panelPage(browser, bundle, scenario = "empty") {
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  const reads = new Map();
  page.on("pageerror", e => errors.push(e.message));
  const session = { id: "conv_fixture", pageSlug: "fixture", messages: [
    { id: "a", role: "user", content: "Restored question" },
  ] };
  await page.route("**/*", route => {
    const { origin: host, pathname } = new URL(route.request().url());
    if (host !== origin) return route.abort();
    if (pathname === "/pdf") return route.fulfill({ contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><style>.hidden{display:none}aside{width:420px;max-height:800px}textarea{width:280px}</style><div id="root"></div>' });
    reads.set(pathname, 1 + (reads.get(pathname) ?? 0));
    const payload = {
      ok: true, models: [], sessions: scenario === "session" ? [session] : [], session,
      messages: [], highlights: [], groups: { skills: [], prompts: [], agents: [], mcp: [] },
      agents: [{ id: "a", slug: "helper", name: "Helper", services: [] }], divisions: [{ slug: "main" }],
      capability: { mode: "knowledge" }, skills: [], bots: [], artifacts: [],
    };
    return route.fulfill({ json: payload });
  });
  const reader = page.locator("[data-pdf-assistant-panel]");
  const composer = page.locator(field);
  const button = page.locator(launch);
  try {
    await page.goto(origin + "/pdf" + (scenario === "launch" ? "?assistantChat=conv_fixture" : ""));
    await page.evaluate(({ scenario, field, launch }) => {
      window.scenario = scenario;
      window.clickAt = 0;
      window.focusDelay = null;
      document.addEventListener("pointerover", e => {
        if (e.isTrusted && e.target.closest(launch)) window.enterAt = performance.now();
      }, true);
      document.addEventListener("pointerdown", e => {
        if (e.isTrusted && e.target.closest(launch)) window.downAt = performance.now();
      }, true);
      document.addEventListener("click", e => {
        if (e.isTrusted && e.target.closest(launch)) {
          window.clickAt = performance.now();
          window.focusDelay = null;
        }
      }, true);
      document.addEventListener("focusin", e => {
        if (window.clickAt && e.target.matches(field)) {
          const now = performance.now();
          window.focusDelay = now - window.clickAt;
          window.downDelay = now - window.downAt;
          window.enterDelay = now - window.enterAt;
          window.clickAt = 0;
        }
      });
    }, { scenario, field, launch });
    await page.addScriptTag({ content: bundle });
    await reader.waitFor({ state: "attached" });
    if (scenario === "empty") await page.locator('[data-pdf-assistant-idle="true"]').waitFor({ state: "attached" });
    if (scenario === "launch") await composer.waitFor();
    assert.deepEqual(errors, []);
  } catch (e) {
    await page.close();
    if (errors.length) throw Error(errors.join(", "));
    throw e;
  }
  async function activate() {
    const box = await button.boundingBox();
    assert(box);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForFunction(() => window.focusDelay !== null);
    return page.evaluate(field => {
      if (!document.activeElement?.matches(field)) throw Error("Click missed the PDF composer");
      return { click: window.focusDelay, down: window.downDelay, enter: window.enterDelay };
    }, field);
  }
  return { page, reader, button, composer, reads, errors, activate };
}
