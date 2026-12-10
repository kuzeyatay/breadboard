import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';

const dashboard = path.resolve(import.meta.dirname, '..');
const words = (count, prefix = 'w') => Array.from({ length: count }, (_, index) => `${prefix}${index}`).join(' ');

async function bundle(contents) {
  const result = await build({ stdin: { resolveDir: dashboard, contents }, bundle: true, write: false, format: 'iife', platform: 'browser' });
  return result.outputFiles[0].text;
}

function startServer(routes) {
  const reports = [];
  let status = 200;
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
    if (req.url === '/api/reading-dwell') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const report = JSON.parse(Buffer.concat(chunks).toString());
      reports.push(report);
      res.statusCode = typeof status === 'function' ? status(report) : status;
      res.setHeader('Content-Type', 'application/json');
      res.end('{}'); return;
    }
    const route = routes[req.url];
    if (route) { res.setHeader('Content-Type', route.type); res.end(route.body); return; }
    res.statusCode = 404; res.end();
  });
  return { server, reports, setStatus: value => { status = value; } };
}

async function launch(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(async () => { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

// The page's clock is fake; its requests still travel over the real network.
async function until(predicate, message = 'expected report reached the server') {
  for (let i = 0; i < 300 && !predicate(); i++) await delay(10);
  assert.ok(predicate(), message);
}
const settle = () => delay(250);
const sum = (reports, key) => reports.flatMap(report => report.sections).filter(section => section.key === key).reduce((total, section) => total + section.ms, 0);

test('Garden pages credit attended time to the sections on screen and stop when the reader goes quiet', async t => {
  const script = await bundle(`import '../quartz/quartz/components/scripts/readingDwell.inline.ts';`);
  const tall = 'style="height:1000px;margin:0"';
  const html = `<!doctype html><html><head><style>body{margin:0;font:16px Arial}h2{margin:0;height:50px}</style></head>
    <body data-slug="physics/one/lesson"><nav><h2>Explorer</h2><p>${words(40, 'nav')}</p></nav>
    <article class="popover-hint"><h1 id="lesson">Lesson</h1><p style="height:100px;margin:0">${words(19, 'i')}</p>
      <h2 id="first">First</h2><p ${tall}>${words(100)}</p>
      <h2 id="second">Second</h2><p ${tall}>${words(200)}<span class="katex-mathml">x y z</span></p>
      <h2 id="third">Third</h2><p ${tall}>${words(50)}</p>
      <div class="bb-page-understanding"><label>I understand this</label></div></article>
    <script>window.cleanups=[];window.addCleanup=fn=>cleanups.push(fn);
      window.changePage=slug=>{cleanups.splice(0).forEach(fn=>fn());document.body.dataset.slug=slug;
        document.querySelector('article').innerHTML='<h1 id="next">Next</h1><p>'+'${words(30)}'+'</p>';document.dispatchEvent(new Event('nav'));};</script>
    <script src="/script.js"></script><script>document.dispatchEvent(new Event('nav'));</script></body></html>`;
  const { server, reports, setStatus } = startServer({
    '/': { type: 'text/html', body: html }, '/script.js': { type: 'application/javascript', body: script },
  });
  const page = await launch(t, server);
  await page.route('http://127.0.0.1:3000/api/**', route => route.continue({ url: `http://127.0.0.1:${server.address().port}${new URL(route.request().url()).pathname}` }));
  await page.clock.install({ time: new Date('2026-12-07T10:00:00Z') });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);

  await page.mouse.move(200, 200);
  await page.clock.runFor(10_000);
  await settle();
  assert.equal(reports.length, 0, 'nothing is sent before the first 30 seconds');
  await page.locator('#second').evaluate(element => element.scrollIntoView());
  await page.clock.runFor(21_000);
  await until(() => reports.length === 1);
  const [first] = reports;
  assert.equal(first.kind, 'garden');
  assert.equal(first.source, 'physics/one/lesson');
  assert.equal(first.title, 'Lesson');
  const byKey = Object.fromEntries(first.sections.map(section => [section.key, section]));
  assert.deepEqual(Object.keys(byKey).sort(), ['first', 'lesson', 'second']);
  assert.equal(byKey.lesson.words, 20, 'the title and intro form the first section; navigation is not part of the page');
  assert.equal(byKey.first.words, 101);
  assert.equal(byKey.second.words, 201, 'hidden MathML copies are not counted twice');
  assert.ok(byKey.lesson.ms > 0 && byKey.first.ms > byKey.lesson.ms, JSON.stringify(first.sections));
  assert.ok(Math.abs(byKey.lesson.ms + byKey.first.ms - 10_000) <= 1_000, 'the first ten seconds went to what was on screen then');
  assert.ok(Math.abs(byKey.second.ms - 20_000) <= 1_000);

  // No input after the scroll at ~10 s: time keeps counting for one idle
  // minute, then stops, and empty reports are never sent.
  await page.clock.runFor(150_000);
  await until(() => reports.length === 3);
  await settle();
  const total = reports.reduce((all, report) => all + report.sections.reduce((acc, section) => acc + section.ms, 0), 0);
  assert.ok(total >= 68_000 && total <= 72_000, `credited ${total} ms for 10 s of input plus one idle minute`);
  const sent = reports.length;
  await page.clock.runFor(90_000);
  await settle();
  assert.equal(reports.length, sent);

  // Hiding the page sends what is pending at once and stops counting.
  await page.mouse.move(300, 300);
  await page.clock.runFor(5_000);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await until(() => reports.length === sent + 1);
  await page.clock.runFor(1_000);
  await settle();
  assert.equal(reports.length, sent + 1);
  assert.ok(Math.abs(sum(reports.slice(sent), 'second') - 5_000) <= 1_000);
  await page.mouse.move(310, 300);
  await page.clock.runFor(40_000);
  await settle();
  assert.equal(reports.length, sent + 1, 'a hidden page earns no time');
  await page.evaluate(() => { delete document.visibilityState; });

  // Leaving the page sends what it gathered; the next page reports separately,
  // and a signed-out reply stops reports for that page.
  await page.mouse.move(320, 300);
  await page.clock.runFor(3_000);
  const beforeNav = reports.length;
  await page.evaluate(() => window.changePage('physics/two/next'));
  await until(() => reports.length === beforeNav + 1);
  assert.equal(reports.at(-1).source, 'physics/one/lesson');
  setStatus(401);
  await page.mouse.move(330, 300);
  await page.clock.runFor(31_000);
  await until(() => reports.at(-1).source === 'physics/two/next');
  assert.equal(reports.at(-1).sections[0].words, 31);
  const afterSignedOut = reports.length;
  await page.mouse.move(340, 300);
  await page.clock.runFor(31_000);
  await settle();
  assert.equal(reports.length, afterSignedOut, 'after a 401 the page stops reporting');
});

test('PDF pages share attended time by visible words, counted from the text layer', async t => {
  const script = await bundle(`
    import { startPdfReadingDwell } from './src/lib/pdf-reading-dwell-client.ts';
    const pdfDocument = { getPage: async page => ({ getTextContent: async () => ({ items: [{ str: '${words(1)} '.repeat(page * 100) }, { type: 'mark' }] }) }) };
    window.stopReading = startPdfReadingDwell({
      source: '/api/documents/book/source-pdf?clusterSlug=physics#page=2', title: () => 'Book',
      container: document.getElementById('viewer'), pdfDocument: () => pdfDocument,
    });`);
  const pages = [1, 2, 3].map(page => `<div class="page" data-page-number="${page}" style="height:800px;width:600px;margin:0">Page ${page}</div>`).join('');
  const html = `<!doctype html><html><body style="margin:0"><div id="viewer" style="height:600px;overflow:auto">${pages}</div>
    <script src="/script.js"></script></body></html>`;
  const { server, reports } = startServer({ '/': { type: 'text/html', body: html }, '/script.js': { type: 'application/javascript', body: script } });
  const page = await launch(t, server);
  await page.clock.install({ time: new Date('2026-12-07T10:00:00Z') });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.mouse.move(100, 100);
  await page.clock.runFor(5_000);
  await page.locator('#viewer').evaluate(viewer => { viewer.scrollTop = 600; });
  await page.clock.runFor(26_000);
  await until(() => reports.length === 1);
  const [report] = reports;
  assert.equal(report.kind, 'pdf');
  assert.equal(report.source, '/api/documents/book/source-pdf?clusterSlug=physics', 'the page anchor is not part of the document');
  assert.equal(report.title, 'Book');
  const byKey = Object.fromEntries(report.sections.map(section => [section.key, section]));
  assert.deepEqual(Object.keys(byKey).sort(), ['p1', 'p2']);
  assert.equal(byKey.p1.heading, 'Page 1');
  assert.equal(byKey.p2.words, 200);
  assert.ok(Math.abs(byKey.p1.ms + byKey.p2.ms - 31_000) <= 1_500, JSON.stringify(report.sections));
  assert.ok(byKey.p2.ms > byKey.p1.ms, 'after scrolling, page 2 fills most of the view and has more words');
  // Input elsewhere on the page does not count as reading the PDF.
  await page.clock.runFor(61_000);
  await until(() => reports.length === 3);
  const quiet = reports.length;
  await page.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })));
  await page.clock.runFor(31_000);
  await settle();
  assert.equal(reports.length, quiet);
  await page.mouse.move(120, 120);
  await page.clock.runFor(2_000);
  await page.evaluate(() => window.stopReading());
  await until(() => reports.length === quiet + 1, 'stopping sends what is left');
});

