import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect } from '@playwright/test';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { blankOfficeFile } from '../src/lib/office/blank.ts';
import { installCanonicalQuartzReader } from '../../quartz/quartz/components/scripts/canonicalReader.mjs';
import { GardenFileStore } from '../src/lib/garden-files/store.ts';
import { gardenFilePreview } from '../src/lib/garden-files/preview.ts';
import { loadGardenFileEditor, saveGardenFileEditor, saveGardenNativeBytes } from '../src/lib/garden-files/editor.ts';
import AdmZip from 'adm-zip';
import './helpers/genoffice-node-loader.mjs';

const root = path.resolve(import.meta.dirname, '..'), hostOrigin = 'http://localhost:53307', readerOrigin = 'http://localhost:53308';
const quartzRequire = createRequire(new URL('../../quartz/package.json', import.meta.url));
const explorerCss = quartzRequire('sass').compile(path.join(root, '../quartz/quartz/components/styles/explorer.scss'), { quietDeps: true, logger: { warn() {}, debug() {} } }).css;
const explorer = await build({ entryPoints: [path.join(root, '../quartz/quartz/components/scripts/explorer.inline.ts')], bundle: true, write: false, platform: 'browser', format: 'iife' });
const readerScript = async name => (await build({ entryPoints: [path.join(root, '../quartz/quartz/components/scripts', name)], bundle: true, write: false, platform: 'browser', format: 'iife' })).outputFiles[0].text;
const [spa, sourcePending, openSource] = await Promise.all(['spa.inline.ts', 'sourcePending.inline.ts', 'openSource.inline.ts'].map(readerScript));
const host = await build({ stdin: { resolveDir: root, loader: 'tsx', contents: `
import React,{useRef}from'react';import{createRoot}from'react-dom/client';
import GardenFilesBridge from './src/app/garden/garden-files-bridge';
function Host(){const ref=useRef(null);return <><iframe data-quartz-reader ref={ref} src={"${readerOrigin}/demo/"+(new URLSearchParams(location.search).get("note")||"index")}/><GardenFilesBridge iframeRef={ref} quartzOrigin="${readerOrigin}" initialCluster="demo" onAsk={()=>{}}/></>}
createRoot(document.getElementById('root')).render(<Host/>);` }, outfile: 'host.js', bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  minify: true,
  plugins: [{ name: 'surrounding-controls', setup(builder) {
    const stubs = {
      'next/navigation': 'export const useRouter=()=>({back(){},push(){},refresh(){}}), usePathname=()=>location.pathname, useSearchParams=()=>new URLSearchParams(location.search)',
      '@/app/components/navigation-progress': 'export const startNavigationProgress=()=>{}',
      '@/app/components/pdf-assistant': 'export default ()=>null',
      '@/app/components/pdf-tools-panel': 'export default ()=>null',
      '@/app/components/fastread-reader': 'export default ()=>null',
      '@/app/components/navbar-flower-wind': 'export default ()=>null',
      '@/lib/pdf-tools': 'export const stampImage=()=>{}',
      './garden-file-knowledge': 'export default ()=>null',
    };
    builder.onResolve({ filter: /.*/ }, args => args.path in stubs ? { path: args.path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] }));
  } }],
});
const hostJs = host.outputFiles.find(file => file.path.endsWith('.js')).text, hostCss = host.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '';
const utilityCss = (await postcss([tailwind({ base: root })]).process('@import "tailwindcss" source(none); @source "../src/app/gardens"; @source "../src/app/components/cad";', { from: path.join(root, 'tests/garden-viewer-fixture.css') })).css;
const browserCache = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const cachedBrowsers = fs.existsSync(browserCache) ? fs.readdirSync(browserCache).filter(name => name.startsWith('chromium-')).map(name => path.join(browserCache, name, 'chrome-win64/chrome.exe')) : [];
const executablePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, chromium.executablePath(), ...cachedBrowsers, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(value => value && fs.existsSync(value));

