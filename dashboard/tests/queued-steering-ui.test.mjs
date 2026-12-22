import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { chromium } from "playwright";

// Isolate each case in a fresh context. Browser shutdown can be slow on Windows.
let browser;
test.before(async () => {
  const executablePath = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", "/usr/bin/chromium"].find(candidate => fs.existsSync(candidate));
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
});
test.after(async () => { await browser?.close(); });

// All cases mount the same production components in a fresh browser context.
let assets;
async function withQueuePage(check) {
  const bundle = await (assets ??= esbuild.build({
    stdin: {
      contents: `import React, {useState} from 'react'; import {createRoot} from 'react-dom/client';
        import {useQueuedFollowUps} from './src/app/components/hermes/queued-follow-ups';
        import {IntermediateTurn} from './src/app/components/hermes/inline-progress-notes';
        window.steered = []; window.steerIds = []; window.sent = []; window.restored = []; window.mode = 'accept';
        function App() {
          const [busy, setBusy] = useState(!location.search.includes("finished"));
          const [messages] = useState(() => {
            const id = new URLSearchParams(location.search).get("saved");
            return id ? [{clientMessageId:"steer:"+id}] : [];
          });
          const [chat, setChat] = useState('first');
          const [steerable, setSteerable] = useState(!location.search.includes('unsteerable'));
          const [external, setExternal] = useState(false);
          window.steerable = setSteerable; window.external = setExternal;
          const queue = useQueuedFollowUps({
            conversationKey: chat, messages, runInFlight: busy, steerableRunActive: busy && steerable && !external, externalRunActive: external,
            onSteer: async (text, attachments, textSelection, requestId) => {
              window.steered.push({text, attachments, chat, ...(textSelection ? {textSelection} : {})});
              window.steerIds.push(requestId);
              if (window.mode === 'defer') return new Promise(resolve => {window.resolveSteer = resolve});
              if (window.mode === 'error') throw new Error('Delivery failed');
              return window.mode === 'accept';
            },
            onRestoreDraft: (text, attachments, textSelection) => {window.restored.push({text, attachments, chat, ...(textSelection ? {textSelection} : {})})},
            onSendQueued: async (text, attachments, textSelection) => {
              window.sent.push({text, attachments, chat, ...(textSelection ? {textSelection} : {})});
              if (window.mode === 'offline') throw new Error('Offline');
              if (window.mode === 'slow-send') await new Promise((_, reject) => {
                window.failSend = () => reject(new Error('Delayed checkpoint'));
              });
              setBusy(true);
            },
          });
          window.queue = queue.queueFollowUp; window.busy = setBusy; window.chat = setChat;
          window.steerNext = queue.steerNext;
          return <div><main><IntermediateTurn live={busy} notes={[]} answer="" corrections={queue.pendingSteers} renderPanel={()=>null}/></main>{queue.headerContent}<textarea aria-label="Message draft"/><input aria-label="Search"/></div>;
        }
        createRoot(document.getElementById('root')).render(<App/>);`,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic",
    loader: { ".module.css": "empty", ".css": "empty", ".woff2": "empty", ".woff": "empty", ".ttf": "empty" },
    external: ["@/app/garden/garden-file-viewer", "@/app/components/cad/model-viewer"],
    define: { "process.env.NODE_ENV": '"production"' },
  }));
  const server = http.createServer((request, response) => {
    response.setHeader("Content-Type", request.url === "/app.js" ? "application/javascript" : "text/html");
    response.end(request.url === "/app.js" ? bundle.outputFiles[0].text : '<!doctype html><div id="root"></div><script src="/app.js"></script>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let page;
  try {
    page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => typeof window.queue === "function");
    await check(page);
    assert.deepEqual(errors, []);
  } finally {
    await page?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

test("queued corrections steer once, retain rejected input, and keep attachments and chats isolated", { timeout: 45_000 }, async () => {
  await withQueuePage(async (page) => {
    await page.evaluate(() => window.queue("Use SQLite"));
    await page.getByRole("button", { name: "Steer the active response with: Use SQLite", exact: true }).click();
    await page.waitForFunction(() => !document.body.textContent.includes("Use SQLite"));
    assert.equal(await page.evaluate(() => window.steered.length), 1);
    assert.equal(await page.evaluate(() => window.sent.length), 0);

    await page.evaluate(() => { window.mode = "reject"; window.queue("Include tests"); });
    await page.getByRole("button", { name: "Steer the active response with: Include tests", exact: true }).click();
    // A steer the turn did not take is not an error: the row simply stays
    // queued, with nothing refused, and is sent when the turn ends.
    await page.waitForFunction(() => window.steered.length === 2);
    await page.getByRole("button", { name: "Steer the active response with: Include tests", exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /moved on|cannot|could not|failed/i);
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 1);
    assert.equal(await page.evaluate(() => window.sent[0].text), "Include tests");

    await page.evaluate(() => { window.mode = "accept"; window.queue("Inspect this", [{ type: "image", name: "image.png", dataUrl: "data:image/png;base64,AA==" }]); });
    const attachmentSteer = page.getByRole("button", { name: "Steer the active response with: Inspect this", exact: true });
    assert.equal(await attachmentSteer.isEnabled(), true);
    await attachmentSteer.click();
    await attachmentSteer.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => window.steered[2].attachments[0].name), "image.png");
    assert.equal(await page.evaluate(() => window.sent.length), 1);

    // The screenshot's file-only row must steer too, and keep its file when
    // the turn completes before the runtime accepts the correction.
    await page.evaluate(() => { window.mode = "reject"; window.queue("", [{ type: "document", name: "blood results.pdf", blobId: "document-01", format: "pdf", text: "Lab results" }]); });
    const fileSteer = page.getByRole("button", { name: "Steer the active response with: blood results.pdf", exact: true });
    assert.equal(await fileSteer.isEnabled(), true);
    await fileSteer.click();
    await page.waitForFunction(() => window.steered.length === 4);
    assert.doesNotMatch(await page.locator("body").innerText(), /moved on|cannot|could not|failed/i);
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 2);
    assert.equal(await page.evaluate(() => window.sent[1].attachments[0].name), "blood results.pdf");

    await page.evaluate(() => { window.mode = "defer"; window.queue("Original chat only"); });
    await page.getByRole("button", { name: "Steer the active response with: Original chat only", exact: true }).click();
    await page.evaluate(() => { window.chat("second"); window.busy(false); });
    await page.evaluate(() => window.resolveSteer(false));
    await page.waitForFunction(() => !document.body.textContent.includes("Original chat only"));
    assert.equal(await page.evaluate(() => window.sent.length), 2);
    await page.evaluate(() => window.chat("first"));
    await page.waitForFunction(() => window.sent.length === 3);
    assert.deepEqual(await page.evaluate(() => window.sent[2]), { text: "Original chat only", attachments: [], chat: "first" });
  });
});

test("queue deletion undo restores order and attachments without reviving edited or sent messages", { timeout: 45_000 }, async () => {
  await withQueuePage(async (page) => {
    const queuedMessages = () => page.getByRole("button", { name: /^Delete queued message:/ }).evaluateAll(
      buttons => buttons.map(button => button.getAttribute("aria-label").replace("Delete queued message: ", "")),
    );
    const remove = (text) => page.getByRole("button", { name: `Delete queued message: ${text}`, exact: true }).click();
    const attachments = [
      { type: "image", name: "image.png", dataUrl: "data:image/png;base64,AA==" },
      { type: "text", name: "notes.txt", text: "Keep these notes" },
    ];
    await page.evaluate((files) => {
      window.queue("First"); window.queue("Middle", files); window.queue("Last");
    }, attachments);
    await remove("Middle");
    assert.equal(await page.getByRole("group", { name: "Queued messages" }).evaluate(node => node === document.activeElement), true);
    for (const shortcut of ["z", "Control+Shift+z", "Control+Alt+z"]) {
      await page.keyboard.press(shortcut);
      assert.deepEqual(await queuedMessages(), ["First", "Last"]);
    }
    await page.keyboard.press("Control+z");
    assert.deepEqual(await queuedMessages(), ["First", "Middle", "Last"]);

    // A stack restores several removals, including the last visible row.
    await remove("Middle"); await remove("First"); await remove("Last");
    assert.deepEqual(await queuedMessages(), []);
    assert.equal(await page.getByText("Queued message deleted.", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Undo delete queued message", exact: true }).count(), 0);
    await page.keyboard.press("Control+z");
    assert.deepEqual(await queuedMessages(), ["Last"]);
    await page.keyboard.press("Control+z");
    assert.deepEqual(await queuedMessages(), ["First", "Last"]);
    await page.keyboard.press("Meta+z");
    assert.deepEqual(await queuedMessages(), ["First", "Middle", "Last"]);
    await page.keyboard.press("Control+z");
    assert.deepEqual(await queuedMessages(), ["First", "Middle", "Last"]);

    // If an earlier row sends before undo, recover ahead of the surviving
    // successor instead of letting the original numeric index reorder it.
    await remove("Middle");
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 1);
    await page.getByRole("group", { name: "Queued messages" }).focus();
    await page.keyboard.press("Control+z");
    assert.deepEqual(await queuedMessages(), ["Middle", "Last"]);
    await page.getByRole("button", { name: "Edit queued message: Middle", exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.restored[0]), { text: "Middle", attachments, chat: "first" });
    await page.getByRole("group", { name: "Queued messages" }).focus();
    await page.keyboard.press("Control+z");
    assert.deepEqual(await queuedMessages(), ["Last"]);
    assert.deepEqual(await page.evaluate(() => window.sent.map(item => item.text)), ["First"]);
  });
});

test("queue undo stays in its conversation and leaves native text undo intact", { timeout: 45_000 }, async () => {
  await withQueuePage(async (page) => {
    const remove = (text) => page.getByRole("button", { name: `Delete queued message: ${text}`, exact: true }).click();
    const queue = page.getByRole("group", { name: "Queued messages" });
    await page.evaluate(() => window.queue("First chat"));
    await remove("First chat");
    await page.evaluate(() => window.chat("second"));
    await queue.waitFor({ state: "detached" });
    await page.keyboard.press("Control+z");
    assert.equal(await page.getByRole("button", { name: /^Delete queued message:/ }).count(), 0);
    await page.evaluate(() => window.queue("Second chat"));
    await remove("Second chat");

    for (const label of ["Message draft", "Search"]) {
      const editor = page.getByRole("textbox", { name: label, exact: true });
      await editor.focus();
      await page.keyboard.type("Text to undo");
      await page.keyboard.press("Control+z");
      assert.equal(await editor.inputValue(), "");
      assert.equal(await queue.count(), 1);
      assert.equal(await page.getByRole("button", { name: /^Delete queued message:/ }).count(), 0);
    }

    await queue.focus();
    await page.keyboard.press("Control+z");
    await page.getByRole("button", { name: "Delete queued message: Second chat", exact: true }).waitFor();
    await page.evaluate(() => window.chat("first"));
    await queue.focus();
    await page.keyboard.press("Control+z");
    await page.getByRole("button", { name: "Delete queued message: First chat", exact: true }).waitFor();
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 1);
    assert.deepEqual(await page.evaluate(() => window.sent[0]), { text: "First chat", attachments: [], chat: "first" });
    await page.keyboard.press("Control+z");
    assert.equal(await queue.count(), 0);
    assert.equal(await page.getByRole("button", { name: /^Delete queued message:/ }).count(), 0);
  });
});

test("queued quotes stay attached when edited, steered, rejected, or sent later", { timeout: 45_000 }, async () => {
  await withQueuePage(async (page) => {
    const quote = "The electric field points to the right because of surface charges.";
    const textSelection = { id: "selection:field", mode: "chat", sourceMessageId: "answer:field", start: 0, end: quote.length, quote };
    const attachments = [{ type: "text", name: "wire.txt", text: "A resistive wire" }];
    const text = "/interactive-visualizer-in-chat visualize the wire";
    const payload = { text, attachments, textSelection, chat: "first" };
    const enqueue = () => page.evaluate(({ text, attachments, textSelection }) => window.queue(text, attachments, textSelection), payload);
    await enqueue();
    const row = page.locator("[data-queued-message]").filter({ hasText: text });
    assert.ok((await row.innerText()).includes(quote), "the quote and correction share one queued row");
    await page.getByRole("button", { name: `Edit queued message: ${text}`, exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.restored[0]), payload);
    await enqueue();
    await page.getByRole("button", { name: `Steer the active response with: ${text}`, exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.steered[0]), payload);
    assert.equal(await row.count(), 0);

    await page.evaluate(() => { window.mode = "error"; });
    await enqueue();
    await page.getByRole("button", { name: `Steer the active response with: ${text}`, exact: true }).click();
    // A delivery that throws is not shown as a failure either; the message is kept.
    await page.waitForFunction(() => window.steered.length === 2);
    await page.getByRole("button", { name: `Steer the active response with: ${text}`, exact: true }).waitFor();
    assert.equal(await page.getByText("Delivery failed", { exact: true }).count(), 0);
    assert.ok((await row.innerText()).includes(quote));
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 1);
    assert.deepEqual(await page.evaluate(() => window.sent[0]), payload);
    await page.evaluate(() => window.queue("An unrelated follow-up"));
    assert.equal(await page.getByText(`“${quote}”`, { exact: false }).count(), 0);
  });
});

test("Steer pressed before the turn can take it is held, shown as waiting, and never refused", { timeout: 45_000 }, async () => {
  await withQueuePage(async (page) => {
    // No steerable run yet (the first message is still being dispatched).
    await page.evaluate(() => { window.steerable(false); window.queue("Second message"); window.queue("Third message"); });
    await page.getByRole("button", { name: "Steer the active response with: Third message", exact: true }).click();
    await page.getByRole("button", { name: "Steer the active response with: Second message", exact: true }).click();
    await page.locator("main [data-progress-waiting]").waitFor();
    assert.equal(await page.locator("[data-queued-message]").count(), 0);
    const transcript = await page.locator("main").innerText();
    assert.ok(transcript.indexOf("Third message") < transcript.indexOf("Second message"));
    for (const text of ["Second message", "Third message"]) {
      assert.equal(await page.locator("main").getByText(text, {exact:true}).count(), 1);
    }
    assert.equal(await page.evaluate(() => window.steered.length), 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /cannot|could not|moved on|failed/i);
    // The run registers: both go out, in the order Steer was pressed.
    await page.evaluate(() => window.steerable(true));
    await page.waitForFunction(() => window.steered.length === 2);
    assert.deepEqual(await page.evaluate(() => window.steered.map(item => item.text)), ["Third message", "Second message"]);
    await page.waitForFunction(() => !document.querySelector("[data-queued-message]"));
    assert.equal(await page.evaluate(() => window.sent.length), 0);

    // The turn ends while a steer is still held: it is the next message sent,
    // ahead of what was queued before it.
    await page.evaluate(() => { window.steerable(false); window.queue("Earlier follow-up"); window.queue("Steered late"); });
    await page.getByRole("button", { name: "Steer the active response with: Steered late", exact: true }).click();
    await page.locator("main").getByText("Steered late", {exact:true}).waitFor();
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 1);
    assert.equal(await page.evaluate(() => window.sent[0].text), "Steered late");
    assert.equal(await page.evaluate(() => window.steered.length), 2);

    // An agent card owns its run: the row says what it is waiting for.
    await page.evaluate(() => { window.external(true); window.queue("For after the run"); });
    await page.getByRole("button", { name: "Steer the active response with: For after the run", exact: true }).click();
    await page.getByRole("button", { name: "Waiting for the run to finish: For after the run", exact: true }).waitFor();
    await page.evaluate(() => window.steerNext());
    await page.getByRole("button", { name: "Waiting for the run to finish: Earlier follow-up", exact: true }).waitFor();
    await page.evaluate(() => window.steerNext());
    assert.equal(await page.locator("[data-steer-held]").count(), 2, "advancing never withdraws a waiting steer");
    assert.doesNotMatch(await page.locator("body").innerText(), /cannot|could not|moved on|failed/i);
  });
});

