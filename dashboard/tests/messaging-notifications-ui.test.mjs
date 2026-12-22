import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("messaging switches save independently, survive reload, and retain their state on failure", { timeout: 60_000 }, async t => {
  const bundle = await esbuild.build({
    stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';
      import Settings from './src/app/components/settings-messaging';
      import {ConnectionSuggestionSettings} from './src/app/components/settings-connected-suggestions';
      createRoot(document.getElementById('root')).render(location.pathname==='/connections'?<ConnectionSuggestionSettings/>:<Settings/>);`, loader: "tsx", resolveDir: root },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"development"' },
  });
  const cssInput = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8")
    .replace('@source "../**/*.{js,mjs,cjs,ts,tsx,jsx,mdx}";', '@source "./components/settings-messaging*.tsx"; @source "./components/settings-telegram*.tsx"; @source "./components/settings-connected-suggestions.tsx"; @source "./components/settings-whatsapp.tsx";');
  const css = (await postcss([tailwindcss({ base: root })]).process(cssInput, { from: path.join(root, "src/app/globals.css") })).css;
  const saved = {
    whatsapp: { enabled: false, recipient: "", recipients: [{ id: "31612345678@s.whatsapp.net", label: "Your WhatsApp · +31612345678" }], available: true, lastError: null, lastSentAt: null },
    telegram: { enabled: false, recipient: "", recipients: [{ id: "123", label: "Your Telegram" }, { id: "456", label: "Second account" }], available: true, lastError: null, lastSentAt: null },
  };
  const initiative = { mode:"on", quietStart:"23:00", quietEnd:"08:00", sources:{},
    pausedUntil:null, morningBrief:true, briefOnActivity:false, callFirst:false };
  let failSave = false;
  const preferences = [];
  const writes = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://fixture.test");
    if (url.pathname === "/app.js") { res.setHeader("Content-Type", "application/javascript"); res.end(bundle.outputFiles[0].text); return; }
    if (url.pathname === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(css); return; }
    if (url.pathname.startsWith("/api/")) {
      res.setHeader("Content-Type", "application/json");
      if (url.pathname === "/api/recommendations/sources") {
        preferences.push(req.method);
        if (req.method === "PATCH") {
          let body = ""; for await (const chunk of req) body += chunk;
          if (failSave) { res.statusCode = 500; res.end("{}"); return; }
          const {key,enabled}=JSON.parse(body);
          initiative.sources[key]=enabled;
        }
        res.end(JSON.stringify({sources:initiative.sources}));
        return;
      }
      if (url.pathname === "/api/telegram/initiative") {
        if (req.method === "PATCH") {
          let body = ""; for await (const chunk of req) body += chunk;
          const {sources,...changes}=JSON.parse(body);
          Object.assign(initiative,changes);
          if (sources) Object.assign(initiative.sources,sources);
        }
        res.end(JSON.stringify({
          settings: initiative,
          recent: [], watching: [], lastRun: null, looking: false,
        }));
        return;
      }
      if (url.pathname === "/api/messaging-notifications") {
        if (req.method === "PATCH") {
          let body = ""; for await (const chunk of req) body += chunk;
          const patch = JSON.parse(body); writes.push(patch);
          if (failSave) { res.statusCode = 500; res.end(JSON.stringify({ error: "Couldn’t save notification settings." })); return; }
          Object.assign(saved[patch.channel], { enabled: patch.enabled, recipient: patch.recipient });
          if (typeof patch.includeChatCompletions === "boolean") saved[patch.channel].includeChatCompletions = patch.includeChatCompletions;
          res.end(JSON.stringify({ settings: saved[patch.channel] }));
        } else res.end(JSON.stringify({ settings: saved[url.searchParams.get("channel")] }));
        return;
      }
      const common = { available: true, state: "connected", error: null, autostart: true, managedByAnotherUser: false, chats: [], blocked: [] };
      const status = url.pathname === "/api/telegram" ? { ...common, linked: true, botUsername: "breadboard_bot", botName: "Breadboard", allowedUsers: ["123", "456"] }
        : { ...common, paired: true, linkedNumber: "31612345678", linkedName: "Owner", mode: "self-chat", allowedNumbers: [], log: [], dependenciesInstalled: true };
      res.end(JSON.stringify({ status })); return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><html lang="en"><head><link rel="stylesheet" href="/style.css"></head><body style="padding:24px;background:var(--paper)"><main style="max-width:560px;margin:0 auto"><h1 style="font-size:20px;margin-bottom:20px">Settings · Messaging</h1><div id="root"></div></main><script src="/app.js"></script></body></html>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 760, height: 1050 } });
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const whatsappSwitch = page.getByRole("switch", { name: "Send notifications via WhatsApp" });
  await whatsappSwitch.waitFor();
  await page.waitForFunction(() => !document.getElementById("whatsapp-notification-switch").disabled);
  assert.equal(await whatsappSwitch.getAttribute("aria-checked"), "false");
  await whatsappSwitch.focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => document.getElementById("whatsapp-notification-switch").getAttribute("aria-checked") === "true");
  assert.equal(writes.at(-1).recipient, "31612345678@s.whatsapp.net");
  await page.reload();
  await page.waitForFunction(() => document.getElementById("whatsapp-notification-switch")?.getAttribute("aria-checked") === "true");
  await page.getByRole("tab", { name: "Telegram" }).click();
  const telegramSwitch = page.getByRole("switch", { name: "Send notifications via Telegram" });
  await page.getByLabel("Send to", { exact: true }).waitFor();
  assert.equal(await telegramSwitch.isDisabled(), true);
  await page.getByLabel("Send to", { exact: true }).selectOption("123");
  await page.waitForFunction(() => !document.getElementById("telegram-notification-switch").disabled);
  await telegramSwitch.click();
  await page.waitForFunction(() => document.getElementById("telegram-notification-switch").getAttribute("aria-checked") === "true");
  assert.equal(saved.whatsapp.enabled, true);
  const chatCompletions = page.getByRole("checkbox", { name: "Notify me when a chat finishes" });
  await chatCompletions.click();
  await page.waitForFunction(() => !document.querySelector("section[aria-label='Telegram notifications'] input[type=checkbox]").checked);
  assert.equal(saved.telegram.includeChatCompletions, false);
  assert.equal(saved.telegram.enabled, true);
  const earlyBrief = page.getByRole("checkbox", { name: /Wait for my first chat/ });
  await earlyBrief.click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll("label"))
    .some(label=>label.textContent.includes("Wait for my first chat") && label.querySelector("input")?.checked));
  assert.equal(initiative.briefOnActivity,true);
  assert.equal(initiative.quietEnd,"08:00");
  const details = [/Read Gmail/, /check visible inbox previews/, /Read shared Google Drive/, /Check GitHub issues/,
    /recent direct requests/, /open Google Tasks/, /events in Outlook Calendar/]
    .map(name => page.getByRole("checkbox", { name }));
  async function toggle(control, checked) {
    await control.click();
    await page.waitForFunction(([input,value])=>input.checked === value && !input.disabled,
      [await control.elementHandle(),checked]);
  }
  for (const control of details) {
    assert.equal(await control.isChecked(),false);
    await toggle(control,true);
  }
  const email=page.getByRole("checkbox", {name:"Email",exact:true});
  await toggle(email,false);
  await page.waitForFunction(()=>Array.from(document.querySelectorAll("label"))
    .some(label=>label.textContent.includes("Read Gmail") && label.querySelector("input")?.disabled &&
      !label.querySelector("input")?.checked));
  assert.equal(await details[1].isDisabled(),true);
  assert.equal(await details[2].isChecked(),true);
  await toggle(email,true);
  const web=page.getByRole("checkbox", {name:"Public web research",exact:true});
  await toggle(web,false);
  await page.getByText(/enable web research above/).waitFor();
  assert.equal(await details[1].isChecked(),false);
  assert.equal(await details[0].isChecked(),true);
  await toggle(web,true);
  await page.waitForFunction(()=>Array.from(document.querySelectorAll("label"))
    .some(label=>label.textContent.includes("check visible inbox previews") && label.querySelector("input")?.checked));
  await page.reload();
  await page.getByRole("tab", { name: "Telegram" }).click();
  await chatCompletions.waitFor();
  assert.equal(await chatCompletions.isChecked(), false);
  await earlyBrief.waitFor();
  assert.equal(await earlyBrief.isChecked(),true);
  for (const control of details) assert.equal(await control.isChecked(),true);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 760, height: 1050 });
  const output = path.join(root, ".tmp-messaging-notifications-qa"); fs.mkdirSync(output, { recursive: true });
  await page.screenshot({ path: path.join(output, "telegram-light.png"), fullPage: true });
  failSave = true;
  await telegramSwitch.click();
  await page.getByRole("alert").waitFor();
  assert.equal(await telegramSwitch.getAttribute("aria-checked"), "true");
  failSave = false;
  await telegramSwitch.click();
  await page.waitForFunction(() => document.getElementById("telegram-notification-switch").getAttribute("aria-checked") === "false");
  await page.getByRole("tab", { name: "WhatsApp" }).click();
  await page.waitForFunction(() => document.getElementById("whatsapp-notification-switch")?.getAttribute("aria-checked") === "true");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(output, "whatsapp-narrow.png"), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.goto(new URL("/connections",page.url()).href);
  const panel=page.getByRole("button",{name:/Suggestions from Bread/});
  await panel.waitFor();
  assert.deepEqual(preferences,[]);
  await panel.click();
  const appIdeas=page.getByRole("checkbox",{name:/use my connected tools/});
  await appIdeas.waitFor();
  assert.equal(await appIdeas.isChecked(),true);
  for (const control of details) assert.equal(await control.isChecked(),true);
  await page.evaluate(()=>{
    document.querySelector("h1").textContent="Settings · Connections";
    window.refreshCount=0;
    window.addEventListener("breadboard:recommendations:refresh",()=>window.refreshCount++);
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
  await page.screenshot({path:path.join(output,"connected-suggestions.png"),fullPage:true});
  await toggle(appIdeas,false);
  await toggle(page.getByRole("checkbox",{name:"Chats",exact:true}),false);
  assert.equal(await details[4].isDisabled(),true);
  assert.equal(await details[4].isChecked(),false);
  assert.equal(await details[5].isChecked(),true);
  assert.equal(await page.evaluate(()=>window.refreshCount),2);
  assert.deepEqual(preferences,["GET","PATCH","PATCH"]);
  failSave=true;
  await details[5].click();
  await page.getByRole("alert").waitFor();
  assert.equal(await details[5].isChecked(),true);
  assert.equal(await page.evaluate(()=>window.refreshCount),2);
  failSave=false;
  await page.getByRole("button",{name:"Reload settings"}).click();
  await page.getByRole("alert").waitFor({state:"hidden"});
  await page.goto(new URL("/",page.url()).href);
  await page.getByRole("tab", {name:"Telegram"}).click();
  await appIdeas.waitFor();
  assert.equal(await appIdeas.isChecked(),false);
  assert.equal(await details[4].isDisabled(),true);
  assert.equal(await details[5].isChecked(),true);
  assert.equal(await earlyBrief.isChecked(),true);
  assert.deepEqual(errors, []);
});
