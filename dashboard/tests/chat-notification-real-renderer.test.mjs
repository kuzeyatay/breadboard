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

const fixture = `
  import React, { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { createPortal, flushSync } from 'react-dom';
  import AgentRuntimePanel from './src/app/components/hermes/agent-runtime-panel';
  import { useChatNotificationView } from './src/lib/use-chat-notification-view';
  import { isChatNotificationRecordViewed } from './src/lib/chat-notification-inbox';
  import { useToast, Toaster } from './src/app/components/toast';

  const target = { surface: 'dashboard_terminal', chatId: 'conv_fixed_dock' };
  const answer = 'It looks like a **parallel-plate capacitor connected to a voltage source**. '
    + 'The left plate has negative charges. The electric field points from the right plate toward the left plate.';
  window.inbox = [];
  window.flashes = [];
  window.seen = [];
  window.fetch = async (url, options) => {
    if (String(url).includes('/api/chat-notifications')) {
      const body = options?.body ? JSON.parse(options.body) : null;
      if (body) {
        window.seen.push(body);
        return Response.json({ ok: true, acknowledged: body.viewed?.messageKeys ?? [] });
      }
      return Response.json({ messages: window.inbox, unread: [] });
    }
    return Response.json({ settings: {}, models: [], sessions: [], messages: [], artifacts: [], success: true });
  };

  function App() {
    const [key, setKey] = useState('initial');
    const [input, setInput] = useState('');
    const [primary, setPrimary] = useState(false);
    const [answerText, setAnswerText] = useState(answer);
    const [notices, setNotices] = useState([]);
    window.postNotices = messages => flushSync(() => setNotices(messages));
    const [sentText, setSentText] = useState('What does this look like?');
    const [failed, setFailed] = useState(false);
    window.setReply = (text, inPrimary, options = {}) => flushSync(() => {
      setAnswerText(text); setPrimary(inPrimary); setFailed(Boolean(options.failed));
      if (options.sentText) setSentText(options.sentText);
    });
    useChatNotificationView(target);
    const { toasts, refreshNotifications, dismissToast } = useToast({ desktopOverlay: true });
    window.shown = toasts.map(toast => toast.notificationId);
    window.flashes.push(...window.shown);
    window.show = key => {
      flushSync(() => setKey(key));
      window.record = {
        id: key, target, title: 'Response ready', type: 'success', response: answer,
        chatTitle: 'What does this look like?', updatedAt: new Date().toISOString(),
        messageKeys: ['client:' + key],
      };

    };
    window.poll = () => { window.inbox = [window.record]; return refreshNotifications(); };
    window.viewed = () => isChatNotificationRecordViewed(window.record);
    return <>
      <AgentRuntimePanel
        botChat={primary}
        sessionId={target.chatId} createdSessionId={target.chatId}
        messages={[
          { role: 'user', id: 'user:' + key, clientMessageId: key, content: sentText },
          { role: 'assistant', id: 'answer:' + key, clientMessageId: key, content: failed ? '' : answerText, failed, runtimeError: failed ? answerText : undefined },
          ...notices,
        ]}
        activities={[]} connection="idle" runState="idle" input={input}
        onInputChange={setInput} onSubmit={() => {}} onAbort={() => {}}
        pendingPermission={null} onPermissionDecision={() => {}} error={null} steerError={null}
        model="test" models={[]} onModelChange={() => {}}
        reasoningEffort="medium" onReasoningEffortChange={() => {}}
      />
      {createPortal(
        <Toaster toasts={toasts} onDismiss={dismissToast} mode="desktop-overlay" />,
        document.getElementById('notification-preview'),
      )}
    </>;
  }
  createRoot(document.getElementById('dock')).render(<App />);
`;

