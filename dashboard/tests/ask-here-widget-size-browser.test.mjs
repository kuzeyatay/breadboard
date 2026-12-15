// An "Ask here" card that holds a widget (a generated view, a photo strip) is
// wider than a text card but stays a card: 620 px wide and at most 640 px tall,
// where it used to take 960 px and the full height of the window and cover the
// page it was asked about. The popover, the view renderer and the photo strip
// are the production components, laid out by a real browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium, expect} from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';

const root = path.resolve(import.meta.dirname, '..');

// A generated view as tall as real ones get: controls, a chart and a table.
const VIEW = `root = Col([title, note, rate, years, summary, chart, table])
$rate = 3.9
$years = 30
title = Title("Mortgage calculator", "lg")
note = Text("Change the rate or the term to see the monthly payment and the interest.", "sm", "muted")
rate = Slider($rate, 0, 10, 0.1, "Annual interest rate", "%")
years = Slider($years, 1, 40, 1, "Term", " years")
months = $years * 12
payment = @Payment(320000, $rate / 12, months)
summary = Card([Caption("Monthly payment"), Title(@Format(payment, "currency", 0, "EUR"), "2xl"), Caption("Total interest"), Title(@Format(payment * months - 320000, "currency", 0, "EUR"), "xl")], "soft")
rows = @Each([10, 20, 30, 40], "y", {term: y + " years", payment: @Payment(320000, $rate / 12, y * 12)})
chart = Chart("bar", rows, "term", ["payment"], null, false, 220)
table = Table(["Term", "Monthly payment"], @Each(rows, "r", [r.term, @Format(r.payment, "currency", 0, "EUR")]))`;
const PHOTOS = `root = Col([strip])
strip = Carousel([p0, p1, p2], 220)
p0 = Figure("http://localhost:53159/photo-a.png", "Fisherman's Bastion", "Wikipedia", null, "cover")
p1 = Figure("/telecom-1/assets/figure.png", "QPSK decision regions", "Lecture 3 · Telecom 1", "/garden/telecom-1?note=lecture-3", "contain")
p2 = Figure("http://localhost:53159/photo-c.png", "Chain Bridge", "Wikipedia", null, "cover")`;
// A 1 × 1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwGAZJ2wOAAAAABJRU5ErkJggg==', 'base64');