async function fixture(t, { word = false, originals = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-file-browser-')), database = new Database(':memory:');
  database.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);CREATE TABLE clusters(id INTEGER PRIMARY KEY);INSERT INTO users VALUES(1);INSERT INTO clusters VALUES(1)');
  const store = new GardenFileStore(database, path.join(directory, 'files')), scope = { gardenId: 'demo', clusterId: 1, ownerId: 1, userId: 1 };
  const put = async (name, bytes) => store.import(scope, name, await store.stage(Readable.from([bytes])));
  const text = await put('notes/Project brief.txt', 'Hello from the original.\r\nSecond line.\r\n');
  await put('notes/measurements.csv', 'Name,Value\n"A, B",42\nC,8');
  await put('archive.weird', Buffer.from([0,255,10,13]));
  let docx;
  if (word || originals) {
    const { buildBlankDocx } = await import('../src/vendor/genoffice/docx-engine/src/index.ts');
    const zip = new AdmZip(Buffer.from(await buildBlankDocx()));
    zip.addFile('word/document.xml', Buffer.from(zip.readAsText('word/document.xml').replace('<w:p/>', '<w:p><w:r><w:t>Original Word document</w:t></w:r></w:p>')));
    docx = await put('Letter.docx', zip.toBuffer());
  }
  if (originals) {
    for (const kind of ['pdf', 'png', 'affine', 'md', 'html']) await put(`Book.${kind}`, Buffer.from(await blankOfficeFile(kind, 'Sample chapter')));
    await put('Slides.pptx', fs.readFileSync(path.join(root, '../genoffice/packages/pptx-engine/tests/fixtures/01_standard_business.pptx')));
    await put('Article.odt', fs.readFileSync(path.join(root, '../anydoc/tests/fixtures/odt/text.odt')));
    await put('Workbook.xlsx', fs.readFileSync(path.join(root, '../OfficeCLI/examples/excel/cell-formatting.xlsx')));
    const archive = new AdmZip(); archive.addFile('sample.txt', Buffer.from('Hello'));
    await put('Bundle.zip', archive.toBuffer());
    await put('Model.obj', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
    await put('Config.json', '{"original":true}');
    await put('Movie.webm', fs.readFileSync(path.join(root, '../Vvvebjs/media/sample.webm')));
    const wav = Buffer.alloc(1644);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    await put('Sound.wav', wav);
  }
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--enable-unsafe-swiftshader'] }), page = await browser.newPage({ viewport: { width: 1260, height: 850 } });
  page.setDefaultTimeout(10000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route(`${hostOrigin}/**`, async route => {
    const req = route.request(), url = new URL(req.url());
    try {
      if (url.pathname === '/host.js') return route.fulfill({ contentType: 'text/javascript', body: hostJs });
      if (url.pathname.startsWith('/api/pdfjs/')) {
        const name = path.basename(url.pathname);
        const asset = ['pdf.mjs', 'pdf.worker.mjs'].includes(name) ? 'build/' + name.replace('.mjs', '.min.mjs') : 'web/' + name;
        const target = path.join(root, 'node_modules/pdfjs-dist/legacy', asset);
        return fs.existsSync(target) ? route.fulfill({ path: target, contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript' }) : route.fulfill({ status: 404 });
      }
      if (url.pathname.startsWith('/genoffice-editor/') || url.pathname.startsWith('/affine-editor/')) {
        const target = path.join(root, 'public', url.pathname);
        const extension = path.extname(target);
        return route.fulfill({ body: fs.readFileSync(target), contentType: ({ '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.woff2':'font/woff2', '.ttf':'font/ttf' })[extension] || 'application/octet-stream' });
      }
      if (url.pathname === '/api/documents') return route.fulfill({ json: { documents: [{ relPath: 'notes/legacy.md', title: 'Existing garden note', folder: 'notes' }] } });
      if (url.pathname.startsWith('/api/gardens/demo/files')) {
        const [,id,operation] = url.pathname.split('/files');
        const parts = url.pathname.slice('/api/gardens/demo/files'.length).split('/').filter(Boolean), fileId = parts[0];
        const body = ['PATCH','PUT'].includes(req.method()) && req.headers()['content-type']?.includes('application/json') ? req.postDataJSON() : null;
        let result;
        if (!fileId && req.method() === 'GET') result = { files: store.list(scope, url.searchParams.get('trash') === '1'), canEdit: true };
        else if (!fileId && req.method() === 'POST') {
          if (req.headers()['content-type']?.startsWith('application/json')) result = { file: store.createFolder(scope, req.postDataJSON().path) };
          else result = { file: store.import(scope, decodeURIComponent(req.headers()['x-file-path']), await store.stage(Readable.from([req.postDataBuffer() ?? Buffer.alloc(0)])), req.headers()['x-file-import-key']) };
        } else if (parts[1] === 'preview') result = await gardenFilePreview(store, scope, fileId);
        else if (parts[1] === 'edit') result = req.method() === 'PUT' ? { file: body ? await saveGardenFileEditor(store, scope, fileId, body) : await saveGardenNativeBytes(store, scope, fileId, Number(req.headers()['x-file-revision']), Readable.toWeb(Readable.from([req.postDataBuffer()])), undefined, req.headers()['x-file-copy'] === '1') } : await loadGardenFileEditor(store, scope, fileId);
        else if (parts[1] === 'versions') result = { versions: store.versions(scope, fileId) };
        else if (parts[1] === 'content') { const entry = store.get(scope, fileId); return route.fulfill({ body: fs.readFileSync(store.content(scope, fileId).path), contentType: entry.mimeType, headers: { 'X-Breadboard-File-Revision': String(entry.revision), 'X-Breadboard-File-Name': encodeURIComponent(entry.name) } }); }
        else if (req.method() === 'PATCH') {
          const change = { move: () => store.move(scope, fileId, body.revision, body.path), copy: () => store.copy(scope, fileId), trash: () => store.trash(scope, fileId, body.revision), restore: () => store.restore(scope, fileId), share: () => store.share(scope, fileId, body.revision, body.visibility), 'restore-version': () => store.restoreVersion(scope, fileId, body.revision, body.version) };
          result = { file: change[body.action]() };
        } else result = { file: store.get(scope, fileId) };
        return route.fulfill({ json: result });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><style>${originals ? utilityCss : ''}body{margin:0;font:14px system-ui;background:#e6f0e6;--paper-surface:#faf7ef;--ink:#13201b;--ink-muted:#50615a;--line:#d5dacf}button,input,textarea{font:inherit}button{cursor:pointer}button,a{color:inherit}button{background:none;border:0}iframe[data-quartz-reader]{width:100%;height:100vh;border:0}*{box-sizing:border-box}${hostCss}</style></head><body><div id="root"></div><script>window.process={env:{}}</script><script src="/host.js"></script></body></html>` });
    } catch (error) { return route.fulfill({ status: error.status || 500, json: { error: error.message } }); }
  });
  const index = { 'demo/index': { slug: 'demo/index', filePath: 'demo/_index.md', title: 'My garden', links: [], tags: [], content: '' }, 'demo/notes/index': { slug: 'demo/notes/index', filePath: 'demo/notes/_index.md', title: 'Notes', links: [], tags: [], content: '' }, 'demo/notes/legacy': { slug: 'demo/notes/legacy', filePath: 'demo/notes/legacy.md', title: 'Existing garden note', links: [], tags: [], content: '' } };
  const sourceNames = ['Book', 'Letter', 'Movie', 'Sound', 'Web link'];
  for (const name of sourceNames) {
    const slug = 'demo/sources/nested/' + name.replace(' ', '-');
    index[slug] = { slug, filePath: slug + '.md', title: name, links: [], tags: [], content: '' };
  }
  await page.route(`${readerOrigin}/**`, route => {
    const slug = new URL(route.request().url()).pathname.slice(1);
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head>
    <script data-persist>${sourcePending};window.__canonicalQuartzReaderMetadata=true;(${installCanonicalQuartzReader.toString()})();</script>
    <style data-persist>@layer quartz { ${explorerCss} }
    body{font:14px system-ui;margin:0;background:#faf7ef;color:#13201b}.explorer{position:absolute;width:275px;top:30px;padding:12px}.center{margin-left:300px;margin-right:20px;padding-top:30px}.folder-container{display:flex;align-items:center;min-height:34px}.folder-outer{display:none}.folder-outer.open{display:block}.explorer a{color:inherit;text-decoration:none;display:flex;padding:6px}.explorer ul{list-style:none;padding-left:12px}button{border:0;background:transparent;cursor:pointer;color:inherit}.explorer-file-type{font-size:9px;margin-right:6px;color:#50615a}.explorer-flag-menu{display:none}.explorer-folder-action{padding:4px}.explorer-search{display:none}
    </style></head><body data-slug="${slug}"><div class="explorer" data-behavior="link" data-collapsed="open" data-savestate="true"><ul class="explorer-ul"></ul></div><main class="center"><h1>${index[slug]?.title ?? 'My garden'}</h1><p>Your notes and files in one place.</p><a class="markdown-open-source" href="#">Open document</a></main>
    <template id="template-folder"><li><div class="folder-container"><svg class="folder-icon" width="12" height="12"></svg><div class="folder-title-clip"><button class="folder-button"><span class="folder-title"></span></button></div></div><div class="folder-outer"><ul></ul></div></li></template><template id="template-file"><li><a></a></li></template>
    <script data-persist>window.fetchData=Promise.resolve(${JSON.stringify(index)});</script><script data-persist>${explorer.outputFiles[0].text}</script><script data-persist>${openSource}</script><script data-persist>${spa}</script></body></html>` });
  });
  t.after(async () => { await browser.close(); database.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await page.goto(hostOrigin);
  const frame = page.frameLocator('[data-quartz-reader]');
  await frame.getByRole('link', { name: 'Project brief.txt' }).waitFor();
  return { page, frame, store, scope, text, docx, errors };
}

test('the existing tree opens, edits and versions originals without replacing the garden shell', { timeout: 60000 }, async t => {
  const { page, frame, store, scope, text, errors } = await fixture(t);
  await frame.getByRole('link', { name: 'Project brief.txt' }).click();
  await page.getByText('Hello from the original.', { exact: false }).waitFor();
  assert.equal(await frame.getByRole('link', { name: 'Existing garden note' }).count(), 1);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('textbox', { name: 'Edit Project brief.txt' }).fill('Edited in the garden.\nStill here.\n');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).waitFor();
  await page.getByText('Unsaved changes', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(fs.readFileSync(store.content(scope, text.id).path, 'utf8'), 'Edited in the garden.\r\nStill here.\r\n');
  assert.equal(store.versions(scope, text.id).length, 2);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByLabel('File actions', { exact: true }).click();
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  await page.getByRole('textbox', { name: 'File name' }).fill('Renamed brief.txt');
  await page.getByRole('button', { name: 'Rename', exact: true }).last().click();
  await frame.getByRole('link', { name: 'Renamed brief.txt' }).waitFor();
  assert.equal(store.get(scope, text.id).name, 'Renamed brief.txt');
  fs.mkdirSync(path.join(root, 'artifacts/garden-files'), { recursive: true });
  await page.screenshot({ path: path.join(root, 'artifacts/garden-files/text-reader.png') });
  assert.deepEqual(errors, []);
});

test('imports keep both names, show tables and offer a useful unknown-file fallback', { timeout: 60000 }, async t => {
  const { page, frame, store, scope, errors } = await fixture(t);
  await frame.getByRole('button', { name: 'Add files to garden', exact: true }).click();
  const inputs = page.locator('input[type=file]');
  await inputs.first().setInputFiles([{ name: 'archive.weird', mimeType: 'application/octet-stream', buffer: Buffer.from([1,2,3]) }, { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
  await frame.getByRole('link', { name: 'archive (2).weird' }).waitFor();
  await frame.getByRole('link', { name: 'empty.txt' }).waitFor();
  assert.equal(store.list(scope).filter(entry => entry.name === 'archive.weird').length, 1);
  await frame.getByRole('link', { name: 'measurements.csv' }).click();
  await page.getByRole('cell', { name: 'A, B', exact: true }).waitFor();
  await frame.getByRole('link', { name: 'archive (2).weird' }).click();
  await page.getByText('No preview is available for this file type.').waitFor();
  await page.getByRole('link', { name: 'Download archive (2).weird', exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('a conflicting save keeps the draft visible and saves an independent copy', { timeout: 60000 }, async t => {
  const { page, frame, store, scope, text, errors } = await fixture(t);
  await frame.getByRole('link', { name: 'Project brief.txt' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Edit Project brief.txt' });
  await editor.fill('My unsaved draft.');
  await page.getByText('Unsaved changes', { exact: true }).waitFor();
  await page.evaluate(() => { const link = document.createElement('a'); link.id = 'workspace-navigation'; link.href = '/gardens/demo'; link.textContent = 'Back to workspace'; link.style.cssText='position:fixed;left:0;top:0;z-index:99'; document.body.append(link); });
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#workspace-navigation').click();
  assert.equal(await editor.inputValue(), 'My unsaved draft.');
  await page.locator('#workspace-navigation').evaluate(element => element.remove());
  store.save(scope, text.id, text.revision, await store.stage(Readable.from(['Edited in another window.'])));
  await page.evaluate(entry => window.dispatchEvent(new CustomEvent('sb:garden-file-updated', { detail: entry })), store.get(scope, text.id));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await editor.inputValue(), 'My unsaved draft.', 'A background update cannot replace the open draft');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Save a copy', exact: true }).waitFor();
  assert.equal(await editor.inputValue(), 'My unsaved draft.');
  await page.getByRole('button', { name: 'Save a copy', exact: true }).click();
  await frame.getByRole('link', { name: 'Project brief (2).txt' }).waitFor();
  const copy = store.list(scope).find(entry => entry.name === 'Project brief (2).txt');
  assert.equal(fs.readFileSync(store.content(scope, copy.id).path, 'utf8'), 'My unsaved draft.');
  assert.equal(fs.readFileSync(store.content(scope, text.id).path, 'utf8'), 'Edited in another window.');
  assert.ok(page.url().includes(copy.id));
  assert.deepEqual(errors, []);
});

test('the built Word editor opens a library file, reports unsaved changes and saves its real DOCX bytes', { timeout: 60000 }, async t => {
  const { page, frame, store, scope, docx, errors } = await fixture(t, { word: true });
  await frame.getByRole('link', { name: 'Letter.docx' }).click();
  const preview = page.frameLocator('iframe[title="Preview Letter.docx"]');
  await preview.getByText('Original Word document', { exact: false }).first().waitFor();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const wordFrame = page.frameLocator('iframe[title="Edit Letter.docx"]');
  const editor = wordFrame.locator('.tiptap[contenteditable=true]').first();
  await editor.waitFor();
  await editor.click(); await editor.press('Control+End'); await page.keyboard.insertText(' Word edit verified.');
  await page.getByText('Unsaved changes', { exact: true }).waitFor();
  const saved = page.waitForResponse(response => response.url().includes(`/${docx.id}/edit`) && response.request().method() === 'PUT');
  await editor.press('Control+s');
  assert.equal((await saved).status(), 200);
  await page.getByText('Unsaved changes', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(store.get(scope, docx.id).version, 2);
  const edited = new AdmZip(fs.readFileSync(store.content(scope, docx.id).path));
  assert.match(edited.readAsText('word/document.xml'), /Word edit verified/);
  const original = new AdmZip(fs.readFileSync(store.content(scope, docx.id, 1).path));
  assert.doesNotMatch(original.readAsText('word/document.xml'), /Word edit verified/);
  await page.screenshot({ path: path.join(root, 'artifacts/garden-files/word-editor.png') });
  await editor.press('Control+End'); await page.keyboard.insertText(' My conflict copy.');
  await page.getByText('Unsaved changes', { exact: true }).waitFor();
  const other = new AdmZip(fs.readFileSync(store.content(scope, docx.id).path));
  other.addFile('word/document.xml', Buffer.from(other.readAsText('word/document.xml').replace('Word edit verified.', 'Changed in another window.')));
  store.save(scope, docx.id, store.get(scope, docx.id).revision, await store.stage(Readable.from([other.toBuffer()])));
  await editor.press('Control+s');
  await page.getByRole('button', { name: 'Save a copy', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Save a copy', exact: true }).click();
  await frame.getByRole('link', { name: 'Letter (2).docx' }).waitFor();
  await page.frameLocator('iframe[title="Preview Letter (2).docx"]').getByText('My conflict copy.', { exact: false }).first().waitFor();
  assert.match(new AdmZip(fs.readFileSync(store.content(scope, docx.id).path)).readAsText('word/document.xml'), /Changed in another window/);
  assert.deepEqual(errors, []);
});

test('opening a folder clears the file link and accepts a drop into the reading pane', { timeout: 60000 }, async t => {
  const { page, frame, store, scope, errors } = await fixture(t);
  await frame.getByRole('link', { name: 'Project brief.txt' }).click();
  await page.getByText('Hello from the original.', { exact: false }).waitFor();
  await frame.locator('[data-garden-file-folder]').filter({ hasText: /^Notes$/ }).click();
  await page.getByRole('textbox', { name: 'Find files' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has('file'), false);
  await page.getByRole('textbox', { name: 'Find files' }).evaluate(element => {
    const transfer = new DataTransfer(); transfer.items.add(new File(['Dropped in the folder.'], 'Dropped.txt', { type: 'text/plain' }));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  });
  await page.getByRole('button', { name: 'Dropped.txt', exact: true }).waitFor();
  assert.ok(store.list(scope).some(file => file.path === 'notes/Dropped.txt'));
  assert.deepEqual(errors, []);
});

// Canonical recovery, iframe load, and the SPA router can all announce the page a file sits above.
const replayNavigation = frame => frame.locator('body').evaluate(async body => {
  for (const snapshot of [true, false, true]) {
    parent.postMessage({ type: 'second-brain:navigate', slug: body.dataset.slug, path: location.pathname, snapshot }, '*');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }
});

test('every Garden file viewer keeps its rendered document through navigation replays', { timeout: 150_000 }, async t => {
  const { page, frame, errors } = await fixture(t, { originals: true });
  const viewer = page.locator('[data-garden-file-viewer]');
  const checks = {
    'Project brief.txt': () => viewer.locator('pre').filter({ hasText: 'Hello from the original' }),
    'measurements.csv': () => viewer.getByRole('cell', { name: 'A, B', exact: true }),
    'archive.weird': () => viewer.getByRole('link', { name: 'Download archive.weird' }),
    'Book.md': () => viewer.getByRole('heading', { name: 'Sample chapter' }),
    'Config.json': () => viewer.locator('pre').filter({ hasText: '"original": true' }),
    'Book.html': () => viewer.frameLocator('iframe').getByRole('heading', { name: 'Sample chapter' }),
    'Letter.docx': () => viewer.frameLocator('iframe').getByText('Original Word document').first(),
    'Article.odt': () => viewer.getByText('Plain paragraph with', { exact: false }).first(),
    'Workbook.xlsx': () => viewer.locator('table td').first(),
    'Slides.pptx': () => viewer.frameLocator('iframe').locator('.pptx-slide').first(),
    'Bundle.zip': () => viewer.getByRole('cell', { name: 'sample.txt' }),
    'Book.png': () => viewer.locator('img'),
    'Sound.wav': () => viewer.locator('audio'),
    'Movie.webm': () => viewer.locator('video'),
    'Book.pdf': () => viewer.locator('.page[data-page-number="1"] canvas'),
    'Model.obj': () => viewer.getByText(/mm grid$/),
    'Book.affine': () => viewer.frameLocator('iframe').locator('affine-editor-container'),
  };
  for (const [name, content] of Object.entries(checks)) {
    await frame.getByRole('link', { name, exact: true }).click();
    await replayNavigation(frame);
    await expect(viewer, name).toHaveAttribute('aria-label', name);
    const rendered = content();
    await expect(rendered, name).toBeVisible({ timeout: 15000 });
    if (name.endsWith('.png')) await expect.poll(() => rendered.evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    if (/\.(wav|webm)$/.test(name)) await expect.poll(() => rendered.evaluate(media => media.readyState)).toBeGreaterThan(0);
    const original = await rendered.elementHandle();
    await replayNavigation(frame);
    assert.ok(await original.evaluate(node => node.isConnected && node.getBoundingClientRect().height > 0), name);
    await expect(frame.locator('.center'), name).toBeHidden();
  }
  assert.deepEqual(errors, []);
});

test('source notes resolve once and keep one pane through slow opens, raw view, and file handoffs', { timeout: 100_000 }, async t => {
  const { page, frame, errors, store, scope, docx, text } = await fixture(t, { originals: true });
  const files = store.list(scope);
  const originals = { Book: 'Book.pdf', Letter: 'Letter.docx', Sound: 'Sound.wav', Movie: 'Movie.webm' };
  const lookups = [];
  let release;
  await page.route('**/api/documents?*sourceNote=*', async route => {
    const slug = new URL(route.request().url()).searchParams.get('sourceNote').split('/').pop();
    lookups.push(slug);
    if (slug === 'Book' && !release) await new Promise(resolve => { release = resolve; });
    const sourceFile = originals[slug] ?? 'link.url';
    await route.fulfill({ json: { document: { type: 'source-document', slug, relPath: `sources/nested/${slug}.md`, title: slug, sourceFile,
      sourceType: '', sourcePdf: slug === 'Book' ? sourceFile : '', sourceMedia: ['Sound','Movie'].includes(slug) ? sourceFile : '' } } });
  });
  await page.route('**/word-file?*', route => route.fulfill({ json: { file: docx } }));
  await page.route(/\/(?:source-pdf\?|media\/)/, route => {
    const slug = route.request().url().includes('source-pdf?') ? 'Book' : new URL(route.request().url()).pathname.split('/').pop();
    const file = files.find(file => file.name === originals[slug]);
    return route.fulfill({ path: store.content(scope, file.id).path, contentType: file.mimeType });
  });
  const pane = page.locator('[data-garden-source-view]');
  await page.addInitScript(() => {
    if (parent === window) return;
    window.exposedSources = [];
    const sample = () => {
      const center = document.querySelector('.center'), slug = document.body?.dataset.slug;
      if (center && /\/sources\/nested\/(Book|Letter|Sound|Movie)$/.test(slug) &&
          !document.documentElement.classList.contains('sb-source-raw') && getComputedStyle(center).visibility === 'visible')
        window.exposedSources.push(slug);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.goto(hostOrigin + '/?note=sources/nested/Book');
  await expect(pane).toHaveAttribute('data-garden-source-view', 'pending');
  await replayNavigation(frame);
  const shell = await pane.elementHandle();
  await expect(frame.locator('.center')).toBeHidden();
  release();
  await expect(pane.locator('.page canvas').first()).toBeVisible();
  for (const [name, kind, selector] of [['Sound','audio','audio'], ['Movie','video','video'], ['Letter','word','iframe']]) {
    await frame.getByRole('link', { name, exact: true }).click();
    await expect(pane).toHaveAttribute('data-garden-source-view', kind);
    const content = pane.locator(selector);
    if (kind === 'word') await expect(pane.frameLocator('iframe').getByText('Original Word document').first()).toBeVisible();
    else await expect.poll(() => content.evaluate(media => media.readyState)).toBeGreaterThan(0);
    const element = await content.elementHandle();
    await replayNavigation(frame);
    assert.ok(await element.evaluate(node => node.isConnected), name);
    assert.ok(await shell.evaluate(node => node.isConnected), 'source switches retain the same pane');
  }
  await pane.getByRole('button', { name: 'Back to garden' }).click();
  await expect(frame.locator('.center')).toBeVisible();
  await frame.getByRole('link', { name: 'Open document' }).click();
  await expect(pane.locator('iframe')).toBeVisible();
  await frame.getByRole('link', { name: text.name }).click();
  await replayNavigation(frame);
  await expect(page.getByText('Hello from the original.', { exact: false })).toBeVisible();
  await expect(pane).toHaveCount(0);
  await frame.getByRole('link', { name: 'Web link', exact: true }).click();
  await expect(frame.locator('.center h1')).toHaveText('Web link');
  await expect(frame.locator('.center')).toBeVisible();
  await replayNavigation(frame);
  await frame.locator('body').evaluate(() => window.spaNavigate(new URL(location.href)));
  await expect(frame.locator('.center')).toBeVisible();
  assert.deepEqual(lookups, ['Book', 'Sound', 'Movie', 'Letter', 'Web-link']);
  assert.deepEqual(await frame.locator('body').evaluate(() => window.exposedSources), [], 'No raw article painted underneath an original');
  assert.deepEqual(errors, []);
});

test('a file link survives cold-start announcements and slow requests cannot replace a newer selection', { timeout: 60_000 }, async t => {
  const { page, frame, text, errors } = await fixture(t);
  const requested = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(`**/files/${text.id}`, async route => {
    requested.resolve();
    await release.promise;
    await route.fallback();
  });
  t.after(() => release.resolve());
  await page.goto(`${hostOrigin}/?fileGarden=demo&file=${text.id}`);
  await requested.promise;
  await replayNavigation(frame);
  assert.equal(new URL(page.url()).searchParams.get('file'), text.id);
  release.resolve();
  await expect(page.getByText('Hello from the original.', { exact: false })).toBeVisible();
  await replayNavigation(frame);
  const shell = await page.locator('[data-garden-file-viewer]').locator('..').elementHandle();
  const slow = Promise.withResolvers(), finish = Promise.withResolvers();
  await page.route('**/files/gf_*', async route => {
    if (route.request().url().endsWith(text.id)) return route.fallback();
    slow.resolve(route.request().url()); await finish.promise;
    await route.fallback();
  }, { times: 1 });
  t.after(() => finish.resolve());
  await frame.getByRole('link', { name: 'measurements.csv', exact: true }).click();
  const slowUrl = await slow.promise;
  await frame.getByRole('link', { name: 'archive.weird', exact: true }).click();
  await expect(page.getByText('No preview is available for this file type.')).toBeVisible();
  const completed = page.waitForResponse(slowUrl);
  finish.resolve(); await completed;
  await replayNavigation(frame);
  await expect(page.locator('[data-garden-file-viewer]')).toHaveAttribute('aria-label', 'archive.weird');
  assert.ok(await shell.evaluate(node => node.isConnected));
  assert.deepEqual(errors, []);
});
