import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { parseChatAttachments } from "../src/lib/chat-attachments-request.ts";
import { chatMessageAttachments, visibleChatMessageAttachments } from "../src/lib/chat-attachments.ts";

test("Quartz captures the PDF at Send, including queued messages, and drops it on View raw", async t => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx", contents: `
      import React, { useRef, useState } from "react";
      import { createPortal } from "react-dom";
      import { createRoot } from "react-dom/client";
      import { GardenPdfProvider, useGardenPdfView, usePublishGardenPdfView } from "./src/app/garden/garden-pdf-view";
      import { resolveGardenPdfAttachments, withGardenPdfView } from "./src/lib/garden-pdf-view";
      function Reader({ page }) {
        const container = useRef(null);
        const pdf = useRef({ getPage: async n => n === 6 ? new Promise(() => {}) :
          ({ getTextContent: async () => ({items: [{str:"Text for page " + n}]}) }) });
        usePublishGardenPdfView(true, "Circuits.pdf", page, 9, container, pdf);
        return createPortal(<div ref={container} style={{width:100, height:100}}>
          <div className="page" data-page-number={page} data-loaded="true">
            <div className="canvasWrapper"><canvas width="100" height="100" /></div>
          </div>
        </div>, document.body);
      }
      function Assistant() {
        const view = useGardenPdfView();
        window.capture = () => withGardenPdfView(view, [{name:"user.txt", type:"text", text:"user file"}]);
        window.send = attachments => resolveGardenPdfAttachments(withGardenPdfView(view, attachments));
        return <span>{view && view.title + " · page " + view.pageNumber}</span>;
      }
      function Garden() {
        const [page, setPage] = useState(4);
        window.show = setPage;
        return <GardenPdfProvider><Assistant/>{page ? <Reader page={page}/> : null}</GardenPdfProvider>;
      }
      createRoot(document.querySelector("main")).render(<Garden/>);
    ` },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const executablePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, chromium.executablePath(),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(p => p && existsSync(p));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent("<main></main>");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.getByText("Circuits.pdf · page 4").waitFor();
  const marker = await page.evaluate(() => {
    const ctx = document.querySelector("canvas").getContext("2d");
    ctx.fillStyle = "red";
    ctx.fillRect(0,0,100,100);
    window.queued = window.capture();
    ctx.fillStyle = "blue";
    ctx.fillRect(0,0,100,100);
    window.show(5);
    return window.queued[0].pdfPage;
  });
  assert.deepEqual(marker, { title: "Circuits.pdf", pageNumber: 4 });
  await page.getByText("Circuits.pdf · page 5").waitFor();
  const payload = parseChatAttachments(await page.evaluate(() => window.send(window.queued)));
  assert.equal(payload.length, 3);
  assert.deepEqual(payload[0].pdfPage, marker);
  assert.match(payload[0].text, /Text for page 4/);
  assert.doesNotMatch(payload[0].text, /full PDF is available|exceeds the size limit/);
  assert.equal(payload[1].type, "image");
  assert.equal(payload[1].context, "pdf");
  const pixel = await page.evaluate(async dataUrl => {
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.drawImage(image, 0, 0);
    return Array.from(ctx.getImageData(10, 10, 1, 1).data);
  }, payload[1].dataUrl);
  assert.deepEqual(pixel, [255, 0, 0, 255]);
  const visible = visibleChatMessageAttachments(chatMessageAttachments(payload));
  assert.deepEqual(visible.attachments.map(item => item.name), ["user.txt"]);
  const fallback = await page.evaluate(() => {
    document.querySelector(".page").dataset.loaded = "false";
    return window.send(window.capture());
  });
  assert.equal(fallback.length, 2);
  assert.equal(fallback[0].pdfPage.pageNumber, 5);
  assert.match(fallback[0].text, /view is unavailable/);
  assert.match(fallback[0].text, /Text for page 5/);
  await page.evaluate(() => window.show(6));
  await page.getByText("Circuits.pdf · page 6").waitFor();
  const stalled = await page.evaluate(() => {
    const current = document.querySelector(".page");
    current.dataset.loaded = "true";
    const neighbor = current.cloneNode(true);
    neighbor.dataset.pageNumber = "7";
    neighbor.dataset.loaded = "false";
    neighbor.style.marginTop = "-15px";
    current.after(neighbor);
    return window.send(window.capture());
  });
  assert.equal(stalled[0].pdfPage.pageNumber, 6);
  assert.equal(stalled[1].type, "image", "a pending neighbor and stalled text layer do not lose the screenshot");
  await page.evaluate(() => window.show(null));
  await page.waitForFunction(() => !document.querySelector("main").textContent);
  assert.deepEqual(await page.evaluate(() => window.capture().map(item => item.name)), ["user.txt"]);
});
