const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { BrowserTerminalBridge } = require('../../dist/main/browser-terminal.js');
const { browserSourceDestination, fetchBrowserSource } = require('../../dist/main/browser-source-download.js');
const [dir] = process.argv.slice(2);
app.setPath('userData', path.join(dir, 'profile'));
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const staging = path.join(dir, 'browser-imports');
  fs.mkdirSync(staging);
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = staging;
  const { readBrowserTerminal, withBrowserTerminalSource, browserTerminalPrompt } = require(path.join(dir, 'transport.cjs'));
  const pdf = Buffer.from('%PDF-1.4\noriginal authenticated lab bytes\n%%EOF');
  const largePdf = Buffer.alloc(2 * 1024 * 1024 + 137, 65);
  largePdf.write('%PDF-1.4\n');
  const videoChunk = Buffer.alloc(1024 * 1024, 17);
  const videoSize = 65 * videoChunk.length;
  const expected = createHash('sha256');
  for (let i = 0; i < 65; i++) expected.update(videoChunk);
  const videoHash = expected.digest('hex');
  let slowStarted;
  let slowReady;
  const prepareSlow = () => { slowReady = new Promise(resolve => { slowStarted = resolve; }); };
  prepareSlow();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/courses/42/modules/items/780702') {
      res.writeHead(302, { location: '/courses/42/files/7?module_item_id=780702' }); res.end(); return;
    }
    if (url.pathname === '/courses/42/files/7' || url.pathname === '/files/8/preview') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Lab preview</title><a href="/courses/42/files/7/download">Download lab</a>'); return;
    }
    if (url.pathname === '/files/8/download') {
      assert.equal(url.searchParams.get('verifier'), 'fixture-verifier');
      assert.equal(url.searchParams.has('wrap'), false);
      assert.equal(url.searchParams.has('preview'), false);
      res.writeHead(302, { location: '/private-file' }); res.end(); return;
    }
    if (url.pathname === '/courses/42/files/7/download') {
      if (!req.headers.cookie?.includes('fixture_session=signed-in')) { res.writeHead(401); res.end(); return; }
      res.writeHead(302, { location: '/private-file' }); res.end(); return;
    }
    if (req.url === '/private-file') {
      if (!req.headers.cookie?.includes('fixture_session=signed-in')) { res.writeHead(401); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': "attachment; filename*=UTF-8''5ECE0_LAB.pdf" });
      res.end(pdf); return;
    }
    if (req.url === '/complete-large.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(largePdf); return;
    }
    if (req.url === '/fake.pdf') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end('<!doctype html><html>Sign in</html>'); return;
    }
    if (req.url === '/wrong.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' }); res.end('This is not a PDF'); return;
    }
    if (req.url === '/empty.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(); return;
    }
    if (req.url === '/declared.m4v' || req.url === '/chunked.m4v') {
      if (!req.headers.cookie?.includes('fixture_session=signed-in')) { res.writeHead(401); res.end(); return; }
      if (req.url === '/declared.m4v') res.setHeader('content-length', videoSize);
      res.writeHead(200, { 'content-type': 'video/mp4' });
      let count = 0;
      const write = () => {
        while (!res.destroyed && count++ < 65) { if (!res.write(videoChunk)) { res.once('drain', write); return; } }
        if (!res.destroyed) res.end();
      };
      write(); return;
    }
    if (req.url === '/slow.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' }); res.write('%PDF-1.4\n');
      slowStarted(); return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'fixture_session=signed-in; HttpOnly; SameSite=Lax; Path=/' });
    res.end('<!doctype html><title>Course</title><body><a class="instructure_file_link" href="/courses/42/files/7?wrap=1">Reader</a></body>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const window = new BrowserWindow({ show: false, webPreferences: { partition: 'browser-source-fixture', sandbox: true } });
  const page = window.webContents;
  const bridge = new BrowserTerminalBridge();
  await page.loadURL(origin + '/course');
  const access = await bridge.grant(() => page.isDestroyed() ? null : page);
  const download = (url, consume = assert.fail) => withBrowserTerminalSource(access, url, () => videoSize, consume);
  try {
    const snapshot = await readBrowserTerminal(access);
    const link = snapshot.links.find(link => link.text === 'Reader');
    assert.equal(link.downloadUrl, origin + '/courses/42/files/7/download');
    assert.match(await browserTerminalPrompt(access), /useBrowserSession=true/);
    assert.equal((await fetch(link.downloadUrl)).status, 401, 'ordinary fetch cannot see Chromium cookies');
    const checkOriginal = async file => {
      assert.equal(file.name, '5ECE0_LAB.pdf');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
    };
    await download(link.downloadUrl, checkOriginal);
    // Canvas module links redirect to an HTML file preview, not the PDF itself.
    for (const source of ['/courses/42/modules/items/780702', '/files/8/preview?wrap=1&preview=1&verifier=fixture-verifier']) {
      await download(origin + source, checkOriginal);
      assert.equal(page.getURL(), origin + '/course', 'import must not navigate the source tab');
    }
    await download(origin + '/complete-large.pdf', async file => {
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), largePdf);
    });
    for (const name of ['declared.m4v', 'chunked.m4v']) {
      await download(origin + '/' + name, async file => {
        assert.equal(file.name, name);
        assert.equal(file.size, videoSize);
        const hash = createHash('sha256');
        for await (const chunk of file.stream()) hash.update(chunk);
        assert.equal(hash.digest('hex'), videoHash);
      });
    }
    assert.ok(!JSON.stringify(snapshot).includes('fixture_session'));
    await assert.rejects(download(origin + '/course'), /page instead of a file/);
    await assert.rejects(download(origin + '/fake.pdf'), /login or preview/);
    await assert.rejects(download(origin + '/wrong.pdf'), /not a PDF/);
    await assert.rejects(download(origin + '/empty.pdf'), /empty|interrupted/);
    await assert.rejects(withBrowserTerminalSource(access, link.downloadUrl, () => pdf.length - 1, assert.fail), /Garden upload limit/);
    await assert.rejects(download(link.downloadUrl, async () => { throw new Error('Queue full'); }), /Queue full/);
    await assert.rejects(download('https://example.com/other.pdf'), /linked browser page's site/);
    const forged = await fetch(`http://127.0.0.1:${access.port}/browser-terminal`, {
      method: 'POST', headers: { Authorization: `Bearer ${access.token}`, Origin: origin }, body: JSON.stringify({ action: 'download', url: link.downloadUrl }),
    });
    assert.equal(forged.status, 403);
    for (const unsafe of ['file:///tmp/file', 'https://127.0.0.1/file', 'https://[::1]/file', 'https://10.0.0.1/file', 'http://example.com/file']) {
      await assert.rejects(browserSourceDestination(unsafe, origin, true));
    }
    // CDN handoff carries a signed URL, never the source site's credentials.
    const requests = [];
    const response = await fetchBrowserSource(page.session, origin, link.downloadUrl, new AbortController().signal, () => {}, async (url, credentials) => {
      requests.push([url, credentials]);
      return requests.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://203.0.113.9/file.pdf?signature=test' } })
        : new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
    });
    await response.response.body.cancel();
    assert.deepEqual(requests.map(request => request[1]), ['include', 'omit']);
    // A login page at /download must fail once, rather than loop or become a file.
    const previewRequests = [];
    await assert.rejects(fetchBrowserSource(page.session, origin, origin + '/courses/42/files/9',
      new AbortController().signal, () => {}, async url => {
        previewRequests.push(url);
        return new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } });
      }), /page instead of a file/);
    assert.deepEqual(previewRequests, [origin + '/courses/42/files/9', origin + '/courses/42/files/9/download']);
    // Only same-site HTML previews qualify, never JSON or a CDN's preview page.
    for (const external of [false, true]) {
      const rejectedRequests = [];
      await assert.rejects(fetchBrowserSource(page.session, origin, origin + '/files/9',
        new AbortController().signal, () => {}, async url => {
          rejectedRequests.push(url);
          return external && rejectedRequests.length === 1
            ? new Response(null, { status: 302, headers: { location: 'https://203.0.113.9/files/9' } })
            : new Response('{}', { headers: { 'content-type': external ? 'text/html' : 'application/json' } });
        }), /page instead of a file/);
      assert.equal(rejectedRequests.length, external ? 2 : 1);
    }
    const interrupted = assert.rejects(download(origin + '/slow.pdf'), /interrupted|changed|abort/i);
    await slowReady;
    await page.loadURL(origin + '/elsewhere');
    await interrupted;
    prepareSlow();
    const revoked = assert.rejects(download(origin + '/slow.pdf'), /interrupted|abort/i);
    await slowReady;
    bridge.revoke(access);
    await revoked;
    await assert.rejects(download(link.downloadUrl), /expired/);
    assert.deepEqual(fs.readdirSync(staging), [], 'success, rejection and cancellation must remove staged files');
  } finally {
    window.destroy();
    await bridge.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  fs.writeFileSync(path.join(dir, 'passed.json'), JSON.stringify({ passed: true }));
  console.log('Authenticated browser imports passed for PDFs, large videos, redirects, navigation and revocation.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
