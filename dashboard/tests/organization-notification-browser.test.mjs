// Organization notices on screen: the real corner-notice component, fed the
// records the server builds from a real room store, in a real browser.
//
// The unit tests say what a notice contains. This says a person sees it: that
// a message from a colleague, a crumb and an invitation each draw a card, that
// the card quotes what was written and offers to open it, that it does not
// offer the assistant's reply box, and that it goes away when it is closed or
// when the page says the room is already on screen.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';

import { ensureBuzzSchema } from '../src/lib/buzz/schema.ts';
import { addMember, createRoom, postMessage } from '../src/lib/buzz/store.ts';
import { listPendingOrganizationNotifications } from '../src/lib/chat-notifications/organizations.ts';

const root = path.basename(process.cwd()) === 'dashboard' ? process.cwd() : path.resolve('dashboard');
const require = createRequire(path.join(root, 'package.json'));
const esbuild = require('esbuild');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');
const { chromium } = require('playwright');

/** What the server would answer for an account with a message, a crumb and an invitation waiting. */
function waitingNotices() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);
    INSERT INTO users VALUES (1, 'kuzey'), (2, 'efe');
    CREATE TABLE organizations (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO organizations VALUES (1, 'Studio');
    CREATE TABLE organization_members (id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id INTEGER NOT NULL, user_id INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'member', UNIQUE(organization_id, user_id));
    INSERT INTO organization_members(organization_id, user_id, role) VALUES (1, 1, 'owner'), (1, 2, 'member');
    CREATE TABLE conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '');
  `);
  ensureBuzzSchema(db);
  const general = createRoom(db, 1, 1, { name: 'general' });
  const crumbs = createRoom(db, 1, 1, { name: 'crumbs' });
  addMember(db, general.id, { kind: 'human', userId: 1, displayName: 'kuzeyata', handle: 'kuzeyata' });
  const efe = addMember(db, general.id, { kind: 'human', userId: 2, displayName: 'efedestici', handle: 'efedestici' });
  const efeCrumbs = addMember(db, crumbs.id, { kind: 'human', userId: 2, displayName: 'efedestici', handle: 'efedestici' });
  postMessage(db, general.id, { clientMessageId: 'a', memberId: efe.id, authorKind: 'human', authorName: 'efedestici', body: 'hey' });
  postMessage(db, general.id, { clientMessageId: 'b', memberId: null, authorKind: 'agent', authorName: "efedestici's Bread", personaSlug: 'bread', body: 'Hey Efe! What can I help with?' });
  postMessage(db, crumbs.id, { clientMessageId: 'c', memberId: efeCrumbs.id, authorKind: 'human', authorName: 'efedestici', body: 'Worth a second look' });
  const records = listPendingOrganizationNotifications(db, 1, [
    { key: '0b0e3f0c-atelier', organizationName: 'Atelier', invitedBy: 'efedestici', createdAt: new Date().toISOString() },
  ]);
  db.close();
  return { records, generalPublicId: general.publicId };
}

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { useToast, Toaster } from './src/app/components/toast';
  import { setActiveChatNotificationTarget } from './src/lib/chat-notification-inbox';

  window.inbox = [];
  window.posted = [];
  window.pushed = [];
  window.fetch = async (url, options) => {
    if (String(url).includes('/api/chat-notifications')) {
      const body = options?.body ? JSON.parse(options.body) : null;
      if (body) { window.posted.push(body); return Response.json({ ok: true, dismissed: 1, acknowledged: [] }); }
      return Response.json({ messages: window.inbox });
    }
    return Response.json({});
  };
  function App() {
    const { toasts, refreshNotifications, dismissToast } = useToast({ desktopOverlay: true });
    window.poll = refreshNotifications;
    window.view = target => setActiveChatNotificationTarget(target);
    return <Toaster toasts={toasts} onDismiss={dismissToast} />;
  }
  createRoot(document.getElementById('root')).render(<App />);
  window.ready = true;
`;

const invitationReady = cards => cards.filter({ hasText: 'Invitation to Atelier' }).locator('strong').first().waitFor();