test('saved Bread answers on screen share attended time in a chat; other rows and other input do not count', async t => {
  const script = await bundle(`
    import { chatAnswerReadingId, startChatReadingDwell } from './src/lib/chat-reading-dwell-client.ts';
    window.ids = [
      chatAnswerReadingId({ role: 'user', id: 'msg_1' }),
      chatAnswerReadingId({ role: 'assistant', id: 'msg_2' }),
      chatAnswerReadingId({ role: 'assistant', id: 'client-3' }),
      chatAnswerReadingId({ role: 'assistant', id: 7 }),
    ];
    window.stopReading = startChatReadingDwell({ list: document.getElementById('list'), scroller: document.getElementById('scroller') });`);
  const row = (attributes, text, height) => `<div ${attributes} style="height:${height}px;margin:0">${text}</div>`;
  const html = `<!doctype html><html><body style="margin:0">
    <div id="scroller" style="height:600px;overflow:auto"><div id="list">
      ${row('', 'why do tides come in?', 100)}
      ${row('data-reading-message="msg_2"', words(100), 300)}
      ${row('data-reading-message="msg_4"', words(300), 900)}
      ${row('data-reading-message="client-9"', words(50), 200)}
    </div></div>
    <div id="elsewhere" style="height:100px">Something else</div>
    <script src="/script.js"></script></body></html>`;
  const { server, reports, setStatus } = startServer({ '/': { type: 'text/html', body: html }, '/script.js': { type: 'application/javascript', body: script } });
  const page = await launch(t, server);
  await page.clock.install({ time: new Date('2026-12-07T10:00:00Z') });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  assert.deepEqual(await page.evaluate(() => window.ids), [null, 'msg_2', null, null], 'only saved answers are reading');
  setStatus(report => report.source === 'msg_4' ? 404 : 200);
  await page.mouse.move(100, 100);
  await page.clock.runFor(31_000);
  await until(() => reports.length === 2);
  const bySource = Object.fromEntries(reports.map(report => [report.source, report]));
  assert.deepEqual(Object.keys(bySource).sort(), ['msg_2', 'msg_4']);
  for (const report of reports) {
    assert.equal(report.kind, 'chat');
    assert.equal(report.title, '');
    assert.deepEqual(report.sections.map(section => [section.key, section.heading, section.words]), [['', '', 0]], 'the server fills words and title');
  }
  const [first, second] = [bySource.msg_2.sections[0].ms, bySource.msg_4.sections[0].ms];
  assert.ok(Math.abs(first + second - 30_000) <= 1_500, `${first} + ${second}`);
  // msg_2 is fully on screen (100 words); a fifth of msg_4 is (about 67 of its 300 words).
  assert.ok(first / second > 1.3 && first / second < 1.7, `${first} / ${second}`);

  // The server refused msg_4 (not saved, or not this reader's), so it is not sent again.
  await page.mouse.move(110, 110);
  await page.clock.runFor(30_000);
  await until(() => reports.length === 3);
  assert.equal(reports[2].source, 'msg_2');

  // Input outside the transcript is not reading it.
  await page.clock.runFor(61_000);
  await settle();
  const quiet = reports.length;
  await page.evaluate(() => document.getElementById('elsewhere').dispatchEvent(new PointerEvent('pointermove', { bubbles: true })));
  await page.clock.runFor(31_000);
  await settle();
  assert.equal(reports.length, quiet);
  await page.mouse.move(120, 120);
  await page.clock.runFor(2_000);
  await page.evaluate(() => window.stopReading());
  await until(() => reports.length === quiet + 1, 'stopping sends what is left');
  assert.equal(reports.at(-1).source, 'msg_2');
});

