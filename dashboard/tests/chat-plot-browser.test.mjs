import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import postcss from "postcss";
import { chromium } from "playwright";
import { bundleBrowserScript } from "./helpers/bundle-browser-script.mjs";

const root = path.resolve(import.meta.dirname, "..");
const sample = (formula, options = {}) => [
  "The two costs agree at \\(x=8\\).", "",
  "```bb-plot", JSON.stringify({ x: ["Visits",0,16], y: "Cost ($)", f: formula, at: 8, ...options }), "```",
  "", "After that, A costs less.",
].join("\n");

test("the shared answer renderer draws a self-contained plot in narrow and wide chats", { timeout: 60_000 }, async t => {
  const bundle = await bundleBrowserScript({
    bundle: true, jsx: "automatic", platform: "browser", format: "iife", logLevel: "silent",
    alias: { "@":path.join(root,"src") },
    stdin: { resolveDir:root, loader:"tsx", contents: `
      import {createRoot} from "react-dom/client";
      import {useState} from "react";
      import "katex/dist/katex.min.css";
      import ChatMarkdown from "./src/app/components/chat-markdown";
      function App() {
        const [content,update]=useState("");
        window.update=update;
        return <ChatMarkdown content={content} compact/>;
      }
      createRoot(document.getElementById("root")).render(<App/>);
    ` },
  });
  const sheet = postcss.parse(fs.readFileSync(path.join(root,"src/app/globals.css"),"utf8"));
  const css = sheet.nodes.filter(n => n.type === "rule" && n.selector.includes("data-chat-diagram"))
    .map(node => node.toString()).join("\n");
  const browser = await chromium.launch({ headless:true, ...(process.platform === "win32" ? {channel:"msedge"} : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [], external = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route(/^https?:/, route => { external.push(route.request().url()); return route.abort(); });
  await page.setContent('<meta charset="utf-8"><style>body{font:14px/1.55 "Segoe UI",sans-serif;color:#dfe5e1;background:#1b231f;--botanical:#9ac6ac;margin:12px}'+css+'</style><main id="root"></main>');
  await page.addScriptTag({content:bundle});
  await page.waitForFunction(() => !!window.update);
  const bounds = figure => figure.evaluate(svg => {
      const box=svg.getBoundingClientRect();
      const invalid=[];
      const labels = [...svg.querySelectorAll("text")];
      for (const t of labels) {
        const b=t.getBoundingClientRect();
        if(b.width===0||b.left<box.left-1||b.right>box.right+1||b.top<box.top-1||b.bottom>box.bottom+1)invalid.push(t.textContent);
        for (const other of labels) {
          if(other===t)continue;
          const a=other.getBoundingClientRect();
          if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>1 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1)
            invalid.push([t.textContent,other.textContent]);
        }
      }
      return {invalid, width:box.width, overflow:document.documentElement.scrollWidth-window.innerWidth};
    });
  const answer=sample({"Plan A":"24+2*x","Plan B":"5*x"});
  for (const width of [330, 484, 890]) {
    await page.setViewportSize({width,height:670});
    await page.evaluate(s => window.update(s), answer);
    const figure=page.locator("[data-chat-diagram][data-selection-exclude] svg[data-chat-plot]");
    await figure.waitFor({timeout:5000});
    assert.equal(await figure.locator("polyline").count(),2);
    assert.equal(await page.locator("pre").count(),0);
    assert.match(await figure.getAttribute("aria-label"),/Plan A.*8, 40.*Plan B/);
    assert.equal(await page.locator(".katex").count(),1);
    assert.match(await page.locator("main").textContent(),/After that, A costs less/);
    const check = await bounds(figure);
    assert.deepEqual(check.invalid,[]);
    assert.equal(check.overflow,0);
    assert.ok(check.width>260 && check.width<=512);
    if (process.env.BREAD_PLOT_SHOTS) await page.locator("main").screenshot({path:path.join(process.env.BREAD_PLOT_SHOTS,"plot-"+width+".png")});
  }
  await page.setViewportSize({width:330,height:720});
  for (const [id,data] of Object.entries({
    wide:{x:["WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW",0,16],y:"物体速度随时间变化的关系图横坐标表示经过的时间秒以及移动的距离",at:2.7182818,
      f:{"First velocity estimate":"1e9*x^2","Initial velocity for model B":"-1e9*x","Measured velocity estimate":"sin(x)*1e10"}},
    fine:{x:["Measured charge (C)",2e-7,2.0008e-7],y:"Reading (mV)",f:"1e13*x",at:2.0005e-7},
    tiny:{x:["Time (s)",0,4],y:"Temperature (°C)",f:"200+0.001*x",at:2},
    tangent:{x:["Time (s)",0,0.05],y:"Stored volume (L)",f:"30+12*x",at:0.01},
    sudden:{x:["Time (s)",-1,4],y:"Inflow (L/s)",f:"4",before:[0,-1],at:0},
    onset:{x:["Time (s)",-1,4],y:"Level (cm)",f:"14-10*exp(-x)",before:[0,4],at:1},
  })) {
    await page.evaluate(s => window.update(s),sample(data.f,data));
    await page.waitForFunction(y=>document.querySelector("[data-chat-plot] text")?.textContent===y, data.y, {timeout:3000});
    const check = await bounds(page.locator("[data-chat-plot]"));
    assert.deepEqual(check.invalid,[],id);
    assert.equal(check.overflow,0);
    if (process.env.BREAD_PLOT_SHOTS) await page.locator("main").screenshot({path:path.join(process.env.BREAD_PLOT_SHOTS,"plot-"+id+".png")});
  }
  await page.evaluate(s => window.update(s),answer.slice(0,answer.indexOf('"Plan B"')));
  await page.waitForFunction(() => !document.querySelector("[data-chat-plot]"));
  assert.equal(await page.locator("[data-plot-source]").count(),1);
  assert.equal(await page.locator("[data-plot-source] pre").isVisible(),false);
  await page.evaluate(s => window.update(s),sample("invalid(x)"));
  await page.waitForFunction(() => document.querySelector("[data-plot-source]")?.textContent.includes("invalid"));
  assert.equal(await page.locator("pre").isVisible(),false);
  await page.locator("[data-plot-source] summary").click();
  assert.equal(await page.locator("pre").isVisible(),true);
  await page.evaluate(s => window.update(s),sample("1-exp(-x)"));
  await page.waitForFunction(() => document.querySelector("[data-chat-plot] polyline"));
  assert.equal(await page.locator("[data-plot-source]").count(),0);
  assert.deepEqual(errors,[]);
  assert.deepEqual(external,[]);
});
