// A native, isolated preload and a synthetic CAD canvas. No user pointer input.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { app, BrowserWindow, contentTracing } = require("electron");
const [preload, scratch] = process.argv.slice(2);
app.setPath("userData", path.join(scratch, "profile"));

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: 420, height: 300, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const page = window.webContents;
  await window.loadURL("about:blank");
  const run = script => page.executeJavaScript(script);
  assert(await run("!!window.breadboardDesktop"));
  const trace = async name => {
    const file = path.join(scratch, name + ".json");
    const pid = page.getOSProcessId();
    await contentTracing.startRecording({
      included_categories: ["devtools.timeline", "disabled-by-default-devtools.timeline"],
      excluded_categories: ["*"],
    });
    await wait(1200);
    await contentTracing.stopRecording(file);
    assert.equal(page.getOSProcessId(), pid);
    return JSON.parse(fs.readFileSync(file, "utf8")).traceEvents.filter(row =>
      row.pid === pid && row.name === "TimerFire" && ["B", "X"].includes(row.ph)).length;
  };
  const blank = await trace("parked");
  await run(`document.title = "Sample";
    document.body.style.margin = "0";
    document.body.innerHTML = '<div aria-label="CAD viewer"><canvas width="140" height="120"></canvas></div><input>';
    true`);
  window.show();
  window.focus();
  page.focus();
  const until = async (script, message) => {
    const end = Date.now() + 3000;
    while (!await run(script)) {
      if (Date.now() >= end) throw Error(message);
      await wait(25);
    }
  };
  await until("document.hasFocus() && !document.hidden", "CAD test window never focused");
  const hint = "Breadboard CAD | Sample";
  const point = pointer => run(`(() => {
    const hit = document.elementFromPoint(20, 20);
    hit.dispatchEvent(new PointerEvent("pointermove", {
      pointerType: "${pointer}", clientX: 20, clientY: 20, bubbles: true
    }));
    return document.title;
  })()`);
  assert.equal(await point("mouse"), hint);
  const active = await trace("hover");
  assert(active > 0, "Missing timer positive control");
  if (process.env.BREADBOARD_CAD_HINT_ON_DEMAND === "0") assert(blank > 0, "Missing rollback interval");
  else assert.equal(blank, 0, "Unexpected timer on a parked blank page");
  await run('document.querySelector("input").focus()');
  assert.equal(await run("document.title"), "Sample");
  await run('document.querySelector("input").blur()');
  await until('document.title === "Breadboard CAD | Sample"', "Stationary pointer missed the canvas");
  await run('document.documentElement.dispatchEvent(new PointerEvent("pointerleave"))');
  await wait(250);
  assert.equal(await run("document.title"), "Sample");
  assert.equal(await point("pen"), hint);
  await run("window.dispatchEvent(new Event('blur'))");
  assert.equal(await run("document.title"), "Sample");
  console.log("Blank and active timer callbacks", blank, active);
  fs.writeFileSync(path.join(scratch, "passed.json"), JSON.stringify({ passed: true }));
}).catch(error => {
  console.error(error);
  app.exit(1);
});
