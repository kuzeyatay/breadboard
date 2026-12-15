// Files shared in a room: what the server will show of one, and what a person
// sees when they press its card.
//
// A room keeps every attachment as a plain stored file, so a picture or a PDF
// used to open as "This file is not text" with a download that saved under a
// meaningless name. The route now says what the bytes are and serves them for
// the popup to draw; the popup draws them; and in a room the cards sit on the
// left, under the author's name, like the rest of the message.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const root = path.basename(process.cwd()) === 'dashboard' ? process.cwd() : path.resolve('dashboard');
const require = createRequire(path.join(root, 'package.json'));
const esbuild = require('esbuild');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');
const { chromium } = require('playwright');

// A real 1x1 PNG, and the smallest things that start like a PDF and like a web page.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n%\u00e2\u00e3\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>');

test('the stored-file route shows what the bytes are, serves safe media inline, and downloads under the shared name', async t => {
  // Inside the project, so the bundled route still finds the packages it leaves external.
  fs.mkdirSync(path.join(root, 'node_modules/.cache'), { recursive: true });
  const scratch = fs.mkdtempSync(path.join(root, 'node_modules/.cache/stored-file-preview-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const blobs = { fil_png: ['bin', PNG], fil_pdf: ['bin', PDF], fil_html: ['bin', HTML], fil_txt: ['txt', Buffer.from('hello')] };
  const limit = 2 * 1024 * 1024;
  blobs.fil_long = ['txt', Buffer.alloc(limit + 400, 0x61)];
  blobs.fil_empty = ['txt', Buffer.alloc(0)];
  blobs.fil_large = ['bin', Buffer.concat([PDF, Buffer.alloc(limit)])];
  for (const [id, [, bytes]] of Object.entries(blobs)) fs.writeFileSync(path.join(scratch, id), bytes);
  const stubs = {
    auth: 'export async function requireUserId() { return 1; }',
    blobs: `export class StoredFileBlobError extends Error {}
      export function removeStoredFileBlob() {}
      export function writeStoredFileBlob() {}
      export function findStoredFileBlob({ blobId }) { const all = ${JSON.stringify(Object.fromEntries(Object.entries(blobs).map(([id, [format, bytes]]) => [id, { format, byteSize: bytes.length }])))};
      return all[blobId] ? { blobId, path: ${JSON.stringify(scratch.replaceAll('\\', '/'))} + '/' + blobId, ...all[blobId] } : null; }`,
    fsx: `import fs from 'node:fs';
      export const externalRuntimeFilesystem = {
        ...fs,
        readFileSync() { throw Error('A preview read the entire file'); },
        readSync(fd, target, offset, length, position) {
          if (position + length > ${limit}) throw Error('Read beyond the text preview');
          return fs.readSync(fd, target, offset, Math.min(8192, length), position);
        },
      };`,
    helpers: 'export class ApiError extends Error {} export function apiErrorResponse(error) { return Response.json({ message: String(error?.message ?? error) }, { status: 500 }); }',
    opened: `export const STORE_ONLY_HEADER = 'x-store-only';
      export function shareFreshUpload() {}
      export function sweepUnreferencedStoredFileBlobs() {}
      export function markWebPdfBlob() {}
      export function sweepOpenedFiles() {}
      export function isMarkedWebBlob(blob) { return blob.blobId === 'fil_png'; }
      export function touchWebPdfBlob() {}`,
  };
  const outfile = path.join(scratch, 'route.cjs');
  await esbuild.build({
    absWorkingDir: root, stdin: { resolveDir: root, contents: `
      export { GET } from './src/app/api/chat-attachments/files/[blobId]/view/route.ts';
      export { GET as openedImage } from './src/app/api/chat-attachments/files/route.ts';
    ` },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', outfile, logLevel: 'silent',
    plugins: [{ name: 'stubs', setup(build) {
      build.onResolve({ filter: /\/(storage\/service|stored-file-uploads|document-blob-store|opened-files)\.ts$/ }, () => ({ path: 'opened', namespace: 'stub' }));
      for (const [filter, key] of [[/server-auth$/, 'auth'], [/stored-file-blob-store(\.ts)?$/, 'blobs'], [/external-runtime-filesystem$/, 'fsx'], [/hermes\/route-helpers(\.ts)?$/, 'helpers']]) {
        build.onResolve({ filter }, () => ({ path: key, namespace: 'stub' }));
      }
      build.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'ts', resolveDir: root }));
    } }],
  });
  const route = require(outfile);
  const get = (blobId, query = '', init) => route.GET(new Request(`http://app.test/api/chat-attachments/files/${blobId}/view${query}`, init), { params: Promise.resolve({ blobId }) });

  // What a file is comes from its bytes: these three were all stored as plain bytes.
  assert.deepEqual(await (await get('fil_png')).json(), { format: 'bin', textual: false, sizeBytes: PNG.length, media: 'image' });
  assert.equal((await (await get('fil_pdf')).json()).media, 'pdf');
  assert.equal((await (await get('fil_html')).json()).media, null, 'a page is never something to show');
  assert.equal((await (await get('fil_txt')).json()).text, 'hello', 'text still reads as text');
  const long = await (await get('fil_long')).json();
  assert.equal(long.truncated, true);
  assert.equal(long.sizeBytes, limit + 400);
  assert.equal(long.text, 'a'.repeat(limit));
  assert.equal((await (await get('fil_empty')).json()).text, '');

  // A picture and a PDF are served under their own type, sandboxed; a page is refused.
  const picture = await get('fil_png', '?inline=1');
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.equal(picture.headers.get('content-disposition'), 'inline');
  assert.match(picture.headers.get('content-security-policy'), /sandbox/);
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG);
  const pdf = await get('fil_pdf', '?inline=1');
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), PDF);
  const range = { headers: { range: 'bytes=2-6' } };
  const image = (id, name) => route.openedImage(new Request(`http://app.test/api/chat-attachments/files?blobId=${id}&name=${name}`, range));
  assert.equal((await image('fil_html', 'page.png')).status, 404, 'unmarked files stay private');
  assert.equal((await image('fil_png', 'page.html')).status, 404, 'invalid image names remain refused');
  const opened = await image('fil_png', 'page.png');
  assert.equal(opened.status, 206);
  assert.equal(opened.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await opened.arrayBuffer()), PNG.subarray(2, 7));
  for (const query of ['?inline=1', '?download=1']) {
    const part = await get('fil_pdf', query, range);
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 2-6/${PDF.length}`);
    assert.equal(part.headers.get('content-length'), '5');
    assert.equal(part.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), PDF.subarray(2, 7));
    const invalid = await get('fil_pdf', query, { headers: { range: 'bytes=10000-' } });
    assert.equal(invalid.status, 416);
    const large = await get('fil_large', query);
    const reader = large.body.getReader();
    const first = await reader.read();
    assert(first.value.byteLength > 0 && first.value.byteLength < limit);
    await reader.cancel();
  }
  assert.equal((await get('fil_html', '?inline=1', range)).status, 415);
  assert.equal((await get('fil_html', '?inline=1')).status, 415, 'nothing that could run is served inline');
  assert.equal((await get('fil_txt', '?inline=1')).status, 415);

  // A download is saved under the name the file was shared with, not under its storage id.
  const named = await get('fil_png', `?download=1&name=${encodeURIComponent('imaglab.png')}`);
  assert.equal(named.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await named.arrayBuffer()), PNG);
  assert.match(named.headers.get('content-disposition'), /^attachment; filename="imaglab\.png"; filename\*=UTF-8''imaglab\.png$/);
  const odd = await get('fil_png', `?download=1&name=${encodeURIComponent('../ö "q".png')}`);
  await odd.body.cancel();
  assert.equal(odd.headers.get('content-disposition'), `attachment; filename=".. _  q .png"; filename*=UTF-8''..%20%C3%B6%20%20q%20.png`, 'slashes and quotes cannot escape the name; other letters survive');
  const fallback = await get('fil_png', '?download=1');
  assert.match(fallback.headers.get('content-disposition'), /filename="fil_png\.bin"/, 'without a name it falls back to the id');
  await fallback.body.cancel();
  assert.equal((await get('fil_missing')).status, 404);
});

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import ChatMessageAttachments from './src/app/components/chat-message-attachments';
  const files = [
    { type: 'file', name: 'imaglab.png', blobId: 'fil_png', format: 'bin', sizeBytes: 70 },
    { type: 'file', name: 'waiting.pdf', sizeBytes: 9 },
  ];
  window.requested = [];
  createRoot(document.getElementById('room')).render(
    <ChatMessageAttachments attachments={files} align="start" onRequestFile={name => window.requested.push(name)} />);
  createRoot(document.getElementById('chat')).render(<ChatMessageAttachments attachments={files.slice(0, 1)} />);
  window.ready = true;
`;

test('in a room a shared picture opens in the popup, its card sits on the left, and one that has not arrived can be pressed', { timeout: 90_000 }, async t => {
  const bundle = await esbuild.build({
    stdin: { resolveDir: root, loader: 'tsx', contents: fixture },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', outfile: 'app.js',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    loader: { '.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty' },
    plugins: [{ name: 'fixture', setup(builder) {
      builder.onResolve({ filter: /^(next\/dynamic|next\/navigation)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: modulePath }) => ({ loader: 'tsx', resolveDir: root,
        contents: modulePath === 'next/navigation'
          ? 'export const useRouter = () => ({ push() {}, replace() {}, refresh() {} }); export const usePathname = () => "/"; export const useSearchParams = () => new URLSearchParams();'
          : 'export default function dynamic() { return () => null; }' }));
    } }],
  });
  const cssPath = path.join(root, 'src/app/globals.css');
  const cssInput = fs.readFileSync(cssPath, 'utf8').replace(
    '@source "../**/*.{js,mjs,cjs,ts,tsx,jsx,mdx}";',
    ['chat-message-attachments.tsx', 'attachment-preview-dialog.tsx', 'document-attachment-card.tsx'].map(file => '@source "./components/' + file + '";').join('\n'),
  );
  const css = (await postcss([tailwind({ base: root })]).process(cssInput, { from: cssPath })).css;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/app.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); return res.end(bundle.outputFiles.find(file => file.path.endsWith('.js')).text); }
    if (url.pathname === '/api/chat-attachments/files/fil_png/view') {
      if (url.searchParams.get('inline') === '1') { res.setHeader('Content-Type', 'image/png'); return res.end(PNG); }
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ format: 'bin', textual: false, sizeBytes: PNG.length, media: 'image' }));
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html data-theme="light"><style>${css} body { margin: 0; background: var(--paper-bg); } .lane { width: 700px; margin: 24px; }</style>
      <div class="lane" id="room"></div><div class="lane" id="chat"></div><script src="/app.js"></script></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10_000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => window.ready);

  // The same card, against the left edge in a room and against the right edge in a private chat.
  const edges = await page.evaluate(() => Object.fromEntries(['room', 'chat'].map(id => {
    const lane = document.getElementById(id).getBoundingClientRect();
    const card = document.querySelector(`#${id} [data-testid="message-document-card"]`).getBoundingClientRect();
    return [id, { left: Math.round(card.left - lane.left), right: Math.round(lane.right - card.right) }];
  })));
  assert.equal(edges.room.left, 0, 'room files start at the left, under the author');
  assert.ok(edges.room.right > 100, 'and leave the right side free');
  assert.equal(edges.chat.right, 0, "a private chat still keeps the sender's files on the right");

  // A file whose bytes have not arrived is a button that asks for it, not a dead label.
  await page.locator('#room').getByRole('button', { name: /waiting\.pdf/ }).click();
  assert.deepEqual(await page.evaluate(() => window.requested), ['waiting.pdf']);

  // The picture opens as a picture.
  await page.locator('#room').getByRole('button', { name: 'Open imaglab.png preview' }).click();
  const image = page.locator('[data-testid="attachment-image-preview"] img');
  await image.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="attachment-image-preview"] img')?.naturalWidth === 1);
  assert.equal(await page.getByText('so it has no preview here').count(), 0);
  const download = page.locator('a[download]').first();
  assert.match(await download.getAttribute('href'), /download=1&name=imaglab\.png$/, 'and downloads under its own name');
  // Pressing Download says where the file went: the desktop app saves it with nothing else on screen.
  assert.equal(await page.locator('[data-testid="attachment-download-note"]').count(), 0);
  await page.evaluate(() => document.querySelector('a[download]').addEventListener('click', event => event.preventDefault()));
  await download.click();
  assert.equal(await page.locator('[data-testid="attachment-download-note"]').innerText(), 'Saved to your Downloads folder as imaglab.png');
  if (process.env.STORED_FILE_SCREENSHOT) await page.screenshot({ path: process.env.STORED_FILE_SCREENSHOT });
  assert.deepEqual(errors, []);
});