test('organization notices draw as cards a person can read, open and close', { timeout: 90_000 }, async t => {
  const { records, generalPublicId } = waitingNotices();
  assert.deepEqual(records.map(record => record.title).sort(), ['New crumb', 'New message', 'Organization invitation']);

  const bundle = await esbuild.build({
    stdin: { resolveDir: root, loader: 'tsx', contents: fixture },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', outfile: 'app.js',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    plugins: [{
      name: 'fixture',
      setup(builder) {
        builder.onResolve({ filter: /^(next\/dynamic|next\/navigation)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: modulePath }) => ({
          loader: 'tsx', resolveDir: root,
          contents: modulePath === 'next/navigation'
            ? 'export const useRouter = () => ({ push(href) { window.pushed.push(href); }, replace() {}, refresh() {} });'
              + 'export const usePathname = () => "/"; export const useSearchParams = () => new URLSearchParams();'
            : 'export default function dynamic() { return () => null; }',
        }));
      },
    }],
  });
  const cssPath = path.join(root, 'src/app/globals.css');
  const cssInput = fs.readFileSync(cssPath, 'utf8').replace(
    '@source "../**/*.{js,mjs,cjs,ts,tsx,jsx,mdx}";',
    ['toast.tsx', 'notification-reply-composer.tsx', 'chat-markdown.tsx'].map(file => '@source "./components/' + file + '";').join('\n'),
  );
  const css = (await postcss([tailwind({ base: root })]).process(cssInput, { from: cssPath })).css;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/app.js' ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
    res.end(req.url === '/app.js' ? bundle.outputFiles.find(file => file.path.endsWith('.js')).text
      : `<!doctype html><html data-theme="light"><style>${css} body { margin: 0; min-height: 100vh; background: var(--paper-bg); }</style><div id="root"></div><script src="/app.js"></script></html>`);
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
  await page.waitForFunction(() => window.ready && window.poll);

  // Nothing waiting, nothing shown.
  await page.evaluate(() => window.poll());
  assert.equal(await page.locator('.bb-toast-card').count(), 0);

  await page.evaluate(async inbox => { window.inbox = inbox; await window.poll(); }, records);
  const cards = page.locator('.bb-toast-card');
  await cards.nth(2).waitFor();
  assert.equal(await cards.count(), 3, 'a message, a crumb and an invitation each draw a card');

  const message = cards.filter({ hasText: 'in #general · Studio' });
  assert.match(await message.locator('h2').innerText(), /^efedestici's Bread in #general · Studio$/, 'named by who wrote last and where');
  // The quoted lines are formatted like any answer in a notice; wait for that renderer.
  await message.locator('strong').first().waitFor();
  await invitationReady(cards);
  const body = await message.innerText();
  assert.match(body, /efedestici:\s*hey/, 'what the person wrote is quoted');
  assert.match(body, /efedestici's Bread:\s*Hey Efe! What can I help with\?/, "and their Bread's answer, under its owner's name");
  assert.equal(await message.locator('form').count(), 0, 'no reply box: answering happens in the room, not through the assistant');
  assert.equal(await message.getByRole('button', { name: 'Open in Organization' }).count(), 1);

  const crumb = cards.filter({ hasText: 'Crumbs in Studio' });
  assert.match(await crumb.innerText(), /Worth a second look/);
  const invitation = cards.filter({ hasText: 'Invitation to Atelier' });
  assert.match(await invitation.innerText(), /efedestici invited you to join Atelier/);

  if (process.env.ORGANIZATION_NOTICE_SCREENSHOT) await page.screenshot({ path: process.env.ORGANIZATION_NOTICE_SCREENSHOT });

  // Opening the invitation goes to the inbox where it is answered, and closes the card durably.
  await invitation.getByRole('button', { name: 'Open in Organization' }).click();
  assert.deepEqual(await page.evaluate(() => window.pushed), ['/buzz?view=inbox']);
  assert.deepEqual(await page.evaluate(() => window.posted.at(-1)), { dismiss: ['orginvite_0b0e3f0c-atelier'] });
  await page.waitForFunction(() => document.querySelectorAll('.bb-toast-card').length === 2);

  // Closing the crumb's card tells the server which notice was closed.
  await crumb.getByRole('button', { name: 'Dismiss message' }).click();
  const crumbRecord = records.find(record => record.title === 'New crumb');
  assert.deepEqual(await page.evaluate(() => window.posted.at(-1)), { dismiss: [crumbRecord.id] });
  await page.waitForFunction(() => document.querySelectorAll('.bb-toast-card').length === 1);

  // The room coming on screen is enough: its card goes without being clicked.
  await page.evaluate(roomId => window.view({ surface: 'organization_room', chatId: roomId }), generalPublicId);
  await page.waitForFunction(() => document.querySelectorAll('.bb-toast-card').length === 0);
  const messageRecord = records.find(record => record.title === 'New message');
  assert.ok((await page.evaluate(() => window.posted)).some(body => JSON.stringify(body.dismiss) === JSON.stringify([messageRecord.id])), 'and the server is told it was seen');
  assert.deepEqual(errors, []);
});
