import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeDocumentBlob, shareUploadWithLocalOriginal, removeDocumentBlob } from '../src/lib/conversations/document-blob-store.ts';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-local-link-'));
  const data = path.join(base, 'data'), home = path.join(base, 'Downloads');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(home);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const upload = async (bytes) => writeDocumentBlob({ userId: 1, format: 'pdf', root: data,
    body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); } }) });
  return { base, data, home, upload };
}
const ino = file => fs.statSync(file, { bigint: true }).ino;

test('an upload of a file on this drive becomes a second name for it, surviving a move and a delete', async t => {
  const f = fixture(t), bytes = Buffer.from('%PDF-1.7 exam paper '.repeat(5000));
  const original = path.join(f.home, 'exam.pdf'); fs.writeFileSync(original, bytes);
  const stored = await f.upload(bytes);
  assert.notEqual(ino(stored.path), ino(original));
  assert.equal(await shareUploadWithLocalOriginal({ stored, sha256: stored.sha256, localPath: original, root: f.data, homeRoot: f.base }), bytes.length);
  assert.equal(ino(stored.path), ino(original), 'one file, two names');
  assert.deepEqual(fs.readdirSync(path.dirname(stored.path)).filter(name => name.endsWith('.link')), []);
  const moved = path.join(f.home, 'renamed', 'exam-final.pdf');
  fs.mkdirSync(path.dirname(moved)); fs.renameSync(original, moved);
  assert.deepEqual(fs.readFileSync(stored.path), bytes);
  fs.unlinkSync(moved);
  assert.deepEqual(fs.readFileSync(stored.path), bytes, 'deleting the user copy leaves the upload intact');
});

test('removing the upload removes only Breadboard\'s name', async t => {
  const f = fixture(t), bytes = Buffer.from('notes '.repeat(4000));
  const original = path.join(f.home, 'notes.pdf'); fs.writeFileSync(original, bytes);
  const stored = await f.upload(bytes);
  await shareUploadWithLocalOriginal({ stored, sha256: stored.sha256, localPath: original, root: f.data, homeRoot: f.base });
  assert.equal(removeDocumentBlob({ userId: 1, blobId: stored.blobId, root: f.data }), true);
  assert.deepEqual(fs.readFileSync(original), bytes);
});

test('a different, missing, linked or Breadboard-internal file keeps the ordinary copy', async t => {
  const f = fixture(t), bytes = Buffer.from('original bytes '.repeat(3000));
  const stored = await f.upload(bytes);
  const different = path.join(f.home, 'different.pdf'); fs.writeFileSync(different, Buffer.from('other bytes!!! '.repeat(3000)));
  const share = localPath => shareUploadWithLocalOriginal({ stored, sha256: stored.sha256, localPath, root: f.data, homeRoot: f.base });
  assert.equal(await share(different), 0);
  assert.equal(await share(path.join(f.home, 'missing.pdf')), 0);
  assert.equal(await share('relative/path.pdf'), 0);
  const inside = path.join(f.data, 'elsewhere.pdf'); fs.writeFileSync(inside, bytes);
  assert.equal(await share(inside), 0);
  const dotted = path.join(f.data, '..notes.pdf'); fs.writeFileSync(dotted, bytes);
  assert.equal(await share(dotted), 0, 'a name starting with dots is still inside the data folder');
  const outsideHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-outside-home-'));
  t.after(() => fs.rmSync(outsideHome, { recursive: true, force: true }));
  const foreign = path.join(outsideHome, 'foreign.pdf'); fs.writeFileSync(foreign, bytes);
  assert.equal(await share(foreign), 0, 'only files under the user folder are linked');
  const target = path.join(f.home, 'real.pdf'); fs.writeFileSync(target, bytes);
  const symlink = path.join(f.home, 'link.pdf');
  try { fs.symlinkSync(target, symlink, 'file'); assert.equal(await share(symlink), 0); } catch (error) { if (error.code !== 'EPERM') throw error; }
  assert.deepEqual(fs.readFileSync(stored.path), bytes);
  assert.equal(fs.statSync(stored.path, { bigint: true }).nlink, 1n);
});