// Service-bound widgets are irrelevant to visibility. Keep the real transcript,
// notification presence, inbox consumer, toast and their CSS in this fixture.
function leafModule(modulePath) {
  if (modulePath === 'next/navigation') {
    return 'export const useRouter = () => ({ push() {}, replace() {}, refresh() {} });'
      + 'export const usePathname = () => "/"; export const useSearchParams = () => new URLSearchParams();';
  }
  if (modulePath === 'next/dynamic') return 'export default function dynamic() { return () => null; }';
  if (modulePath.endsWith('command-hub')) return 'export const CommandHub = () => null;';
  if (modulePath.endsWith('inline-artifact-cards')) {
    return 'export const primeInlineArtifacts = async () => [];'
      + 'export const useInlineArtifactPrefetch = () => true;'
      + 'export const useInlineArtifactScope = () => null; export const useInlineArtifactViewer = () => null;'
      + 'export const useRegisterInlineArtifact = () => {};'
      + 'export const InlineArtifactCardsProvider = ({ children }) => children;'
      + 'export default function Cards() { return null; }';
  }
  if (modulePath.endsWith('inline-proposal-cards')) {
    return 'export const InlineProposalCardsProvider = ({ children }) => children;'
      + 'export default function Cards() { return null; }';
  }
  if (modulePath.endsWith('inline-progress-notes')) {
    // Part of how the transcript draws an answer, so it is the real one, named by a path the stub filter does not match.
    const real = JSON.stringify(path.join(root, 'src/app/components/hermes/inline-progress-notes.tsx').split(path.sep).join('/'));
    return 'export * from ' + real + '; export { default } from ' + real + ';';
  }
  return 'export default function Leaf() { return null; }';
}

