import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { renderQuartzDocument } from "../../dashboard/src/lib/generated/quartz-reader.mjs";

const dashboard = path.resolve(import.meta.dirname, "../../dashboard");
const { build } = createRequire(path.join(dashboard, "package.json"))("esbuild");
const extension = path.resolve(import.meta.dirname, "../extensions/chatgpt-quartz");
const render = async content => (await renderQuartzDocument({
  content, relativePath: "test/note.md", contentRoot: ".", allFiles: ["test/note.md"]
})).html;

test("popup attaches to an existing conversation and New Note saves every visual", async t => {
  // A test-only worker gives Playwright the random extension origin. No
  // content script is registered, as on a tab opened before installation.
  const dir = await mkdtemp(path.join(tmpdir(), "quartz-popup-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  await cp(extension, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  delete manifest.content_scripts;
  manifest.background = { service_worker: "worker.js" };
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(path.join(dir, "worker.js"), "chrome.runtime.onInstalled.addListener(() => {});");
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ["--disable-extensions-except=" + dir, "--load-extension=" + dir],
  });
  context.setDefaultTimeout(15000);
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const chat = context.pages()[0];
    await chat.route("https://chatgpt.com/**", route => route.fulfill({ contentType: "text/html", body: `
      <article><div data-message-author-role="assistant"><p>First plot</p>
        <div role="group"></div>
        <p>Conclusion</p></div><button data-testid="copy-turn-action-button">Copy</button></article>
      <article><div data-message-author-role="assistant"><p>Second answer</p></div></article>` }));
    await chat.goto("https://chatgpt.com/c/fixture");
    await chat.evaluate(() => {
      // Exercise enough charts to catch payload truncation and timeouts on
      // long answers. Real chart HTML also contains large arrays of samples.
      const group = document.querySelector('[role="group"]');
      const data = Array.from({ length: 6500 }, (_, i) => Math.sin(i / 100).toFixed(7));
      for (let i = 1; i <= 26; i++) {
        const owner = group.appendChild(document.createElement("div"));
        const frame = owner.appendChild(document.createElement("iframe"));
        frame.title = "Graph " + i;
        const fragment = '<div>Graph ' + i + '</div><template>' + JSON.stringify(data) + '</template>' +
          '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>';
        owner.__reactFiber$fixture = { return: { memoizedProps: { fragment } } };
      }
    });
    const form = await build({
      stdin: {
        contents: `import { createRoot } from "react-dom/client";
          import NewNoteButton from "./src/app/components/new-note-button";
          createRoot(document.querySelector("main")).render(<NewNoteButton clusterSlug="test" />);`,
        loader: "tsx", resolveDir: dashboard,
      },
      jsx: "automatic", platform: "browser", bundle: true, write: false,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    const note = await context.newPage();
    await note.route("https://garden.test/**", route => {
      switch (new URL(route.request().url()).pathname) {
        case "/": return route.fulfill({ contentType: "text/html", body: "<!doctype html><main></main>" });
        case "/api/folders": return route.fulfill({ json: { folders: [] } });
        case "/api/documents": return route.fulfill({ json: { success: true } });
        default: return route.abort();
      }
    });
    await note.goto("https://garden.test/");
    await note.addScriptTag({ content: form.outputFiles[0].text });
    await note.getByRole("button", { name: "New note" }).click();
    await note.getByPlaceholder("Note title").fill("Study");
    const popup = await context.newPage();
    // A test tab takes focus unlike a real action popup. Restore the active
    // tab query only. executeScript, its MAIN world, and the clipboard are real.
    await popup.addInitScript(() => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = () => query({ url: "https://chatgpt.com/*" });
    });
    await popup.goto(new URL(manifest.action.default_popup, worker.url()).href);
    await popup.getByRole("button", { name: /26 visuals.*First plot/ }).click();
    await popup.locator("#copy").click();
    await popup.getByText("Copied for Quartz · 26 interactive").waitFor();
    await note.bringToFront();
    await note.getByPlaceholder("Write your markdown here.").evaluate(el => {
      el.addEventListener("paste", e => { window.markdown = e.clipboardData.getData("text/x-breadboard-markdown"); });
      el.focus();
    });
    await note.keyboard.press("Control+v");
    const result = await note.evaluate(() => window.markdown);
    assert.ok(result?.startsWith("First plot") && result.endsWith("Conclusion"));
    // Breadboard's New Note form sends only the textarea value as content.
    // Exercise its native paste, Markdown file and reader separately from
    // the rich editor, which consumes text/x-breadboard-markdown instead.
    const request = note.waitForRequest("https://garden.test/api/documents");
    await note.getByRole("button", { name: "Save" }).click();
    const newNote = (await request).postDataJSON().content;
    assert.ok(newNote === result, "New Note must submit every embed");
    const saved = path.join(dir, "note.md");
    await writeFile(saved, '---\ntitle: Study\n---\n\n' + newNote, "utf8");
    const reopened = await render(await readFile(saved, "utf8"));
    assert.equal((reopened.match(/<iframe /g) || []).length, 26);
    assert.deepEqual(Array.from(result.matchAll(/<iframe title="Graph (\d+)"/g), match => +match[1]),
      Array.from({ length: 26 }, (_, i) => i + 1));
    assert.doesNotMatch(result, /Second answer/);
    assert.equal(await chat.locator("[data-quartz-copy]").count(), 1);
  } finally { await context.close(); }
});