test("a message queued as a steer goes out by itself, and a held steer survives a page reload under one identity", { timeout: 45_000 }, async () => {
  await withQueuePage(async (page) => {
    // Steer on send: queueing with the option is the steer.
    await page.evaluate(() => window.queue("Sent as a steer", [], undefined, { steer: true }));
    await page.waitForFunction(() => window.steered.length === 1);
    await page.waitForFunction(() => !document.querySelector("[data-queued-message]"));
    assert.match(await page.evaluate(() => window.steerIds[0]), /^[0-9a-f-]{36}$/);

    // Held: the turn cannot take it yet. The request is stored with the row.
    await page.evaluate(() => { window.steerable(false); window.queue("Held across a reload"); });
    await page.getByRole("button", { name: "Steer the active response with: Held across a reload", exact: true }).click();
    await page.locator("main").getByText("Held across a reload", {exact:true}).waitFor();
    assert.equal(await page.locator("[data-queued-message]").count(), 0);
    const stored = await page.evaluate(() => JSON.parse(sessionStorage.getItem("breadboard:queued-follow-ups:first"))[0].steerRequestId);
    assert.match(stored, /^[0-9a-f-]{36}$/);

    // The page reloads mid-hold; the turn is still not steerable.
    await page.goto(page.url().split("?")[0] + "?unsteerable");
    await page.waitForFunction(() => typeof window.queue === "function");
    await page.locator("main").getByText("Held across a reload", {exact:true}).waitFor();
    assert.equal(await page.locator("[data-queued-message]").count(), 0);
    assert.equal(await page.evaluate(() => window.steered.length), 0);
    // The turn opens up: the same steer goes out, under the same identity.
    await page.evaluate(() => window.steerable(true));
    await page.waitForFunction(() => window.steered.length === 1);
    assert.equal(await page.evaluate(() => window.steerIds[0]), stored);
    await page.waitForFunction(() => !document.querySelector("[data-queued-message]"));
    assert.equal(await page.evaluate(() => sessionStorage.getItem("breadboard:queued-follow-ups:first")), null);
    assert.equal(await page.evaluate(() => window.sent.length), 0);

    // A steer the turn did not take is an ordinary follow-up afterwards: no identity left on it.
    await page.evaluate(() => { window.mode = "reject"; window.queue("Not taken"); });
    await page.getByRole("button", { name: "Steer the active response with: Not taken", exact: true }).click();
    await page.waitForFunction(() => window.steered.length === 2);
    await page.getByRole("button", { name: "Steer the active response with: Not taken", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem("breadboard:queued-follow-ups:first"))[0].steerRequestId), undefined);
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => window.steered.length), 2, "it is not offered again on its own");

    // The browser lost a successful acknowledgement, and the turn ended
    // during the reload. Never send that saved steer as a fresh prompt.
    await page.evaluate(() => { window.mode = "defer"; window.queue("Already saved", [], undefined, { steer: true }); });
    await page.waitForFunction(() => window.steered.length === 3);
    await page.locator("main").getByText("Already saved", {exact:true}).waitFor();
    const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem("breadboard:queued-follow-ups:first")).find(item => item.steerRequestId).steerRequestId);
    await page.goto(page.url().split("?")[0] + "?finished&saved=" + id);
    await page.waitForFunction(() => window.sent?.length === 1);
    assert.deepEqual(await page.evaluate(() => window.sent.map(item => item.text)), ["Not taken"]);
    assert.equal(await page.evaluate(() => window.steered.length), 0);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("breadboard:queued-follow-ups:first")), null);
  });
});

