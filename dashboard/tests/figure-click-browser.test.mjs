// A found picture in a chat: large enough to read, the picture enlarges when
// clicked, and the words under it open the page it came from. Rendered by the
// production components in a real browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium, expect} from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';

const root = path.resolve(import.meta.dirname, '..');
const {photosProgram} = await import('../src/lib/generative-ui/companion-decision.ts');
// A 1 × 1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwGAZJ2wOAAAAABJRU5ErkJggg==', 'base64');

test('a found picture is large, enlarges on click, and its caption opens its source', {timeout: 90_000}, async t => {
  const bundle = await build({bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife', jsx: 'automatic',
    alias: {'@': path.join(root, 'src')}, logLevel: 'silent', define: {'process.env.NODE_ENV': '"production"'},
    loader: {'.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty', '.png': 'dataurl', '.svg': 'dataurl'},
    stdin: {resolveDir: root, loader: 'tsx', contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import OpenUiAnswer from './src/app/components/hermes/openui-answer';
      import ChatMarkdown from './src/app/components/chat-markdown';
      import {figureUrl} from './src/lib/openui/components/figure';
      window.figureUrl = figureUrl;
      const resource = {schemaVersion: 1, kind: 'openui-answer', renderer: 'openui-answer', id: 'openui:figure', title: 'QA', createdAt: new Date().toISOString(), actions: [], data: {program: window.__program}};
      createRoot(document.getElementById('root')).render(<main style={{width: 'min(100%, 760px)', margin: '0 auto', padding: 16}}>
        <OpenUiAnswer resource={resource} />
        {window.__markdown && <ChatMarkdown content={window.__markdown} />}
        {window.__search && <OpenUiAnswer resource={{...resource, id:'openui:searched', data:{program:window.__search}}} />}
      </main>);
    `}});
  const script = bundle.outputFiles.find(file => file.path.endsWith('.js')).text;
  const libraryCss = bundle.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
  const stylesheet = path.join(root, 'src/app/globals.css');
  const css = (await postcss([tailwindcss({base: root})]).process(fs.readFileSync(stylesheet, 'utf8'), {from: stylesheet})).css;
  const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  const browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1000, height: 800}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const requested = [];
  await page.route('http://localhost:53160/**', route => {
    const url = new URL(route.request().url());
    requested.push(url.pathname);
    // The larger original of the web photo refuses to be shown elsewhere.
    if (url.pathname === '/web-original.png') return route.fulfill({status: 403, body: 'no hotlinking'});
    if (url.pathname.endsWith('.png')) return route.fulfill({contentType: 'image/png', body: PNG});
    return route.fulfill({contentType: 'text/html', body: '<!doctype html><html data-theme="light"><body><div id="root"></div></body></html>'});
  });
  await page.goto('http://localhost:53160/');
  await page.addStyleTag({content: `${css}\n${libraryCss}`});
  // The one figure from the reader's own document, as the app attaches it.
  // Saved the old way (one picture in a 360 px carousel): answers already in a chat get the full size too.
  await page.evaluate(program => { window.__program = program.replace('strip = Col([p0])', 'strip = Carousel([p0], 360)'); }, photosProgram([
    {name: 'Magnetic field lines around two parallel current loops', url: '/em-1/assets/loops.png', source: '5EPA0-2020-01-resit.pdf · EM 1', href: '/garden/em-1?note=sources%2Fresit', from: 'garden'},
  ]));
  await page.addScriptTag({content: script});

  const figure = page.locator('figure.bb-figure');
  await expect(figure).toHaveCount(1);
  // Big enough to read without opening it: it used to be 360 px wide.
  await expect.poll(async () => Math.round((await figure.boundingBox()).width)).toBeGreaterThanOrEqual(500);
  // Centred in the answer, not pushed to the left edge.
  const [box, column] = [await figure.boundingBox(), await page.locator('main').boundingBox()];
  assert.ok(Math.abs((box.x + box.width / 2) - (column.x + column.width / 2)) <= 2, 'the picture is centred');

  // The words under it open the page it came from, in this app.
  const link = figure.getByRole('link');
  await expect(link).toHaveAttribute('href', '/garden/em-1?note=sources%2Fresit');
  await expect(link).toContainText('Magnetic field lines around two parallel current loops');
  await expect(link).toContainText('5EPA0-2020-01-resit.pdf · EM 1');
  assert.equal(await link.getAttribute('target'), null, 'a Garden page opens in place');

  // The picture enlarges; it does not navigate.
  await figure.getByRole('button', {name: /^Enlarge image:/}).click();
  const viewer = page.locator('dialog.chat-image-viewer');
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('img')).toHaveAttribute('src', '/em-1/assets/loops.png');
  assert.equal(new URL(page.url()).pathname, '/', 'clicking the picture did not leave the chat');
  await viewer.getByRole('button', {name: 'Close image viewer'}).click();
  await expect(viewer).toHaveCount(0);
  assert.deepEqual(errors, []);

  // Two pictures share the row: both fully visible, side by side, each as wide as half the answer allows.
  const pair = await browser.newPage({viewport: {width: 1000, height: 800}});
  await pair.route('http://localhost:53160/**', route => route.request().url().endsWith('.png')
    ? route.fulfill({contentType: 'image/png', body: PNG})
    : route.fulfill({contentType: 'text/html', body: '<!doctype html><html data-theme="dark"><body><div id="root"></div></body></html>'}));
  await pair.goto('http://localhost:53160/');
  await pair.addStyleTag({content: `${css}
${libraryCss}`});
  await pair.evaluate(program => { window.__program = program; }, photosProgram([
    {name: 'Chain Bridge', url: 'http://localhost:53160/a.png', source: 'Wikipedia', href: 'https://en.wikipedia.org/wiki/Chain_Bridge', from: 'wikipedia'},
    {name: 'Fishermans Bastion', url: 'http://localhost:53160/b.png', source: 'Wikipedia', href: 'https://en.wikipedia.org/wiki/Bastion', from: 'wikipedia'},
  ]));
  await pair.addScriptTag({content: script});
  const figures = pair.locator('figure.bb-figure');
  await expect(figures).toHaveCount(2);
  const [left, right, answer] = [await figures.nth(0).boundingBox(), await figures.nth(1).boundingBox(), await pair.locator('main').boundingBox()];
  assert.ok(Math.abs(left.y - right.y) <= 1 && right.x >= left.x + left.width, 'side by side');
  assert.ok(left.width >= 300 && Math.abs(left.width - right.width) <= 1, `equal and large (${left.width}, ${right.width})`);
  assert.ok(right.x + right.width <= answer.x + answer.width + 1, 'nothing runs past the answer');
  // On a dark page the caption is the colour of the text around the picture (light), not the kit's dark ink.
  const colours = await pair.evaluate(() => {
    const figure = document.querySelector('figure.bb-figure');
    const lightness = colour => { const canvas = document.createElement('canvas').getContext('2d'); canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1); const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data; return (r + g + b) / 3; };
    return {
      around: getComputedStyle(figure.parentElement).color,
      caption: getComputedStyle(figure.querySelector('.bb-figure-caption')).color,
      source: getComputedStyle(figure.querySelector('.bb-figure-source')).color,
      captionLightness: lightness(getComputedStyle(figure.querySelector('.bb-figure-caption')).color),
    };
  });
  assert.equal(colours.caption, colours.around);
  assert.equal(colours.source, colours.around);
  assert.ok(colours.captionLightness > 200, `light text on the dark page (${colours.captionLightness})`);

  // Saved carousels and Markdown paragraphs use the same frames, wrapping
  // to two rows at desktop size and a single column inside narrow panels.
  const four = Array.from({length: 4}, (_, i) => ({name: 'Figure ' + i, url: '/em-1/assets/Lecture 2/figure ' + i + '.png', from: 'garden'}));
  const program = photosProgram(four);
  assert.match(program, /strip = Grid\(\[p0, p1, p2, p3\], 2, 170\)/);
  await pair.reload();
  await pair.route('http://localhost:53160/api/openui/**', route =>
    route.fulfill({json: {photos: ['http://localhost:53160/bridge.png'], images: []}}));
  await pair.addStyleTag({content: css + '\n' + libraryCss});
  await pair.evaluate(program => {
    window.__program = program.replace('Grid([p0, p1, p2, p3], 2, 170)', 'Carousel([p0, p1, p2, p3], 220)');
    window.__search = 'root = Col([photo])\nphoto = SearchImage("Chain Bridge")';
    window.__markdown = '![Diagram A](/a.png) ![Diagram B](/b.png)\n\n[![Diagram C](/c.png)](/garden/em-1)\n\n![](/d.png)\n\nKeep this explanation here.\n\n![Diagram E](/e.png)';
  }, program);
  await pair.addScriptTag({content: script});
  const old = pair.locator('[data-openui-answer] figure');
  const markdown = pair.locator('.chat-image-gallery').first().locator('figure');
  await expect(old).toHaveCount(4);
  await expect(old.first().locator('img')).toHaveAttribute('src', '/em-1/assets/Lecture%202/figure%200.png');
  assert.deepEqual(await pair.evaluate(() => [
    '/g/assets/a%20b.png', '//other.test/a b.png', '/g/assets/../x.png', '/g/assets/%2e%2e/x.png', 'javascript:bad',
  ].map(window.figureUrl)), ['/g/assets/a%20b.png', null, null, null, null]);
  await expect(markdown).toHaveCount(4);
  await expect(pair.locator('.chat-image-gallery')).toHaveCount(2);
  await expect(markdown.nth(2).getByRole('link')).toHaveAttribute('href', '/garden/em-1');
  await expect(markdown.nth(3).locator('figcaption')).toHaveCount(0);
  const frames = locator => locator.locator('.bb-figure-frame').evaluateAll(nodes => nodes.map(n => {
    const {x, y, width, height} = n.getBoundingClientRect();
    return {x, y, width, height};
  }));
  for (const width of [1000, 320]) {
    await pair.setViewportSize({width, height: 900});
    const [savedBoxes, markdownBoxes] = await Promise.all([frames(old), frames(markdown)]);
    for (const boxes of [savedBoxes, markdownBoxes]) {
      assert.equal(new Set(boxes.map(box => box.y)).size, width === 1000 ? 2 : 4, JSON.stringify(boxes));
      assert.ok(boxes.every(box => box.width >= 170 && box.x >= 0 && box.x + box.width <= width));
    }
    assert.ok(Math.abs(savedBoxes[0].width - markdownBoxes[0].width) < 1);
  }
  await pair.locator('[data-openui-answer="openui:searched"]').scrollIntoViewIfNeeded();
  const photo = pair.getByRole('button', {name: 'Enlarge image: Chain Bridge'});
  await photo.press('Enter');
  const enlarged = pair.getByRole('dialog', {name: 'Chain Bridge'});
  await expect(enlarged.locator('img')).toHaveAttribute('src', 'http://localhost:53160/bridge.png');
  await pair.keyboard.press('Escape');
  await expect(photo).toBeFocused();
});

test('the viewer shows the larger original, and falls back when its host refuses', {timeout: 90_000}, async () => {
  // Two web photos: sized for a row, each with its larger original for the viewer.
  const program = photosProgram([
    {name: 'Chain Bridge', url: 'http://localhost:53160/thumb-a.png', full: 'http://localhost:53160/original-a.png', source: 'Wikipedia', href: 'https://en.wikipedia.org/wiki/Chain_Bridge', from: 'wikipedia'},
    {name: 'Chimney cake', url: 'http://localhost:53160/thumb-b.png', full: 'http://localhost:53160/web-original.png', source: 'example.com', href: 'https://example.com/cake', from: 'web'},
  ]);
  assert.match(program, /strip = Grid\(\[p0, p1\], 2, 170\)/);
  assert.match(program, /"cover", "http:\/\/localhost:53160\/original-a\.png"\)/);
  // Saved photo strips wrap the same way as newly generated ones.
  const {fullSizeSinglePicture} = await import('../src/app/components/hermes/openui-answer-sizes.ts');
  const saved = n => 'root = Col([strip])\nstrip = Carousel([' + Array.from({length: n}, (_, i) => 'p' + i).join(', ') + '], 220)\np0 = Figure("a", "b")';
  assert.match(fullSizeSinglePicture(saved(2)), /strip = Grid\(\[p0, p1\], 2, 170\)/);
  assert.match(fullSizeSinglePicture(saved(3)), /strip = Grid\(\[p0, p1, p2\], 3, 170\)/);
  assert.match(fullSizeSinglePicture(saved(4)), /strip = Grid\(\[p0, p1, p2, p3\], 2, 170\)/);
  assert.match(fullSizeSinglePicture(saved(5)), /strip = Grid\(\[p0, p1, p2, p3, p4\], 3, 170\)/);
  // A view that is not a photo strip is left alone.
  assert.equal(fullSizeSinglePicture('root = Col([x])\nstrip = Carousel([p0, p1], 280)'), 'root = Col([x])\nstrip = Carousel([p0, p1], 280)');
  // A picture with nothing larger carries no sixth argument.
  assert.doesNotMatch(photosProgram([{name: 'x', url: '/g/assets/x.png', from: 'garden'}]), /"contain", /);
});