test('the desktop browser probe reports the sections on screen and keeps sign-in pages wordless', async t => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-web-probe-')), 'tracker.mjs');
  t.after(() => fs.rmSync(path.dirname(out), { recursive: true, force: true }));
  await build({ entryPoints: [path.resolve(dashboard, '../desktop/src/main/web-reading-tracker.ts')], bundle: true, outfile: out, format: 'esm', platform: 'node' });
  const { WEB_READING_PROBE, readableWebUrl } = await import(pathToFileURL(out).href);
  assert.equal(readableWebUrl('https://example.com/a#b'), 'https://example.com/a');
  for (const url of ['http://127.0.0.1:3000/garden', 'http://localhost/x', 'file:///C:/a.html', 'about:blank']) assert.equal(readableWebUrl(url), null, url);

  const { server } = startServer({});
  const page = await launch(t, server);
  await page.setContent(`<body style="margin:0;font:16px Arial"><nav><p>${words(30, 'menu')}</p></nav>
    <article><h1>Bonds explained</h1><p>A bond is a loan you can sell to someone else.</p>
      <ul><li><p>${words(10, 'item')}</p></li></ul>
      <h2>Prices</h2><p style="height:400px">Prices move when rates move.</p>
      <h2>Far below</h2><p style="margin-top:2000px">${words(50, 'below')}</p></article></body>`);
  const sections = await page.evaluate(WEB_READING_PROBE);
  assert.deepEqual(sections.map(section => section.heading), ['Bonds explained', 'Prices']);
  assert.equal(sections[0].words, 21, 'the list item counts once, through its paragraph; the menu not at all');
  assert.match(sections[0].text, /^A bond is a loan you can sell to someone else\. item0/);
  assert.equal(sections[1].text, 'Prices move when rates move.');
  await page.evaluate(() => window.scrollTo(0, 2_400));
  assert.deepEqual((await page.evaluate(WEB_READING_PROBE)).map(section => section.heading), ['Far below']);

  await page.setContent(`<body><main><h1>Your account</h1><p>Balance and recent payments.</p><input type="password"></main></body>`);
  const sensitive = await page.evaluate(WEB_READING_PROBE);
  assert.equal(sensitive.length, 1);
  assert.deepEqual([sensitive[0].heading, sensitive[0].text], ['', '']);
  assert.ok(sensitive[0].words > 0, 'time is still credited, without any of the text');
});