test('an Ask here card grows for a widget, but only to card size', {timeout: 90_000}, async t => {
  const bundle = await build({bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife', jsx: 'automatic',
    alias: {'@': path.join(root, 'src')}, logLevel: 'silent', define: {'process.env.NODE_ENV': '"production"'},
    loader: {'.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty', '.png': 'dataurl', '.svg': 'dataurl'},
    stdin: {resolveDir: root, loader: 'tsx', contents: `
      import React, {useState} from 'react'; import {createRoot} from 'react-dom/client';
      import {InlineSelectionAnswerPopover, ASK_HERE_WIDGET_WIDTH, ASK_HERE_WIDGET_MAX_HEIGHT} from './src/app/components/chat-text-selection-ui';
      import OpenUiAnswer from './src/app/components/hermes/openui-answer';
      window.limits = {width: ASK_HERE_WIDGET_WIDTH, height: ASK_HERE_WIDGET_MAX_HEIGHT};
      const resource = program => ({schemaVersion: 1, kind: 'openui-answer', renderer: 'openui-answer', id: 'openui:qa-' + program.length, title: 'QA', createdAt: new Date().toISOString(), actions: [], data: {program}});
      function App() {
        const [program, setProgram] = useState(null);
        window.controls = {show: setProgram};
        return <><header className='breadboard-flower-navbar' style={{position: 'fixed', inset: '0 0 auto', height: 52}}>Reader</header>
          <InlineSelectionAnswerPopover anchor={{left: 242, right: 820, top: 140, bottom: 165, width: 578, height: 25}}
            question='What would this cost me per month?' answer='At 3.9% over 30 years the payment is about 1,509 euros a month.' answerMessageId='client:answer-1:assistant' pending={false}
            artifacts={program ? <OpenUiAnswer resource={resource(program)} /> : null}
            onAskAgain={() => {}} onClose={() => {}} onDelete={() => {}} />
          <div className='bb-composer-overlay' style={{position: 'fixed', bottom: 0, left: 0, right: 0, height: 60}}>Composer</div>
        </>;
      }
      createRoot(document.getElementById('root')).render(<App />);
    `}});
  const script = bundle.outputFiles.find(file => file.path.endsWith('.js')).text;
  const libraryCss = bundle.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
  const stylesheet = path.join(root, 'src/app/globals.css');
  const css = (await postcss([tailwindcss({base: root})]).process(fs.readFileSync(stylesheet, 'utf8'), {from: stylesheet})).css;
  const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  t.signal.throwIfAborted();
  const browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
  if (t.signal.aborted) {
    await browser.close();
    t.signal.throwIfAborted();
  }
  t.after(() => browser.close());

  // A tall window: at the old sizing the card took 960 px and nearly all of this height.
  const page = await browser.newPage({viewport: {width: 1400, height: 1100}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('http://localhost:53159/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('.png')) return route.fulfill({contentType: 'image/png', body: PNG});
    if (url.pathname.startsWith('/api/')) return route.fulfill({json: {}});
    return route.fulfill({contentType: 'text/html', body: '<!doctype html><html data-theme="light"><body><div id="root"></div></body></html>'});
  });
  await page.goto('http://localhost:53159/');
  await page.addStyleTag({content: `${css}\n${libraryCss}`});
  await page.addScriptTag({content: script});

  const card = page.getByRole('dialog', {name: 'Answer about highlighted text'});
  const box = () => card.evaluate(node => { const rect = node.getBoundingClientRect(); return {width: Math.round(rect.width), height: Math.round(rect.height), bottom: Math.round(rect.bottom)}; });
  // BB_SHOT_DIR=<folder> saves what the card looks like at each step, for looking at.
  const shot = async name => { if (process.env.BB_SHOT_DIR) await page.screenshot({path: path.join(process.env.BB_SHOT_DIR, `ask-here-${name}.png`)}); };
  const limits = await page.evaluate(() => window.limits);
  assert.deepEqual(limits, {width: 620, height: 640});

  // Text only: the ordinary narrow card.
  await expect.poll(async () => (await box()).width).toBe(400);

  // A generated view: wider, and capped well short of the window.
  await page.evaluate(program => window.controls.show(program), VIEW);
  await expect(card.locator('[data-openui-answer]')).toBeVisible();
  await expect(card.getByText('Mortgage calculator')).toBeVisible();
  await expect.poll(async () => (await box()).width).toBe(620);
  await expect.poll(async () => (await box()).height).toBeLessThanOrEqual(640);
  const withView = await box();
  assert.ok(withView.height > 400, `the view is tall enough to need the cap (${withView.height}px)`);
  assert.ok(withView.bottom <= 1100 - 60, 'the card stays above the composer');
  // The view is not squeezed sideways inside the smaller card: it scrolls down, not across.
  const overflow = await card.locator('[data-openui-answer]').evaluate(node => node.scrollWidth - node.clientWidth);
  assert.ok(overflow <= 1, `the view fits the card's width (overflows by ${overflow}px)`);
  // Its controls still work at this size.
  await card.getByRole('slider').first().focus();
  const before = await card.getByText(/€\s?[\d.,]+/).first().innerText();
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => card.getByText(/€\s?[\d.,]+/).first().innerText()).not.toBe(before);

  await shot('view');

  // A photo strip: the same card width, and only as tall as one row of pictures.
  await page.evaluate(program => window.controls.show(program), PHOTOS);
  await expect(card.getByText('QPSK decision regions')).toBeVisible();
  await expect(card.getByText('Lecture 3 · Telecom 1')).toBeVisible();
  await expect.poll(async () => (await box()).width).toBe(620);
  await expect.poll(async () => (await box()).height).toBeLessThan(480);
  // A Garden figure links to the page it is from; a web photo without a page links nowhere.
  await expect(card.getByRole('link', {name: /QPSK decision regions/})).toHaveAttribute('href', '/garden/telecom-1?note=lecture-3');

  await shot('photos');

  // Back to text: the card returns to its narrow size.
  await page.evaluate(() => window.controls.show(null));
  await expect.poll(async () => (await box()).width).toBe(400);
  assert.deepEqual(errors, []);
});
