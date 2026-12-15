// Two signed-in browser sessions, the actual inbox/settings and dashboard routes, and an isolated relay.
// BREADBOARD_TEST_MODEL_BASE_URL optionally points at the recipient's live local model gateway.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import esbuild from "esbuild";
import { chromium } from "playwright-core";
import { createBuzzFixture } from "./helpers/buzz-release-fixture.mjs";
import { did, startFakeNetwork } from "../../services/crumbs/test/fake-network.mjs";
import { createOrgStore } from "../../services/crumbs/org-store.mjs";
import { createIndexer } from "../../services/crumbs/indexer.mjs";
import { openDatabase } from "../../services/crumbs/lib/db.mjs";
import { serve } from "../../services/crumbs/lib/http.mjs";
import { encryptFile, decryptFile } from "../src/lib/drive/drive-client.ts";

process.env.NEXTAUTH_SECRET = "bread-dm-browser-fixture-0123456789";
const net = await startFakeNetwork();
const servers = [], databases = [];
let browser, fixture;
try {
  for (const [env, create] of [["CRUMBS_INDEXER_URL",createIndexer],["CRUMBS_ORG_STORE_URL",createOrgStore]]) {
    const db = await openDatabase({ file: ":memory:" });
    databases.push(db);
    const service = await create({ db });
    const server = await serve({ host: "127.0.0.1", port: 0, handler: service.api, name: env });
    servers.push(server);
    process.env[env] = "http://127.0.0.1:" + server.address().port;
  }
  process.env.CRUMBS_SEARCH_URL = net.origin;
  fixture = await createBuzzFixture();
  const { api, root, call } = fixture;
  const driveFiles = new Map();
  api.drive.uploadEncrypted = async (_userId, bytes, name) => {
    const { ciphertext, key } = encryptFile(bytes);
    const drive = crypto.randomUUID();
    driveFiles.set(drive, ciphertext);
    return { drive, key, name, size:bytes.length };
  };
  api.drive.downloadDecrypted = async ref => decryptFile(driveFiles.get(ref.drive), ref.key);
  for (const [user,handle] of [[1,"alice.test"],[2,"finn.test"]]) {
    const id = did(user);
    net.account(id,handle);
    const {url} = await api.crumbsClient.startSignIn(user,{handle,origin:"http://localhost:3000"});
    assert.equal((await api.crumbsClient.finishSignIn(net.approve(url,id))).error,undefined);
  }
  const bundle = await esbuild.build({ absWorkingDir:root, stdin:{resolveDir:root,loader:"tsx",contents:`
    import React from "react"; import {createRoot} from "react-dom/client";
    import {InboxView,useRailViews} from "./src/app/buzz/components/rail-views";
    import {CrumbsAccountSection} from "./src/app/crumbs/crumbs-client";
    function Inbox(){const inbox=useRailViews(true);return <InboxView {...inbox} onRefresh={inbox.refresh} onOpen={()=>{}} onRespondToInvite={()=>{}}/>;}
    createRoot(document.querySelector("main")).render(location.pathname==="/settings"?<CrumbsAccountSection/>:<Inbox/>);`
  }, bundle:true, write:false, platform:"browser", format:"iife", outdir:fixture.scratch, jsx:"automatic",
    loader:{".css":"empty",".png":"empty"}, define:{"process.env.NODE_ENV":'"production"'} });
  const js = bundle.outputFiles.find(f=>f.path.endsWith(".js")).text;
  const server = http.createServer(async(req,res)=>{
    try {
      const url = new URL(req.url,"http://localhost");
      if (url.pathname==="/app.js") {res.setHeader("content-type","text/javascript"); return res.end(js);}
      if (url.pathname.startsWith("/api/chat-attachments/files")) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const request = new Request(url, {method:req.method, headers:req.headers, ...(req.method === "POST" ? {body:Buffer.concat(chunks)} : {})});
        const response = await fixture.context.run(Number(req.headers["x-qa-user"]), () => req.method === "POST"
          ? api.upload.POST(request) : api.download.GET(request, {params:Promise.resolve({blobId:url.pathname.split("/")[4]})}));
        res.writeHead(response.status,Object.fromEntries(response.headers));
        return res.end(Buffer.from(await response.arrayBuffer()));
      }
      let raw=""; for await (const chunk of req) raw+=chunk;
      if (url.pathname==="/v1/chat/completions") {
        return res.end(JSON.stringify({choices:[{message:{content:"ORCHID"}}]}));
      }
      if (url.pathname.startsWith("/api/")) {
        if (url.pathname === "/api/drive") return res.end(JSON.stringify({configured:true,connected:true}));
        const skill = { upstreamId:"test-search", source:"test", sourceType:"first-party", name:"Search the web",
          slug:"search", command:"/search", slashCommand:"search", installationStatus:"installed", availability:"ready",
          description:"Search", descriptionLoaded:true, files:[], audits:[], installs:1 };
        if (url.pathname === "/api/hermes/skills/detail") return res.end(JSON.stringify({skill}));
        if (url.pathname === "/api/hermes/skills" || url.pathname === "/api/hermes/skills/search") return res.end(JSON.stringify({ skills:[skill] }));
        if (url.pathname === "/api/hermes/commands") return res.end(JSON.stringify({
          groups: { skills: [{ id:"search", slug:"search", token:"search", kind:"skill", name:"Search the web", description:"Search", enabled:true, healthy:true }], mcp:[], prompts:[], agents:[] },
          capability:{ mode:"knowledge", expiresAt:null, taskScoped:false },
        }));
        if (!["/api/crumbs", "/api/buzz/inbox"].includes(url.pathname)) { res.writeHead(404); return res.end("{}"); }
        const key = url.pathname==="/api/crumbs"?"crumbs":"inbox";
        const result = await call(Number(req.headers["x-qa-user"]),key,req.method,raw?JSON.parse(raw):undefined,{},url.search);
        res.writeHead(result.status,{"content-type":"application/json"});return res.end(JSON.stringify(result.body));
      }
      res.setHeader("content-type","text/html");res.end('<main></main><script src="/app.js"></script>');
    } catch (e) {res.writeHead(500);res.end(JSON.stringify({message:e.message}));}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve)); servers.push(server);
  const origin="http://127.0.0.1:"+server.address().port;
  process.env.OPENAI_LOCAL_BASE_URL=process.env.BREADBOARD_TEST_MODEL_BASE_URL || origin+"/v1";
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Google/Chrome/Application/chrome.exe"].find(fs.existsSync);
  browser=await chromium.launch({headless:true,executablePath});
  const pages=await Promise.all([1,2].map(async id=>(await browser.newContext({extraHTTPHeaders:{"x-qa-user":String(id)}})).newPage()));
  const [alice,finn]=pages;
  const errors=[];
  pages.forEach(page=>{
    page.setDefaultTimeout(20_000);
    page.on("pageerror",error=>{ errors.push(error.message); console.error(error.message); });
  });
  await alice.goto(origin);
  await alice.getByRole("button",{name:"New DM"}).click();
  await alice.getByRole("textbox",{name:"Search users"}).fill("finn");
  await alice.getByRole("button",{name:/finn.test/}).click();
  const editor = alice.getByRole("textbox", { name: /^Message / });
  await editor.fill("Private browser message");
  await alice.getByRole("button",{name:"Send message"}).click();
  await alice.getByText("Private browser message",{exact:true}).waitFor();
  await alice.getByRole("button",{name:"Back to inbox"}).click();
  await alice.getByRole("button",{name:/finn/}).waitFor();
  await finn.goto(origin);
  await finn.getByRole("button",{name:/alice.*1 unread/}).click();
  await finn.getByText("Private browser message",{exact:true}).waitFor();
  assert.equal(fixture.qa.calls.length, 0, "ordinary DMs do not invoke either person's bots");
  // Give Alice a personal bot that does not appear on Finn's team.
  api.db.prepare(`INSERT INTO conversation_bots(user_id,id,name,description,personality,avatar)
    SELECT 1,'qa-wren','Wren','Test bot','Write as Wren',avatar FROM conversation_bots WHERE user_id=1 LIMIT 1`).run();
  await alice.getByRole("button",{name:/finn/}).click();
  for (const label of ["Mention someone", "Attach files", "Emoji", "Toggle formatting", "Send message"])
    await alice.getByRole("button", {name:label,exact:true}).waitFor();
  await editor.fill("@wr");
  await alice.getByRole("option",{name:/Wren.*@wren/i}).click();
  assert.equal(await editor.inputValue(), "@wren ");
  await editor.press("End");
  await editor.pressSequentially("Please help");
  await editor.press("Enter");
  await finn.locator("article").filter({hasText:"alice's Wren"}).getByText("Agent answer for account 1").waitFor();
  await alice.locator("article").filter({hasText:"Your Wren"}).getByText("Agent answer for account 1").waitFor();
  await alice.getByRole("button", {name:"Open capabilities"}).click();
  await alice.getByRole("option").filter({hasText:"/search"}).getByRole("button").first().click();
  await alice.getByRole("button",{name:"Use /search",exact:true}).click();
  assert.equal(await editor.inputValue(), "@bread /search ");
  await editor.pressSequentially("**DM capability**");
  await editor.press("Enter");
  await finn.locator("article").filter({hasText:"alice's Bread"}).getByText("Agent answer for account 1").waitFor();
  await finn.locator("strong").getByText("DM capability",{exact:true}).waitFor();
  assert.equal(fixture.qa.calls.length,2);
  assert.match(fixture.qa.calls[1].text,/^\/search /);
  assert.match(fixture.qa.calls[1].directMessageContext,/Private browser message/);
  const protectedSend = { action:"dm-send", peer:did(2), requestId:"repeat-permission-test", text:"@wren permission-test" };
  const first = await call(1,"crumbs","POST",protectedSend);
  const repeat = await call(1,"crumbs","POST",protectedSend);
  assert.deepEqual(repeat.body, first.body);
  await alice.getByRole("button",{name:"Allow for this response"}).waitFor();
  assert.equal((await call(2,"crumbs","POST",{action:"dm-retry",peer:did(1),trigger:first.body.id})).status,409);
  await alice.getByRole("button",{name:"Allow for this response"}).click();
  await alice.locator("article").filter({hasText:"Your Wren"}).nth(1).waitFor();
  assert.equal(fixture.qa.calls.length,4);
  const [picker] = await Promise.all([alice.waitForEvent("filechooser"), alice.getByRole("button",{name:"Attach files"}).click()]);
  const bytes = Buffer.from("Shared through an encrypted direct message.");
  await picker.setFiles({ name:"dm-note.txt", mimeType:"text/plain", buffer:bytes });
  await alice.getByRole("button",{name:"Send message"}).click();
  const receivedFile = finn.getByRole("button",{name:"dm-note.txt"});
  await receivedFile.click();
  await finn.getByText(bytes.toString(),{exact:true}).waitFor();
  const link = finn.getByRole("link",{name:"Download dm-note.txt"});
  const download = await finn.request.get(new URL(await link.getAttribute("href"), origin).href);
  assert.equal(download.status(),200);
  assert.match(download.headers()["content-disposition"],/dm-note\.txt/);
  assert.deepEqual(await download.body(),bytes);
  assert.equal(driveFiles.size,1);
  assert.ok(![...driveFiles.values()][0].includes(bytes));
  await alice.getByRole("button",{name:"Back to inbox"}).click();
  await finn.goto(origin+"/settings");
  const setting=finn.getByRole("switch",{name:"Let my Bread reply to other Breads"});
  await finn.locator('[aria-labelledby="bread-dm-label"]:enabled[aria-checked="true"]').waitFor();
  await setting.uncheck();
  await finn.locator('[aria-labelledby="bread-dm-label"]:enabled[aria-checked="false"]').waitFor();
  await finn.reload();
  await setting.waitFor();
  await finn.waitForFunction(()=>!document.querySelector('[aria-labelledby="bread-dm-label"]').disabled);
  assert.equal(await setting.isChecked(),false);
  await setting.check();
  await finn.waitForFunction(()=>!document.querySelector('[aria-labelledby="bread-dm-label"]').disabled);
  const receipt=await api.crumbsClient.dm.sendFromBread(1,"finn.test","Please reply with just the word ORCHID.","browser-roundtrip");
  assert.equal(receipt.recipient,"finn.test");
  // The receiving listener starts after the request was delivered, with no inbox tab open.
  api.orgListener.start(2);
  await alice.getByRole("button",{name:/finn/}).click();
  await alice.locator("article").filter({hasText:"finn's Bread"}).filter({hasText:/ORCHID/i}).waitFor({timeout:115000});
  assert.deepEqual(errors,[]);
  console.log("Verified DM composer controls, private delivery, bot and Bread mentions, capability routing, formatting, unread state, settings and a Bread reply after restart. Model:",process.env.BREADBOARD_TEST_MODEL_BASE_URL?"live":"fixture");
} finally {
  fixture?.api.orgListener.stopAll(); await browser?.close();
  for (const server of servers) {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));}
  fixture?.close(); for (const db of databases) await db.close(); await net.close();
}