test("failed queued files stay in the original chat without replacing a new draft or repeatedly sending", { timeout: 45_000 }, async () => {
  await withQueuePage(async page => {
    await page.evaluate(() => {
      window.mode = "slow-send";
      window.queue("Review", [{ type:"document", name:"review.pdf", blobId:"doc_"+"b".repeat(32), format:"pdf", text:"details" }]);
    });
    const row = page.locator("[data-queued-message]");
    assert.match(await row.innerText(), /review.pdf/);
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => Boolean(window.failSend));
    await page.evaluate(() => { window.chat("other"); window.mode = "accept"; });
    await page.evaluate(() => window.queue("New chat"));
    await page.waitForFunction(() => window.sent.length === 2);
    await page.evaluate(() => window.failSend());
    assert.equal(await row.count(), 0, "delayed rejection cannot appear in the other chat");
    const draft = page.getByLabel("Message draft");
    await draft.fill("Keep editing");
    await page.evaluate(() => { window.chat("first"); window.busy(false); });
    const retry = page.getByRole("button", { name: "Retry queued message: Review" });
    await retry.waitFor();
    assert.equal(await draft.inputValue(), "Keep editing");
    assert.match(await row.innerText(), /review.pdf/);
    await page.evaluate(() => { window.mode = "offline"; });
    await retry.click();
    await page.waitForFunction(() => window.sent.length === 3);
    await retry.waitFor();
    await page.evaluate(() => { window.mode = "accept"; });
    await retry.click();
    await page.waitForFunction(() => window.sent.length === 4);
    const sent = await page.evaluate(() => window.sent);
    assert.deepEqual(sent[0], sent[2]);
    assert.deepEqual(sent[0], sent[3]);
    assert.equal(sent[1].chat, "other");
    assert.equal(await row.count(), 0);
    assert.equal(await draft.inputValue(), "Keep editing");
  });
});

test("a held steer cannot block another conversation, and a failed storage write does not replay a deleted file", { timeout: 45_000 }, async () => {
  await withQueuePage(async page => {
    await page.evaluate(() => {
      window.mode = "defer";
      window.queue("First", [], undefined, {steer:true});
    });
    await page.waitForFunction(() => window.steered.length === 1);
    await page.evaluate(() => { window.chat("second"); window.mode = "accept"; });
    await page.evaluate(() => window.queue("Second", [], undefined, {steer:true}));
    await page.waitForFunction(() => window.steered.length === 2);
    assert.deepEqual(await page.evaluate(() => window.steered.map(s => s.chat)), ["first","second"]);
    await page.evaluate(() => window.resolveSteer(true));
    await page.evaluate(() => {
      window.queue("Old", [{type:"text", name:"original.txt", text:"one"}]);
      window.queue("Keep");
    });
    const key = "breadboard:queued-follow-ups:second";
    assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).length, key), 2);
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("Full", "QuotaExceededError"); }; });
    await page.getByRole("button", {name:"Delete queued message: Old"}).click();
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), key), null);
    assert.equal(await page.locator("[data-queued-message]").count(), 1);
    assert.match(await page.locator("[data-queued-message]").innerText(), /Keep/);
  });
});