// A real MV3 install, cross-origin native clipboard, Quartz editor and reader.
// Only the two websites and the document store are local test doubles.
test("ChatGPT copy → Quartz paste, save, reopen and interact", async () => {
  const bundle = await build({
    entryPoints: [path.join(dashboard, "src/lib/quartz-editor/index.ts")], bundle: true, write: false,
    outfile: "editor.js", platform: "browser", format: "iife", globalName: "BreadboardDocumentEditor"
  });
  const widget = process.env.QUARTZ_TEST_WIDGET
    ? await readFile(process.env.QUARTZ_TEST_WIDGET, "utf8")
    : '<label>Travel <input type="range" max="40" value="0"></label><output>0 mm</output>' +
      '<script>document.querySelector("input").oninput=e=>document.querySelector("output").textContent=e.target.value+" mm"</script>';
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
    viewport: { width: 1100, height: 1000 }
  });
  context.setDefaultTimeout(7500);
  try {
    const chat = context.pages()[0];
    const note = await context.newPage();
    const seen = [];
    const errors = [];
    for (const page of [chat, note]) page.on("pageerror", error => errors.push(error.message));
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      const html = body => route.fulfill({ contentType: "text/html; charset=utf-8", body });
      if (url.hostname === "chatgpt.com") return html(`<!doctype html>
        <article data-testid="conversation-turn-1"><div data-message-author-role="user">Private question</div></article>
        <article data-testid="conversation-turn-2">
          <div data-message-author-role="assistant"><div class="markdown"><h2>Sliding motion</h2>
          <p>Start <strong>here</strong> with the model.</p></div></div>
          <div class="runner"><iframe width="740" height="550" sandbox="allow-scripts" src="https://cdn.platform.openai.com/deployments/dil/v15/runner.html"></iframe></div>
          <div data-message-author-role="assistant"><div class="markdown">
            <p>After the model comes the plot.</p><canvas width="250" height="90"></canvas>
            <p>End of answer.</p><pre><code class="language-js">a &lt; b</code></pre>
            <button>Copy code</button></div></div>
          <button data-testid="copy-turn-action-button">Copy</button>
        </article>
        <article data-testid="conversation-turn-3"><div data-message-author-role="assistant"><p>Text only</p></div>
          <button data-testid="copy-turn-action-button" onclick="window.normal=true">Copy text</button></article>`);
      if (url.hostname === "cdn.platform.openai.com") return html("<p>Generic runner</p>");
      if (url.hostname === "quartz.test") return html(`<!doctype html><meta charset="utf-8">
        <style>body{width:800px;margin:20px auto;font:17px system-ui}img{max-width:100%}</style>
        <h1 class="article-title">Quartz</h1><div class="markdown-actions" data-note-slug="test/note"></div>
        <article class="popover-hint"></article>`);
      seen.push(url.origin);
      return route.abort();
    });
    await chat.goto("https://chatgpt.com/c/fixture");
    await chat.evaluate(source => {
      // ChatGPT's sandbox receives the fragment from its owning component.
      document.querySelector(".runner").__reactFiber$fixture = { return: { memoizedProps: { embeddedHtml: source } } };
      const ctx = document.querySelector("canvas").getContext("2d");
      ctx.fillStyle = "#187358";
      ctx.fillRect(10, 4, 140, 50);
    }, widget);
    let doc = { title: "Test", tags: [], revision: "1", body: "", canEdit: true, accountId: "test" };
    await note.exposeFunction("request", async ({ action, payload }) => {
      if (action === "get") return doc;
      if (action === "preview") return { fragments: await Promise.all(payload.fragments.map(async f => ({ id: f.id, html: await render(f.source) }))) };
      assert.equal(action, "save");
      assert.equal(payload.baseRevision, doc.revision);
      doc = { ...doc, body: payload.body, revision: String(Number(doc.revision) + 1) };
      return { revision: doc.revision };
    });
    await note.goto("https://quartz.test/test/note");
    await note.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
    await note.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
    await note.evaluate(async () => {
      window.addEventListener("message", async ({ data }) => {
        if (data.type !== "second-brain:document-editor") return;
        const result = await window.request(data);
        window.postMessage({ ...data, ...result, type: "second-brain:document-editor-result", ok: true }, location.origin);
      });
      await window.BreadboardDocumentEditor.mount({ slug: "test/note", origin: location.origin });
      await window.__quartzDocumentEditor.setEditable(true);
    });
    const copy = chat.getByRole("button", { name: "Copy", exact: true });
    const paste = async () => {
      await note.bringToFront();
      await note.locator(".ProseMirror").focus();
      await note.keyboard.press("Control+v");
      await note.evaluate(() => window.__quartzDocumentEditor.flush());
    };
    await chat.bringToFront();
    await chat.getByText("Copy text").click();
    assert.equal(await chat.evaluate(() => window.normal), true);
    await copy.click();
    assert.match(await chat.getByRole("status").innerText(), /2 visualizations/);
    await paste();
    assert.ok(doc.body.startsWith("## Sliding motion\n\nStart **here** with the model."));
    assert.ok(doc.body.includes('sandbox="allow-scripts"'));
    assert.ok(doc.body.includes("```js\na < b\n```"));
    assert.doesNotMatch(doc.body, /Private question|Copy code|Generic runner|Text only|allow-same-origin/);
    await note.locator("article iframe").waitFor();
    await note.locator("article img").waitFor();
    assert.equal(await note.locator("article img").evaluate(img => img.decode().then(() => img.naturalWidth)), 250);
    await note.keyboard.press("Control+z");
    await note.evaluate(() => window.__quartzDocumentEditor.flush());
    assert.equal(doc.body, "");

    await chat.bringToFront();
    await chat.evaluate(() => {
      const range = document.createRange();
      range.setStart(document.querySelector(".markdown p").firstChild, 3);
      range.setEnd(document.querySelectorAll(".markdown p")[1].firstChild, 5);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    await chat.keyboard.press("Control+c");
    await paste();
    assert.ok(doc.body.startsWith("rt **here**") && doc.body.endsWith("After"));
    assert.ok(doc.body.includes("<iframe") && !doc.body.includes("data:image/"));
    await note.keyboard.press("Control+z");
    await chat.bringToFront();
    await copy.click();
    await paste();

    const saved = doc.body;
    await note.reload();
    const html = await render(saved);
    await note.locator("article").evaluate((article, value) => { article.innerHTML = value; }, html);
    const order = await note.locator("article").evaluate(el => Array.from(el.children, n => n.tagName));
    assert.deepEqual(order.slice(0, 6), ["H2", "P", "IFRAME", "P", "P", "P"]);
    const frame = note.frameLocator("article iframe");
    const slider = frame.locator('input[type="range"]').first();
    await slider.focus();
    await slider.press("End");
    const output = frame.locator("output").first();
    assert.match(await output.innerText(), /^40\b/);
    await slider.press("Home");
    assert.match(await output.innerText(), /^0\b/);
    await slider.press("End");
    assert.equal(await slider.evaluate(() => {
      try { return !!parent.document; } catch { return false; }
    }), false);
    if (process.env.QUARTZ_TEST_PREVIEW) await note.screenshot({ path: process.env.QUARTZ_TEST_PREVIEW, fullPage: true });

    // The runner URL alone cannot replay a visualization. Keep its place
    // with an explicit link, and still copy other visuals from the same turn.
    await chat.bringToFront();
    await chat.evaluate(() => {
      delete document.querySelector(".runner").__reactFiber$fixture;
      document.querySelector("canvas").outerHTML =
        '<svg width="200" height="90" viewBox="0 0 200 90"><text x="10" y="40">Δ = 40</text></svg>';
    });
    await copy.click();
    assert.match(await chat.getByRole("status").innerText(), /linked/);
    await note.bringToFront();
    await note.evaluate(() => {
      const field = document.body.appendChild(document.createElement("textarea"));
      field.addEventListener("paste", event => {
        window.quartzPaste = event.clipboardData.getData("text/x-breadboard-markdown");
      });
      field.focus();
    });
    await note.keyboard.press("Control+v");
    const fallback = await note.evaluate(() => window.quartzPaste);
    assert.ok(fallback.includes("[View visualization in ChatGPT](<https://chatgpt.com/c/fixture>)"));
    assert.ok(fallback.includes("data:image/svg+xml;base64,"));
    assert.doesNotMatch(fallback, /runner\.html|<iframe/);
    const plain = await note.locator("textarea").inputValue();
    assert.ok(plain.includes("Start **here**"));
    assert.ok(plain === fallback, "Markdown fields must retain snapshots and fallback links");

    await chat.bringToFront();
    await chat.evaluate(() => window.getSelection().selectAllChildren(document.querySelector(".markdown p")));
    await chat.keyboard.press("Control+c");
    await note.bringToFront();
    await note.locator("textarea").focus();
    await note.keyboard.press("Control+v");
    assert.equal(await note.evaluate(() => window.quartzPaste), "");

    // ChatGPT's newer virtualized turns have neither an article nor a
    // copy-turn-action-button. Native DIL widgets must be copied as a unit.
    await chat.bringToFront();
    await chat.evaluate(() => {
      document.body.innerHTML = `<div data-virtualized-turn><div data-turn-key>
        <div data-chatgpt-assistant-response><h4>Assistant</h4><div data-response-body>
          <div data-dil-response>
            <h2><strong>Current </strong>values</h2>
            <p>Before <span class="katex"><annotation encoding="application/x-tex">x^2</annotation></span></p>
            <div data-d-component="card" style="background:white;width:420px;padding:12px">
              <button>Selected</button>
              <svg width="200" height="90"><circle cx="30" cy="30" r="15" fill="red"/></svg>
              <div data-d-component="slider"><span role="slider">0.25</span></div>
            </div><p>Between</p>
            <div data-d-component="card" style="width:330px;height:120px">Value = 15%</div>
            <p>After</p>
          </div></div></div>
        <div data-markdown-copy><button aria-label="Copy">Copy</button></div>
      </div></div>`;
    });
    await copy.click();
    assert.match(await chat.getByRole("status").innerText(), /2 static/);
    await note.bringToFront();
    await note.locator("textarea").focus();
    await note.keyboard.press("Control+v");
    const native = await note.evaluate(() => window.quartzPaste);
    assert.ok(native.startsWith("## Current values\n\nBefore $x^2$"), JSON.stringify(native.slice(0, 100)));
    assert.ok(native.endsWith("After"));
    assert.doesNotMatch(native, /Assistant|Copy|role=|<script/);
    const cards = Array.from(native.matchAll(/data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/g),
      match => Buffer.from(match[1], "base64").toString("utf8"));
    assert.equal(cards.length, 2);
    assert.match(cards[0], /Selected/);
    assert.match(cards[0], /0\.25/);
    assert.match(cards[1], /15%/);
    await note.locator("article").evaluate((article, value) => { article.innerHTML = value; }, await render(native));
    const widths = await note.locator("article img").evaluateAll(images =>
      Promise.all(images.map(async img => { await img.decode(); return img.naturalWidth; })));
    assert.deepEqual(widths, [444, 330]);

    // Current ChatGPT mounts a titled about:blank frame programmatically,
    // outside the DIL layout. The component above it owns the actual document.
    // Exercise both the inline action and the same serializer used by the popup.
    await chat.bringToFront();
    const chart = '<style>svg{width:300px;height:120px}</style>' +
      '<!--' + "padding".repeat(5000) + '-->' +
      '<input type="range" min="0" max="10" value="1"><output></output><svg></svg>' +
      '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>' +
      '<script>const x=d3.scaleLinear().domain([0,10]).range([0,300]);' +
      'const input=document.querySelector("input");const line=d3.select("svg").append("path");' +
      'input.oninput=()=>{document.querySelector("output").textContent=x(input.value);' +
      'line.attr("d",d3.line()([[0,0],[x(input.value),50]]))};input.oninput()</script>';
    await chat.evaluate(source => {
      document.body.innerHTML = '<div data-virtualized-turn><div data-turn-key>' +
        '<div data-chatgpt-assistant-response><div data-response-body><div data-markdown-text-style>' +
        '<h2>Voltage</h2><p>Before <span data-math-source="I(t)" data-math-display="false">wrong</span></p>' +
        '<div data-markdown-copy><div role="group"><iframe title="Spike" style="height:300px"></iframe></div></div>' +
        '<p>After</p><iframe title="Unrelated"></iframe></div></div></div>' +
        '<div data-markdown-copy><button aria-label="Copy">Copy</button></div></div></div>';
      document.querySelector('[role="group"]').__reactFiber$dummy = {
        return: { return: { memoizedProps: { fragment: source } } }
      };
    }, chart);
    // Reopening the popup must not duplicate actions on an existing tab.
    await chat.addScriptTag({ path: path.join(extension, "copy.js") });
    const inline = chat.getByRole("button", { name: "Copy to Quartz" });
    await inline.waitFor();
    assert.equal(await inline.count(), 1);
    const result = await chat.evaluate(() => {
      const api = window[Symbol.for("breadboard.chatgpt-quartz")];
      const [answer] = api.list();
      return { visuals: answer.visuals, ...api.get(answer.id) };
    });
    assert.equal(result.visuals, 1);
    assert.equal(result.copied, 1);
    assert.match(result.markdown, /Before \$I\(t\)\$\n\n<iframe title="Spike"/);
    assert.doesNotMatch(result.markdown, /wrong|Unrelated|Copy to Quartz/);
    await inline.click();
    await note.bringToFront();
    await note.locator("textarea").fill("");
    await note.keyboard.press("Control+v");
    const pasted = await note.locator("textarea").inputValue();
    assert.ok(pasted === result.markdown, "New Note must retain the interactive plot");
    assert.ok(pasted === await note.evaluate(() => window.quartzPaste));
    await note.locator("article").evaluate((article, value) => { article.innerHTML = value; }, await render(pasted));
    const plot = note.frameLocator('article iframe[title="Spike"]');
    await plot.locator("input").press("End");
    assert.equal(await plot.locator("output").innerText(), "300");
    assert.equal(await plot.locator("path").getAttribute("d"), "M0,0L300,50");
    assert.equal(await plot.locator("input").evaluate(() => {
      try { return !!parent.document; } catch { return false; }
    }), false);
    await chat.bringToFront();
    await copy.click();
    assert.match(await chat.getByRole("status").innerText(), /1 visualization/);
    assert.deepEqual(seen, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
