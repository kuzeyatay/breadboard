const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const dir = process.argv.at(-1);
fs.mkdirSync(dir, { recursive: true });
const modulePath = process.env.BREADBOARD_ATTACHMENT_TEST_MODULE || path.resolve(__dirname, '../../dist-tests/src/main/browser-google-attachment.js');
const { attachGoogleSearchDocument, isGoogleAiModeUrl } = require(modulePath);
app.setPath('userData', path.join(dir, 'profile'));
app.on('window-all-closed', () => {});
const pdf = path.join(dir, 'attachment.pdf');
fs.writeFileSync(pdf, '%PDF-1.4\nSynthetic Breadboard attachment fixture.\n%%EOF');
const png = path.join(dir, 'attachment.png');
fs.writeFileSync(png, 'synthetic image fixture');
let scenario = 'normal';
const html = () => `<!doctype html><meta charset="utf-8"><textarea aria-label="Ask anything"></textarea>
  <div id="consent">${scenario === 'consent' ? '<button>Reject all</button>' : ''}</div>
  <button id="add" aria-label="Add files, tools, and select a model">+</button>
  <div id="files"></div><button onclick="window.submitted++">Send</button>
  <script>window.opens=0;window.submitted=0;
  document.querySelector('#add').onclick=()=>{window.opens++;setTimeout(()=>{document.querySelector('#files').innerHTML='<input id=image type=file accept="image/png,image/jpeg"><input id=document type=file>';for(const input of document.querySelectorAll('input'))input.onchange=async()=>{window.received={id:input.id,name:input.files[0].name,text:await input.files[0].text()}}}, ${scenario === 'delayed' ? 350 : 0})};
  ${scenario === 'missing' ? "document.querySelector('#add').remove();" : ''}</script>`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  await session.defaultSession.protocol.handle('https', () => new Response(html(), { headers: { 'content-type': 'text/html' } }));
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const contents = win.webContents;
  contents.on('console-message', details => { if(details.level === 'error')console.error('renderer:', details.message); });
  const url = 'https://www.google.com/search?udm=50&hl=en';
  const load = async kind => { scenario = kind; await contents.loadURL(url); };
  try {
    assert.ok(isGoogleAiModeUrl(url));
    for (const bad of ['https://www.google.com.evil.test/search?udm=50','http://www.google.com/search?udm=50','https://www.google.com/search?q=hello','https://user@www.google.com/search?udm=50']) assert.equal(isGoogleAiModeUrl(bad), false);
    await load('normal');
    await attachGoogleSearchDocument(contents, pdf, 'Explain "this" <document>', 3000);
    for(let i=0;i<50 && !await contents.executeJavaScript('window.received');i++)await pause(50);
    assert.deepEqual(await contents.executeJavaScript('window.received'), { id: 'document', name: 'attachment.pdf', text: fs.readFileSync(pdf, 'utf8') });
    assert.equal(await contents.executeJavaScript('document.querySelector("textarea").value'), 'Explain "this" <document>');
    assert.equal(await contents.executeJavaScript('window.submitted'), 0);
    assert.equal(contents.debugger.isAttached(), false);
    console.log('PASS PDF handoff, question prefill, no automatic submission, debugger cleanup');

    await load('delayed');
    contents.debugger.attach('1.3');
    await contents.executeJavaScript('document.querySelector("textarea").value="My question in Google"');
    await attachGoogleSearchDocument(contents, png, 'Original Terminal question', 3000);
    await pause(50);
    assert.equal((await contents.executeJavaScript('window.received')).id, 'image');
    assert.equal(await contents.executeJavaScript('window.opens'), 1);
    assert.equal(await contents.executeJavaScript('document.querySelector("textarea").value'), 'My question in Google');
    assert.equal(contents.debugger.isAttached(), true);
    contents.debugger.detach();
    console.log('PASS delayed controls, image picker, existing draft and debugger preserved');

    await load('consent');
    const consent = attachGoogleSearchDocument(contents, pdf, '', 3000);
    await pause(300);
    assert.equal(await contents.executeJavaScript('window.opens'), 0);
    assert.equal(await contents.executeJavaScript('window.received'), undefined);
    await contents.executeJavaScript('document.querySelector("#consent").remove()');
    await consent;
    console.log('PASS waits for user consent without clicking consent buttons');

    await load('missing');
    await assert.rejects(attachGoogleSearchDocument(contents, pdf, '', 350), /aren’t ready/);
    assert.equal(contents.debugger.isAttached(), false);
    console.log('PASS unavailable uploader reports a failure and releases debugger');

    scenario = 'normal';
    await contents.loadURL('https://unrelated.example/search?udm=50');
    await assert.rejects(attachGoogleSearchDocument(contents, pdf, '', 1000), /navigated away/);
    assert.equal(await contents.executeJavaScript('window.received'), undefined);
    console.log('PASS cannot attach to a different origin');

    await load('normal');
    await assert.rejects(attachGoogleSearchDocument(contents, path.join(dir, 'secret.txt')), /Choose a PDF or image/);
    assert.equal(contents.debugger.isAttached(), false);
    const closed = attachGoogleSearchDocument(contents, pdf, '', 3000);
    win.destroy();
    await assert.rejects(closed, /closed/);
    console.log('PASS unsupported file and tab closure');
  } finally { if (!win.isDestroyed()) win.destroy(); }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