async function openTranscriptFixture(t) {
  const bundle = await esbuild.build({
    stdin: { resolveDir: root, loader: 'tsx', contents: fixture },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', outfile: 'app.js',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    // The transcript's math stylesheet names its font files; this fixture draws no math and serves none.
    loader: { '.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty' },
    plugins: [{
      name: 'fixture',
      setup(builder) {
        if (process.env.VISIBILITY_CANDIDATE) {
          builder.onResolve({ filter: /chat-notification-visibility(?:\.ts)?$/ }, () => ({
            path: path.resolve(process.env.VISIBILITY_CANDIDATE),
          }));
        }
        builder.onResolve({
          filter: /^(next\/dynamic|next\/navigation)$|\/(settings-dialog|voice-conversation-overlay|speech-dictation-button|slash-command-menu|command-hub)$|^\.\/(inline-[^/.]+|generative-ui-renderer)$/,
        }, args => ({ path: args.path, namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: modulePath }) => ({
          loader: 'tsx', resolveDir: root, contents: leafModule(modulePath),
        }));
      },
    }],
  });
  const cssPath = path.join(root, 'src/app/globals.css');
  const cssInput = fs.readFileSync(cssPath, 'utf8').replace(
    '@source "../**/*.{js,mjs,cjs,ts,tsx,jsx,mdx}";',
    ['assistant-composer.tsx', 'chat-text-selection-ui.tsx', 'hermes/agent-runtime-panel.tsx',
      'toast.tsx', 'notification-reply-composer.tsx']
      .map(file => '@source "./components/' + file + '";').join('\n'),
  );
  const css = (await postcss([tailwind({ base: root })]).process(cssInput, { from: cssPath })).css;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/app.js' ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
    res.end(req.url === '/app.js' ? bundle.outputFiles.find(file => file.path.endsWith('.js')).text : `
      <!doctype html><style>
        ${css}
        body { margin: 0; background: var(--paper-bg); }
        #position-root { position: relative; height: 100vh; }
        #stage { height: 40px; overflow: hidden; }
        #dock { position: fixed; inset: 80px 80px 32px; display: flex; }
        #notification-preview { position: fixed; right: 0; bottom: 0; z-index: 10000; pointer-events: none; }
      </style>
      <div id="position-root"><div id="stage"><div id="dock"></div></div></div>
      <div id="notification-preview"></div><script src="/app.js"></script>
    `);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const browser = await chromium.launch({
    headless: true, executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1569, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8_000);
  await page.addInitScript(() => {
    let state = { selfId: 1, activeId: 1, visibleIds: [1], windowFocused: true, enabled: true, tabs: [], extensions: [] };
    const listeners = new Set();
    window.breadboardDesktop = {
      getTabsState: async () => state,
      onTabsState: callback => { listeners.add(callback); return () => listeners.delete(callback); },
      tabs: async () => true,
    };
    window.setFocus = value => {
      state = { ...state, windowFocused: value };
      for (const callback of listeners) callback(state);
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => window.show);
  return { page, errors };
}

test('Bot chats display a left-aligned answer bubble that fits the message and the viewport', { timeout: 60_000 }, async t => {
  const { page, errors } = await openTranscriptFixture(t);
  const message = 'You can enter before registering a company.\n\n1. Open [the application portal](https://example.org/apply).\n2. Start a draft and add the project details.\n\nWould you like me to help with the first draft?';
  await page.evaluate(text => { document.documentElement.dataset.theme = 'dark'; window.setReply(text, true); }, message);
  const bubble = page.locator('.bb-bot-reply');
  await bubble.getByRole('link', { name: 'the application portal' }).waitFor();
  await bubble.getByText('Would you like me to help with the first draft?', { exact: true }).waitFor();
  assert.equal(await bubble.locator('ol > li').count(), 2);
  assert.equal(await bubble.count(), 1);
  assert.equal(await bubble.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(44, 42, 44)');
  assert.ok(await bubble.evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius) >= 20));
  if (process.env.PRIMARY_BUBBLE_SCREENSHOT) await bubble.screenshot({ path: process.env.PRIMARY_BUBBLE_SCREENSHOT });
  await page.setViewportSize({ width: 440, height: 800 });
  assert.ok(await bubble.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  await page.setViewportSize({ width: 1569, height: 850 });
  const sent = page.locator('.neu-chat-message-user');
  const metrics = el => {
    const text = getComputedStyle(el.querySelector('p'));
    return { font: text.fontSize, weight: text.fontWeight, line: text.lineHeight, height: el.getBoundingClientRect().height };
  };
  // Give both sides the same available width so the same words wrap at the same place.
  const width = await page.addStyleTag({ content: '.bb-bot-reply, .neu-chat-message-user { max-width: 20ch; }' });
  let singleLineHeight;
  for (const [text, failed] of [
    ['All set.', false],
    ['Reply interrupted.', true],
    ['This longer message wraps onto another line.', false],
  ]) {
    await page.evaluate(({ text, failed }) => window.setReply(text, true, { sentText: text, failed }), { text, failed });
    await bubble.getByText(text, { exact: true }).waitFor();
    const dimensions = await bubble.evaluate(metrics);
    assert.deepEqual(dimensions, await sent.evaluate(metrics), text);
    singleLineHeight ??= dimensions.height;
    if (text.startsWith('This longer')) assert.ok(dimensions.height > singleLineHeight);
  }
  await width.evaluate(el => el.remove());
  await page.setViewportSize({ width: 440, height: 800 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; window.setReply('All set.', true, { sentText: 'All set.' }); });
  await page.waitForFunction(() => document.querySelector('.bb-bot-reply')?.textContent === 'All set.');
  assert.ok(await bubble.evaluate(el => el.clientWidth < 130));
  assert.deepEqual(await bubble.evaluate(metrics), await sent.evaluate(metrics));
  assert.equal(await bubble.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  assert.equal(await bubble.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(44, 42, 44)');
  await page.evaluate(() => window.setReply('All set.', false));
  assert.equal(await page.locator('.bb-bot-reply').count(), 0);
  assert.deepEqual(errors, []);
});

test('Bread gives each posted update its own readable bubble and acknowledges only visible messages', { timeout: 60_000 }, async t => {
  const { page, errors } = await openTranscriptFixture(t);
  await page.evaluate(() => {
    window.setReply('Your circuits lab is in Room 216.', true, {sentText:'Where is my circuits lab?'});
    window.postNotices([
      {role:'assistant',id:'ack',clientMessageId:'primary-ack:45',content:'I’ll check the handout.'},
      {role:'assistant',id:'reminder',clientMessageId:'external-outbound-8',content:'Your circuits lab starts in **20 minutes**.'},
      {role:'assistant',id:'brief',clientMessageId:'external-event-brief',content:'Morning! You’ve got circuits lab at 10.\n\nThe [study guide](/garden/circuits?note=sources%2Fguide) asks for a labelled plot.'},
      {role:'assistant',id:'discovery',clientMessageId:'external-event-discovery',content:'I saw you working on that plot. [Here’s an example](https://example.org/reference) with units on both axes.'},
    ]);
  });
  const bubbles=page.locator('.bb-bot-reply');
  await bubbles.first().getByText('Your circuits lab is in Room 216.',{exact:true}).waitFor();
  await bubbles.nth(4).getByRole('link',{name:'Here’s an example'}).waitFor();
  assert.equal(await bubbles.count(),5);
  assert.equal(await bubbles.nth(1).textContent(),'I’ll check the handout.');
  assert.equal(await bubbles.nth(2).locator('strong').innerText(),'20 minutes');
  assert.equal(await bubbles.nth(3).locator('p').count(),2);
  assert.match(await bubbles.nth(3).getByRole('link',{name:'study guide'}).getAttribute('href'),/garden\/circuits/);
  assert.ok(await bubbles.nth(3).evaluate(el=>el.closest('[data-notification-message]').dataset.notificationMessage.includes('external-event-brief')));
  assert.equal(await bubbles.nth(1).evaluate(el=>el.closest('[data-notification-message]')),null);
  for (const width of [1569,440]) {
    await page.setViewportSize({width,height:900});
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('.bb-bot-reply')).every(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth));
    const rectangles=await bubbles.evaluateAll(items=>items.map(item=>item.getBoundingClientRect().toJSON()));
    assert.ok(rectangles.every((item,i)=>!i||item.top>=rectangles[i-1].bottom));
    if (process.env.BREAD_NOTICES_SCREENSHOT) await page.screenshot({path:process.env.BREAD_NOTICES_SCREENSHOT+'-'+width+'.png'});
  }
  await page.evaluate(() => {
    window.setReply('I checked the recording.\n\nIt contains video only.', true, { sentText:'How is the recording?' });
    window.postNotices([
      {role:'user',clientMessageId:'recovery:1',internalAgentContinuation:true,content:'How is the recording?'},
      {role:'assistant',id:'update1',clientMessageId:'recovery:1',internalAgentContinuation:true,content:'I checked the audio track separately.'},
      {role:'user',clientMessageId:'recovery:2',internalAgentContinuation:true,content:'How is the recording?'},
      {role:'assistant',id:'update2',clientMessageId:'recovery:2',internalAgentContinuation:true,content:'The [course page](/garden/course) has a second copy.'},
      {role:'assistant',id:'outside',clientMessageId:'external-outbound-4',content:'Your next class starts in **20 minutes**.'},
    ]);
  });
  await bubbles.nth(2).getByRole('link',{name:'course page'}).waitFor({timeout:6000});
  assert.equal(await bubbles.count(),4);
  assert.equal(await bubbles.nth(0).locator('p').count(),2);
  assert.equal(await bubbles.nth(1).innerText(),'I checked the audio track separately.');
  assert.equal(await bubbles.nth(3).locator('strong').innerText(),'20 minutes');
  for (const [i,key] of ['initial','recovery:1','recovery:2','external-outbound-4'].entries()) {
    const receipt = await bubbles.nth(i).evaluate(el=>el.closest('[data-notification-message]')?.dataset.notificationMessage);
    assert.ok(receipt?.includes(key),JSON.stringify({i,key,receipt}));
  }
  for (const width of [1150,405,1020,380,775]) {
    await page.setViewportSize({width,height:900});
    const overlaps = await bubbles.evaluateAll(async items => {
      const failures = [];
      for (let frame=0;frame<4;frame++) {
        const bounds=items.map(el=>el.getBoundingClientRect());
        if (bounds.some((rect,i)=>i && rect.top < bounds[i-1].bottom)) failures.push(frame);
        await new Promise(resolve=>requestAnimationFrame(resolve));
      }
      return failures;
    });
    assert.deepEqual(overlaps,[]);
  }
  if (process.env.BREAD_NOTICES_SCREENSHOT) {
    await page.setViewportSize({width:1060,height:890});
    await page.screenshot({path:process.env.BREAD_NOTICES_SCREENSHOT+'-replies.png', animations:'disabled'});
  }
  await page.setViewportSize({width:440,height:900});
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    window.postNotices([
      {role:'assistant',id:'file',clientMessageId:'external-outbound-5',
        content:'I checked `D:\\Courses\\PowerSystems\\LectureRecordings\\December\\session-with-a-long-filename.ts`.\n\nThe [study guide](/garden/course?note=sources%2Fhandout-v1) lists an alternative.'},
    ]);
  });
  const fileBubble = bubbles.filter({has:page.locator("code")});
  await fileBubble.getByRole('link',{name:'study guide'}).waitFor();
  assert.equal(await fileBubble.locator('p').count(),2);
  assert.ok(await fileBubble.evaluate(el=>el.scrollWidth<=el.clientWidth+1 &&
    getComputedStyle(el).backgroundColor===getComputedStyle(document.querySelector('.bb-bot-reply')).backgroundColor));
  assert.deepEqual(errors,[]);
});

test('the real chat suppresses a visible answer through unrelated overflow ancestors', { timeout: 60_000 }, async t => {
  const { page, errors } = await openTranscriptFixture(t);
  // A shown answer is read only after input over the page while it is on screen.
  let pointerX = 400;
  const readAfterInput = async () => {
    await page.evaluate(() => window.viewed());
    await page.waitForTimeout(5);
    await page.mouse.move(pointerX += 7, 400);
    await page.waitForFunction(() => window.viewed(), null, { timeout: 2_000 }).catch(() => undefined);
    return page.evaluate(() => window.viewed());
  };
  await page.evaluate(() => window.show('fixed-visible'));
  await page.locator('[data-chat-selectable-message]').waitFor();
  const actual = await page.locator('[data-chat-selectable-message]').evaluate(element => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return {
      hit: element.contains(hit),
      stageHeight: document.getElementById('stage').getBoundingClientRect().height,
      answerTop: rect.top,
    };
  });
  assert.equal(actual.hit, true, 'browser paints the real answer outside the unrelated overflow ancestor');
  assert.ok(actual.answerTop > actual.stageHeight);
  if (process.env.CAPTURE_VISIBILITY_BASELINE) {
    assert.equal(await page.evaluate(() => window.viewed()), false);
    await page.evaluate(() => window.poll());
    await page.waitForFunction(() => window.shown.includes('fixed-visible'));
    await page.locator('.bb-toast-card strong').waitFor();
    await page.locator('.bb-toast-card').evaluate(async card => {
      await Promise.all(card.getAnimations().map(animation => animation.finished));
    });
    await page.screenshot({ path: path.resolve(root, '../.tmp/notification-candidate/baseline-visible-duplicate.png') });
    return;
  }
  // On screen alone is not read: the person may have looked away while it finished.
  assert.equal(await page.evaluate(() => window.viewed()), false, 'an answer is not read before any input while it shows');
  await page.mouse.move(400, 400);
  await page.mouse.move(420, 410);
  await page.waitForFunction(() => window.viewed(), null, { timeout: 2_000 }).catch(() => undefined);
  assert.equal(await page.evaluate(() => window.viewed()), true, JSON.stringify(actual));
  await page.evaluate(() => window.poll());
  assert.equal(await page.evaluate(() => window.flashes.includes('fixed-visible')), false);
  if (process.env.VISIBILITY_CANDIDATE) {
    await page.screenshot({ path: path.resolve(root, '../.tmp/notification-candidate/candidate-visible-suppressed.png') });
  }

  await page.evaluate(() => {
    document.getElementById('stage').style.transform = 'translateZ(0)';
    window.show('actually-clipped');
  });
  assert.equal(await page.evaluate(() => window.viewed()), false, 'a transformed containing block really clips the dock');
  await page.evaluate(() => window.poll());
  await page.waitForFunction(() => window.shown.includes('actually-clipped'));

  await page.evaluate(() => {
    document.getElementById('stage').style.transform = '';
    document.getElementById('dock').style.position = 'absolute';
    window.show('absolute-visible');
  });
  // The real transcript virtualizes rows and measures them on the next frame.
  await page.waitForFunction(() => {
    const element = document.querySelector('[data-chat-selectable-message]');
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  assert.equal(await readAfterInput(), true, 'absolute panels escape ancestors before their containing block');
  await page.evaluate(() => window.poll());
  assert.equal(await page.evaluate(() => window.flashes.includes('absolute-visible')), false);

  await page.evaluate(() => {
    document.getElementById('stage').style.position = 'relative';
    window.show('absolute-clipped');
  });
  assert.equal(await page.evaluate(() => window.viewed()), false, 'a positioned containing block really clips an absolute panel');
  await page.evaluate(() => window.poll());
  await page.waitForFunction(() => window.shown.includes('absolute-clipped'));

  await page.evaluate(() => {
    document.getElementById('stage').style.position = '';
    document.getElementById('dock').style.position = 'fixed';
    window.show('unfocused');
    window.setFocus(false);
  });
  assert.equal(await page.evaluate(() => window.viewed()), false);
  await page.evaluate(() => window.poll());
  await page.waitForFunction(() => window.shown.includes('unfocused'));

  await page.evaluate(() => { window.setFocus(true); window.show('visible-again'); });
  // Restoring the fixed dock invalidates the real virtualizer's measurements.
  // Require painted text before asserting how a visible answer is classified.
  await page.waitForFunction(() => {
    const element = document.querySelector('[data-chat-selectable-message]');
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  assert.equal(await readAfterInput(), true);
  await page.evaluate(() => window.poll());
  assert.equal(await page.evaluate(() => window.flashes.includes('visible-again')), false);
  assert.deepEqual(errors, []);
});
