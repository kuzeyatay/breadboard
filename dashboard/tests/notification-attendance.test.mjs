import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright-core';

test('Windows activity suppresses the extra phone copy without reading the chat', async t => {
  const bundle = await esbuild.build({
    stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)), contents: `
      import { subscribeNotificationViews, isNotificationPageActive } from './src/lib/notification-view-presence';
      window.unsubscribe = subscribeNotificationViews(() => {});
      window.pageActive = isNotificationPageActive;
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser',
  });
  const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(file => fs.existsSync(file));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
  await page.goto('http://127.0.0.1:12345/');
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => now;
    window.advance = ms => { now += ms; window.tick(); };
    const interval = window.setInterval;
    window.setInterval = (fn, ms) => {
      if (ms !== 4000) return interval(fn, ms);
      window.tick = fn;
      return 0;
    };
    window.posts = [];
    window.fetch = async (url, init) => {
      window.posts.push([url, init.method, JSON.parse(init.body)]);
      return new Response('{}');
    };
    const background = { notificationPageVisible: false, windowAttended: false, windowFocused: false };
    window.breadboardDesktop = {
      getTabsState: async () => background,
      onTabsState: callback => {
        window.windowsActive = active => callback({ ...background, desktopNotificationsActive: active });
        return () => {};
      },
    };
  });
  const script = { content: bundle.outputFiles[0].text };
  await page.addScriptTag(script);
  const ping = ['/api/chat-notifications', 'POST', { attended: true }];
  assert.deepEqual(await page.evaluate(() => { window.advance(8000); return window.posts; }), []);
  assert.deepEqual(await page.evaluate(() => {
    window.windowsActive(true);
    window.advance(4000);
    return [window.pageActive(), window.posts];
  }), [false, [ping]]);
  assert.deepEqual(await page.evaluate(() => {
    window.advance(4000);
    window.windowsActive(false);
    window.advance(20000);
    window.unsubscribe();
    return window.posts;
  }), [ping, ping]);

  // Ordinary browser tabs need recent, genuine input. An open page is insufficient.
  await page.evaluate(() => { delete window.breadboardDesktop; window.posts = []; });
  await page.addScriptTag(script);
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown'));
    window.advance(8000);
  });
  assert.deepEqual(await page.evaluate(() => window.posts), []);
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await page.evaluate(() => {
    window.advance(90000);
    window.unsubscribe();
    return window.posts;
  }), [ping]);
});

test('one synchronous inbox pass reads each view lease once and the next pass sees changes', async t => {
  const bundle = await esbuild.build({
    stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)), contents: `
      import {createChatNotificationViewCheck, isChatNotificationRecordViewed} from './src/lib/chat-notification-inbox';
      import {readNotificationViewTargets, isNotificationPageActive} from './src/lib/notification-view-presence';
      window.views = {createChatNotificationViewCheck, isChatNotificationRecordViewed, readNotificationViewTargets, isNotificationPageActive};
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser',
  });
  const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(file => fs.existsSync(file));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
  await page.goto('http://127.0.0.1:12345/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const result = await page.evaluate(() => {
    const {createChatNotificationViewCheck, isChatNotificationRecordViewed, readNotificationViewTargets, isNotificationPageActive} = window.views;
    const prefix = 'breadboard:notification-view:v1:';
    const terminal = id => ({ surface: 'dashboard_terminal', chatId: 'conv_' + id });
    const now = Date.now();
    Date.now = () => now;
    const store = (id, targets, inlineSelectionIds = [], expiresAt = now + 15000) =>
      localStorage.setItem(prefix + id, JSON.stringify({ targets, inlineSelectionIds, expiresAt }));
    const first = { surface: 'garden_chat', chatId: '1', gardenSlug: 'signals', conversationId: 'conv_1',
      observeMessages: true, visibleMessageKeys: ['message:1', 'approval:a', 'question:q'] };
    store(1, [first], ['shown']);
    for (let i = 2; i <= 8; i++) store(i, [terminal(i)]);
    store(9, [terminal(9)], ['expired'], now);
    store(10, [terminal(10)], ['future'], now + 15001);
    localStorage.setItem(prefix + 'broken', '{');
    for (let i = 0; i < 40; i++) localStorage.setItem('unrelated-' + i, 'x');
    const records = Array.from({ length: 100 }, (_, i) => ({ id: 'msg_' + i, target: terminal(i) }));
    records[9].inlineSelectionId = 'expired';
    records[10].inlineSelectionId = 'future';
    records[11].inlineSelectionId = 'shown';
    records[12].target = first;
    records[13].target = terminal(1);
    records[13].approval = { requestId: 'a' };
    records[14].target = terminal(1);
    records[14].clarification = { requestId: 'q' };
    const active = isNotificationPageActive();
    const counts = [readNotificationViewTargets().length, readNotificationViewTargets().length];
    let reads = 0, keys = 0;
    const get = Storage.prototype.getItem, key = Storage.prototype.key;
    Storage.prototype.getItem = function(name) { reads++; return get.call(this, name); };
    Storage.prototype.key = function(i) { keys++; return key.call(this, i); };
    const scan = predicate => {
      reads = keys = 0;
      const ids = records.filter(predicate).map(r => r.id);
      return { ids, reads, keys };
    };
    const empty = createChatNotificationViewCheck();
    const idle = { reads, keys };
    const batched = scan(empty);
    const ordinary = scan(isChatNotificationRecordViewed);
    // Measure without the counters. Timing is diagnostic only. Alternate
    // order and create a fresh view for each batch, as the UI does.
    Storage.prototype.getItem = get;
    Storage.prototype.key = key;
    const times = { single: [], batch: [] };
    for (let i = 0; i < 22; i++) {
      for (const mode of i % 2 ? ['single', 'batch'] : ['batch', 'single']) {
        const start = performance.now();
        const selected = records.filter(mode === 'batch' ? createChatNotificationViewCheck() : isChatNotificationRecordViewed);
        const elapsed = performance.now() - start;
        if (selected.length !== batched.ids.length) throw Error('Inconsistent view result');
        if (i >= 2) times[mode].push(elapsed);
      }
    }
    localStorage.removeItem(prefix + 1);
    const afterRemoval = scan(createChatNotificationViewCheck());
    store(1, [terminal(0)]);
    const afterUpdate = scan(createChatNotificationViewCheck());
    store(1, [{ ...first, visibleMessageKeys: 'message:1' }]);
    const invalidKeys = scan(createChatNotificationViewCheck());
    Storage.prototype.getItem = function() { throw new DOMException('Unavailable', 'SecurityError'); };
    const unavailable = scan(createChatNotificationViewCheck());
    return { active, counts, idle, batched, ordinary, times, afterRemoval, afterUpdate, invalidKeys, unavailable };
  });
  for (const [mode, times] of Object.entries(result.times)) {
    times.sort((a, b) => a - b);
    t.diagnostic(mode + ' over 20 lists of 100 records, median ' + times[9].toFixed(2) + ' ms, p95 ' + times[18].toFixed(2) + ' ms');
  }
  assert.equal(result.active, true);
  assert.deepEqual(result.counts, [8, 8]);
  assert.deepEqual(result.idle, { reads: 0, keys: 0 });
  const messages = numbers => numbers.map(n => 'msg_' + n);
  assert.deepEqual(result.batched.ids, messages([1, 2, 3, 4, 5, 6, 7, 8, 11, 13, 14]));
  assert.deepEqual(result.ordinary.ids, result.batched.ids);
  assert.equal(result.batched.reads, 11);
  assert.equal(result.batched.keys, 51);
  assert.equal(result.ordinary.reads, 1100);
  assert.equal(result.ordinary.keys, 5100);
  assert.deepEqual(result.afterRemoval.ids, messages([2, 3, 4, 5, 6, 7, 8]));
  assert.deepEqual(result.afterUpdate.ids, messages([0, 2, 3, 4, 5, 6, 7, 8]));
  assert.deepEqual(result.invalidKeys.ids, result.afterRemoval.ids);
  assert.deepEqual(result.unavailable.ids, []);
});
