import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { googleEntry, normalizeCloneResult, validateImageSearchRequest } from '../scripts/runtime-v2-image-search-worker.mjs';
import { markManagedPayloadReady } from '../scripts/runtime-v2-bulk-paths.mjs';
import { executeManagedSetup } from '../scripts/runtime-v2-managed-setup-executor.mjs';
import { imageResult } from '../src/lib/hermes/image-search-runtime-v2.ts';
import { prepareImageSearchPreview } from '../src/lib/hermes/image-search-preview.ts';

const request = { query: 'subject portrait', count: 5, safe: null, startIndex: 5 };
const item = index => ({ title: `Picture ${index}`, link: `https://93.184.216.34/${index}.jpg`, displayLink: 'example.com',
  image: { contextLink: `https://example.com/source/${index}`, dimensions: '320x240', thumbnail: { link: `https://93.184.216.34/thumb-${index}.jpg` } } });
const response = (items, summary = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ imageResults: { items, summary } }, null, 2) }] });

test('the Google search worker adopts a verified bulk install and falls back while a new copy is incomplete', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-image-search-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // This case starts without a bundled server. The developer's checkout
  // may already contain the compiled server and pnpm dependency links.
  const app = path.join(root, 'app');
  fs.mkdirSync(app);
  const data = path.join(root, 'data'), bulk = path.join(root, 'bulk');
  const relative = 'runtime-v2/toolchains/google-images';
  const env = { BREADBOARD_DATA_DIR: data, BREADBOARD_BULK_DATA_DIR: bulk };
  for (const storage of [data, bulk]) {
    const source = path.join(storage, relative, 'src');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'index.js'), 'export {};');
  }
  assert.equal(googleEntry(env, app).cwd, path.join(data, relative));
  markManagedPayloadReady(data, relative, env);
  assert.equal(googleEntry(env, app).cwd, path.join(bulk, relative));
  fs.unlinkSync(path.join(bulk, relative, 'src', 'index.js'));
  assert.equal(googleEntry(env, app).cwd, path.join(data, relative));
});

test('a fresh desktop profile can use the packaged Google server before any setup', async t => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-image-search-desktop-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-image-search-data-'));
  t.after(() => { for (const dir of [app, data]) fs.rmSync(dir, {recursive:true, force:true}); });
  const bundled = path.join(app, 'mcp-google-images-search');
  for (const relative of ['package.json', 'src/index.js', 'node_modules/@modelcontextprotocol/sdk/package.json',
    'node_modules/winston/package.json', 'node_modules/zod/package.json', 'BREADBOARD_SOURCE_COMMIT']) {
    const file = path.join(bundled, relative);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, relative === 'BREADBOARD_SOURCE_COMMIT' ? 'a'.repeat(40) : '{}');
  }
  const env = {BREADBOARD_DATA_DIR:data};
  assert.equal(googleEntry(env, app).entry, path.join(bundled, 'src/index.js'));
  for (const action of ['check', 'install']) {
    const result = await executeManagedSetup({protocolVersion:1, operation:'google-images', action}, {
      dataRoot:data, appRoot:app, env, signal:new AbortController().signal,
      spawnImpl() { throw new Error('Already shipped.'); },
    });
    assert.ok(result.ok);
  }
  assert.deepEqual(fs.readdirSync(data), []);
  // The packaged server must reject redirected dependencies, even if a
  // valid manifest happens to exist at the destination.
  const zod = path.join(bundled, 'node_modules/zod');
  const moved = path.join(app, 'other-zod');
  fs.renameSync(zod, moved);
  fs.symlinkSync(moved, zod, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => googleEntry(env, app), { code: 'setup_path_indirect' });
  fs.unlinkSync(zod);
  fs.renameSync(moved, zod);
  fs.unlinkSync(path.join(bundled, 'node_modules/zod/package.json'));
  assert.throws(() => googleEntry(env, app));
});

test('Google structured results accept JSON whitespace and accompanying text notes', () => {
  const upstream = response([item(1)]);
  upstream.content.unshift({ type: 'text', text: 'Image results follow.' });
  upstream.content.push({ type: 'text', text: 'End of results.' });
  const result = normalizeCloneResult(upstream, request);
  assert.equal(result.ok, true);
  assert.equal(result.data.query, request.query);
  assert.equal(result.data.display.items[0].page, item(1).image.contextLink);
  assert.equal(result.data.display.items[0].w, 320);
});

test('Google provider slots survive filtering, runtime validation and pixel preparation', async () => {
  const raw = normalizeCloneResult(response([null, item(1), false, item(2)], { pagination: { nextPageStartIndex: 10 } }), request);
  const decoded = imageResult(raw.data);
  assert.deepEqual(decoded.candidatePositions, [6, 8]);
  const pixels = await sharp({ create: { width: 160, height: 120, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const prepared = await prepareImageSearchPreview(decoded, 1, 5, { fetchImpl: async () => new Response(pixels) });
  assert.equal(prepared.nextPageStartIndex, 8);
  assert.equal(prepared.itemsReturned, 1);
  assert.equal(prepared.candidatePositions, undefined);
  assert.equal(prepared.display.items[0].image, item(1).link);
  assert.ok(prepared.screenshot);
});

test('Google thumbnail-only results can still reach visual inspection', () => {
  const thumbnailOnly = { ...item(1), link: '' };
  const result = normalizeCloneResult(response([thumbnailOnly]), request);
  assert.equal(result.ok, true);
  assert.equal(imageResult(result.data).display.items[0].image, thumbnailOnly.image.thumbnail.link);
});

test('Google worker errors and malformed/oversized responses cannot become successful searches', () => {
  for (const upstream of [
    { ...response([item(1)]), isError: true },
    { _meta: { error: { message: 'quota exceeded' } } },
    { content: [{ type: 'text', text: 'not JSON' }] },
    { content: [{ type: 'text', text: JSON.stringify({ imageResults: { items: {} } }) }] },
    { content: [{ type: 'text', text: 'x'.repeat(512 * 1024 + 1) }] },
  ]) {
    const result = normalizeCloneResult(upstream, request);
    assert.equal(result.ok, false);
    assert.ok(result.code.startsWith('image_search_'));
    assert.ok(result.message.length < 512);
  }
});

test('Google internal overfetch remains bounded independently of the five-image answer budget', () => {
  const canonical = { ...request, count: 10 };
  assert.equal(validateImageSearchRequest(canonical), canonical);
  assert.throws(() => validateImageSearchRequest({ ...canonical, count: 11 }));
  const result = normalizeCloneResult(response(Array.from({ length: 15 }, (_, i) => item(i))), canonical);
  assert.equal(result.data.itemsReturned, 10);
});

test('runtime refuses inconsistent display counts and forged provider positions', () => {
  const good = normalizeCloneResult(response([item(1), item(2)]), request).data;
  for (const changes of [
    { itemsReturned: 1 }, { display: { ...good.display, query: 'another query' } },
    ...[[6], [7, 6], [6, 6], [0, 6], [6, 101], ['6', '7']].map(candidatePositions => ({ candidatePositions })),
  ]) assert.throws(() => imageResult({ ...good, ...changes }));
  const legacy = { ...good }; delete legacy.candidatePositions;
  assert.equal(imageResult(legacy).itemsReturned, 2, 'older installed workers remain compatible');
});
