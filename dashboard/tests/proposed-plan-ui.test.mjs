import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundleBrowserScript } from './helpers/bundle-browser-script.mjs';
import { chromium } from 'playwright';

test('a completed plan renders as Markdown and offers an explicit switch to implementation', async t => {
  const fixtureScript = await bundleBrowserScript({
    stdin: {
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      loader: 'tsx',
      contents: `
        import {createRoot} from 'react-dom/client';
        import {SelectableAssistantMarkdown} from './src/app/components/chat-text-selection-ui';
        import {IMPLEMENT_PLAN_COMMAND} from './src/lib/proposed-plan';
        const root = createRoot(document.querySelector('main'));
        window.show = (content, actionable) => root.render(
          <SelectableAssistantMarkdown content={content} sourceMessageId="answer" annotations={[]}
            onSelection={() => {}} onOpenAnnotation={() => {}}
            onImplementPlan={actionable ? () => { window.sent = IMPLEMENT_PLAN_COMMAND; } : undefined} />
        );
      `,
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(existsSync);
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: fixtureScript });
  const plan = 'I checked the existing flow.\n\n<proposed_plan>\n# Update the composer\n\n- Keep keyboard access.';
  const action = page.getByRole('button', { name: 'Implement this plan' });
  await page.evaluate(text => window.show(text, true), plan);
  await page.getByText('Keep keyboard access.', { exact: true }).waitFor();
  assert.equal(await action.count(), 0);
  const complete = plan + '\n</proposed_plan>';
  await page.evaluate(text => window.show(text, true), complete);
  await page.getByRole('heading', { name: 'Update the composer' }).waitFor();
  await page.getByText('I checked the existing flow.', { exact: true }).waitFor();
  assert.equal(await page.locator('main').innerText().then(text => text.includes('<proposed_plan>')), false);
  await action.click();
  assert.equal(await page.evaluate(() => window.sent), '/default Implement the plan.');
  await page.evaluate(text => window.show(text, false), complete);
  await action.waitFor({ state: 'detached' });
});
