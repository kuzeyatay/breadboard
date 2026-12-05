import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("the published Quartz reader restores a code review only on the authored answer", {timeout: 90_000}, async () => {
  const dashboard = path.resolve(import.meta.dirname,"..");
  await import("../scripts/build-assistant-widgets.mjs");
  const bundle = await build({entryPoints:[path.resolve(dashboard,"../quartz/quartz/components/scripts/breadboardAI.inline.ts")],
    format:"iife",platform:"browser",write:false,bundle:true,plugins:[{name:"legacy-reader",setup(b) {
      // Exercise the page-scoped reader used when the shared drawer is unavailable.
      b.onResolve({filter:/publishedAssistantDrawer$/},()=>({path:"drawer",namespace:"test"}));
      b.onLoad({filter:/.*/,namespace:"test"},()=>({contents:"export function connectAssistantDrawer(root, legacy){legacy();}"}));
    }}]});
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({headless:true,...(executablePath ? {executablePath} : {})});
  try {
    const page = await browser.newPage(), errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    page.setDefaultTimeout(8000);
    await page.route("http://localhost:53150/**",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:`<!doctype html>
      <main class="breadboard-ai" data-dashboard="http://localhost:53151" data-garden="lab" data-page="intro">
      <button class="breadboard-ai-toggle">Assistant</button><section class="breadboard-ai-panel" hidden>
      <div class="breadboard-ai-messages"></div><form class="breadboard-ai-composer"><textarea class="breadboard-ai-input"></textarea>
      <button class="breadboard-ai-send">Send</button><button type="button" class="breadboard-ai-stop">Stop</button></form>
      <div class="breadboard-ai-error" hidden></div></section></main>`}));
    await page.route("http://localhost:53151/assistant-widgets/**",route=>{
      const name = path.basename(new URL(route.request().url()).pathname);
      if (!["index.html","renderer.js","renderer.css"].includes(name)) return route.abort();
      return route.fulfill({path:path.join(dashboard,"public/assistant-widgets",name)});
    });
    await page.addInitScript(() => {
      if (location.port!=="53150") return;
      window.addCleanup=()=>{};
      sessionStorage.setItem("breadboard-ai:lab:intro",JSON.stringify({sessionId:1}));
      const code="Here it is.\n\n~~~python\nprint(7)\n~~~";
      const entries=[{role:"user",content:"Write a Python script."},{role:"assistant",content:code},
        {role:"user",content:"Explain this script."},{role:"assistant",content:code}];
      window.fetch=async url => Response.json(String(url).includes("/sessions") ?
        {sessions:[{id:1,title:"Code",active:false,messages:entries}]} :
        String(url).endsWith("/api/assistant-preferences") ? {switches:{codeChangeWidgets:sessionStorage.getItem("test-widgets") === "on"}} : {});
    });
    async function openReader() {
      await page.goto("http://localhost:53150/");
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.evaluate(()=>document.dispatchEvent(new CustomEvent("nav")));
      await page.getByRole("button",{name:"Assistant",exact:true}).click();
    }
    await openReader();
    const answers=page.locator(".breadboard-ai-assistant");
    await answers.first().getByText("Here it is.", {exact:true}).waitFor();
    assert.equal(await answers.locator("iframe").count(),0);
    await page.evaluate(() => sessionStorage.setItem("test-widgets","on"));
    await openReader();
    const widget=answers.first().frameLocator("iframe");
    await widget.getByText("Code in this reply",{exact:true}).waitFor();
    await widget.getByRole("button",{name:"python",exact:true}).click();
    assert.equal(await widget.locator("section pre").innerText(),"print(7)");
    assert.equal(await answers.count(),2);
    assert.equal(await answers.last().locator("iframe").count(),0);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});
