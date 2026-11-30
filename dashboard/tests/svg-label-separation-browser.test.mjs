// The labels of a drawn figure never print on top of each other, whatever
// the program says. The program below is the engine drawing as it came out in
// the running app: "Intake valve", "Spark plug" and "Exhaust valve" all at the
// same height, a few units apart. It is rendered by the production component
// in a real browser and the text boxes the reader would see are measured.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium, expect} from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';

const root = path.resolve(import.meta.dirname, '..');

const ENGINE = `root = Col([selector, drawing, current])
$stroke = "Intake"
selector = SegmentedControl($stroke, ["Intake", "Compression", "Power", "Exhaust"], true)
pistonY = ($stroke == "Intake" || $stroke == "Power") ? 95 : 50
intakeOpen = $stroke == "Intake"
exhaustOpen = $stroke == "Exhaust"
drawing = Svg([Rect(64, 20, 112, 126, "surface", "ink", 2), Rect(70, pistonY, 100, 16, "surface", "ink", 2), Line(120, pistonY + 16, 120, 165, "ink", 4), Rect(79, 8, 28, 12, "surface", "ink", 2), Rect(133, 8, 28, 12, "surface", "ink", 2), Line(93, 20, 93, intakeOpen ? 29 : 17, "success", 3), Line(147, 20, 147, exhaustOpen ? 29 : 17, "success", 3), SvgText("Intake valve", 93, 3, 10, "ink", "middle"), SvgText("Exhaust valve", 147, 3, 10, "ink", "middle"), SvgText("Piston", 120, pistonY + 12, 10, "ink", "middle"), SvgText("Spark plug", 120, 3, 10, "ink", "middle"), SvgText("Cylinder", 120, pistonY + 12, 10, "ink", "middle")], "0 0 240 200", "Petrol engine cylinder")
current = Text($stroke == "Intake" ? "The piston moves down." : "The piston moves up.", "sm")`;

test('labels of a drawn figure are moved apart when they would overlap', {timeout: 90_000}, async t => {
  const bundle = await build({bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife', jsx: 'automatic',
    alias: {'@': path.join(root, 'src')}, logLevel: 'silent', define: {'process.env.NODE_ENV': '"production"'},
    loader: {'.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty', '.png': 'dataurl', '.svg': 'dataurl'},
    stdin: {resolveDir: root, loader: 'tsx', contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import OpenUiAnswer from './src/app/components/hermes/openui-answer';
      const resource = {schemaVersion: 1, kind: 'openui-answer', renderer: 'openui-answer', id: 'openui:labels', title: 'QA', createdAt: new Date().toISOString(), actions: [], data: {program: window.__program}};
      createRoot(document.getElementById('root')).render(<main style={{width: 720, margin: '0 auto', padding: 16}}><OpenUiAnswer resource={resource} /></main>);
    `}});
  const script = bundle.outputFiles.find(file => file.path.endsWith('.js')).text;
  const libraryCss = bundle.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
  const stylesheet = path.join(root, 'src/app/globals.css');
  const css = (await postcss([tailwindcss({base: root})]).process(fs.readFileSync(stylesheet, 'utf8'), {from: stylesheet})).css;
  const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  const browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 900, height: 800}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent(`<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>${css}\n${libraryCss}</style></head><body><div id="root"></div></body></html>`);
  await page.evaluate(program => { window.__program = program; }, ENGINE);
  await page.addScriptTag({content: script});
  await expect(page.locator('svg.openui-intelligent-svg text').first()).toBeVisible();

  /** Pairs of labels whose boxes, as painted on screen, overlap by more than a pixel. */
  const overlaps = () => page.evaluate(() => {
    const texts = [...document.querySelectorAll('svg.openui-intelligent-svg text')].filter(node => node.textContent.trim());
    const boxes = texts.map(node => ({text: node.textContent.trim(), rect: node.getBoundingClientRect()}));
    const pairs = [];
    for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i].rect, b = boxes[j].rect;
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5) pairs.push(`${boxes[i].text} / ${boxes[j].text}`);
    }
    return {count: boxes.length, pairs};
  });
  await expect.poll(async () => (await overlaps()).pairs, {timeout: 6000}).toEqual([]);
  assert.equal((await overlaps()).count, 5, 'every label is still there');
  // Something was actually moved: the program put three labels in one place and two in another.
  assert.ok(await page.locator('svg.openui-intelligent-svg text[data-bb-nudged]').count() >= 2);

  // A stage switch moves the piston and its labels; they are separated again in their new place.
  await page.getByText('Compression', {exact: true}).click();
  await expect(page.getByText('The piston moves up.')).toBeVisible();
  await expect.poll(async () => (await overlaps()).pairs, {timeout: 6000}).toEqual([]);
  if (process.env.BB_SHOT_DIR) await page.locator('main').screenshot({path: path.join(process.env.BB_SHOT_DIR, 'labels-separated.png')});
  assert.deepEqual(errors, []);
});
