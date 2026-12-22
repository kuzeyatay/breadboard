import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import {bundleBrowserScript} from './helpers/bundle-browser-script.mjs';
import {chromium, expect} from '@playwright/test';

const root = fileURLToPath(new URL('../', import.meta.url));

// Ask here keeps every question asked on a highlight and switches between the
// answers like chat branches. An answer has one reply card: Reply opens and
// closes it, and "Reply again" (the button's right-click menu) adds a branch
// to it instead of stacking a second card.
for (const surface of ['gardens/[clusterSlug]/workspace-client.tsx', 'components/hermes/agent-runtime-panel.tsx']) {
  test(`${surface}: Ask here answers switch like chat branches`, {timeout: 60_000}, async t => {
    const source = readFileSync(path.join(root, 'src/app', surface), 'utf8');
    assert.match(source, /attempts: \[\.\.\.attempts, previous\]/, 'earlier question/answer pairs are kept');
    assert.match(source, /newQuestionRequest=\{openAnswer\.newQuestion\}/);
    const tree = ts.createSourceFile(surface, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const handlers = new Map();
    (function visit(node) {
      if (ts.isFunctionDeclaration(node) && ['replyThreadFor', 'replyCountFor', 'replyToInlineAnswer'].includes(node.name?.text)) {
        handlers.set(node.name.text, node.getText(tree));
      }
      if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'inlineAnswerTree') handlers.set('inlineAnswerTree', `const ${node.getText(tree)};`);
      ts.forEachChild(node, visit);
    })(tree);
    assert.equal(handlers.size, 4);
    const handler = [...handlers.values()].join('\n');
    const fixtureScript = await bundleBrowserScript({bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
      alias: {'@': path.join(root, 'src')}, logLevel: 'silent', stdin: {resolveDir: root, loader: 'tsx', contents: `
        import React, {useMemo, useState} from 'react';
        import {createRoot} from 'react-dom/client';
        import {InlineSelectionAnswerPopover, SelectableAssistantMarkdown} from '@/app/components/chat-text-selection-ui';
        import {openInlineAnswer, closeInlineAnswer} from '@/lib/open-inline-answers';
        const anchor = {left:100,right:200,top:80,bottom:100,width:100,height:20};
        const original = {id:'root-selection',mode:'inline',sourceMessageId:'main',start:0,end:5,quote:'Topic'};
        function App() {
          const [savedInlineSelections,setSavedInlineSelections] = useState([]);
          const [openInlineAnswers,setOpenInlineAnswers] = useState([{id:original.id,anchor}]);
          // Asked pairs per highlight, oldest first, as the hosts build them from messages.
          const [asked,setAsked] = useState({[original.id]:[{question:'Explain this',answer:'Parent answer.',answerMessageId:'msg_parent'}]});
          const [choice,setChoice] = useState({});
          const setSelectionMenu = () => {};
          const inlineSelectionThreads = new Map([original, ...savedInlineSelections].map(selection => {
            const pairs = (asked[selection.id] ?? []).map(pair => ({selection, pending:false, ...pair}));
            const latest = pairs.at(-1) ?? {selection, pending:false};
            if (pairs.length > 1) latest.attempts = pairs;
            return [selection.id, latest];
          }));
          ${handler}
          return <><main style={{margin:'60px 100px'}}><SelectableAssistantMarkdown content='Topic' sourceMessageId='main'
            annotations={[{...original,kind:'answer'}]} onSelection={()=>{}} onOpenAnnotation={()=>{}}/></main>
            {openInlineAnswers.map((openAnswer,index) => {
              const latest = inlineSelectionThreads.get(openAnswer.id);
              const attempts = latest.attempts;
              const attemptIndex = attempts ? Math.min(choice[openAnswer.id] ?? attempts.length - 1, attempts.length - 1) : 0;
              const thread = attempts?.[attemptIndex] ?? latest;
              const show = i => setChoice(current => ({...current,[openAnswer.id]:i}));
              return <InlineSelectionAnswerPopover key={openAnswer.id} anchor={openAnswer.anchor} selection={thread.selection}
                branch={attempts && attempts.length > 1 ? {current:attemptIndex+1,total:attempts.length,
                  onPrevious:()=>show(Math.max(0,attemptIndex-1)),onNext:()=>show(Math.min(attempts.length-1,attemptIndex+1))} : undefined}
                newQuestionRequest={openAnswer.newQuestion}
                question={thread.question} answer={thread.answer} answerMessageId={thread.answerMessageId}
                conversationId='conv' pending={false} onReply={replyToInlineAnswer}
                replyCount={replyCountFor(thread.answerMessageId)}
                annotations={savedInlineSelections.filter(s=>s.sourceMessageId===thread.answerMessageId).map(s=>({...s,kind:'answer'}))}
                onSelection={()=>{}} onOpenAnnotation={()=>{}}
                onAskAgain={question=>{
                  setChoice(({[openAnswer.id]:_, ...rest}) => rest);
                  setAsked(current=>{
                    const list = current[openAnswer.id] ?? [];
                    return {...current,[openAnswer.id]:[...list,{question,answer:'Answer to '+question,answerMessageId:'msg_'+openAnswer.id+'_'+list.length}]};
                  });
                }}
                onClose={()=>setOpenInlineAnswers(current=>current.slice(0,index))} onDelete={()=>{}}/>;
            })}</>;
        }
        createRoot(document.getElementById('root')).render(<App/>);
      `}});
    const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
    const browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport: {width: 1600, height: 1000}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://localhost:53160/**', route => route.request().url().includes('/api/')
      ? route.fulfill({json: {messages: []}})
      : route.fulfill({contentType: 'text/html', body: '<!doctype html><div id="root"></div>'}));
    await page.goto('http://localhost:53160/');
    const stylesheet = path.join(root, 'src/app/globals.css');
    const css = (await postcss([tailwindcss({base: root})]).process(readFileSync(stylesheet, 'utf8'), {from: stylesheet})).css;
    await page.addStyleTag({content: css});
    await page.addScriptTag({content: fixtureScript});

    const cards = page.getByRole('dialog', {name: 'Answer about highlighted text'});
    const ask = async (card, question) => {
      const editor = card.getByRole('textbox', {name: 'Edit question about highlighted text'});
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue('');
      await editor.fill(question);
      await editor.press('Enter');
      await expect(card.getByText('Answer to ' + question, {exact: true})).toBeVisible();
    };
    const branch = card => card.getByLabel(/^Response branch \d+ of \d+$/);

    // Reply to the whole answer. Nothing in the answer is highlighted for it.
    const reply = cards.first().getByRole('button', {name: 'Reply to message'});
    await expect(reply).toHaveAccessibleName('Reply to message');
    await reply.click({button: 'right'});
    await expect(page.getByRole('menuitem', {name: 'Reply again'})).toHaveCount(0);
    await reply.click();
    await expect(cards).toHaveCount(2);
    await expect(cards.first().locator('mark')).toHaveCount(0);
    await ask(cards.nth(1), 'First reply');
    await expect(branch(cards.nth(1))).toHaveCount(0);
    await expect(cards.first().locator('mark')).toHaveCount(0);
    await expect(reply).toHaveAccessibleName('Reply to message, 1 reply');
    await expect(reply.locator('span')).toHaveText('1');

    // Reply closes the open reply, and opens it again with its answer.
    await reply.click();
    await expect(cards).toHaveCount(1);
    await reply.click();
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(1).getByText('Answer to First reply', {exact: true})).toBeVisible();
    await expect(cards.nth(1).getByRole('textbox')).toHaveCount(0);

    // Reply again, from the right-click menu: same card, a fresh question.
    await reply.click({button: 'right'});
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', {name: 'Reply again'})).toHaveCount(0);
    await expect(cards).toHaveCount(2);
    await reply.click({button: 'right'});
    await page.getByRole('menuitem', {name: 'Reply again'}).click();
    await expect(cards).toHaveCount(2);
    await ask(cards.nth(1), 'Second reply');
    await expect(branch(cards.nth(1))).toHaveText('2/2');
    await expect(reply).toHaveAccessibleName('Reply to message, 2 replies');
    await expect(reply.locator('span')).toHaveText('2');

    // Reply again also works while the reply card is closed.
    await reply.click();
    await expect(cards).toHaveCount(1);
    await reply.click({button: 'right'});
    await page.getByRole('menuitem', {name: 'Reply again'}).click();
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(1).getByRole('textbox', {name: 'Edit question about highlighted text'})).toHaveValue('');
    await cards.nth(1).getByRole('button', {name: 'Cancel', exact: true}).click();
    await expect(cards.nth(1).getByText('Answer to Second reply', {exact: true})).toBeVisible();

    // Switch back and forth between the two full replies.
    await cards.nth(1).getByRole('button', {name: 'Previous response branch'}).click();
    await expect(cards.nth(1).getByText('Answer to First reply', {exact: true})).toBeVisible();
    await expect(cards.nth(1).getByText('First reply', {exact: true})).toBeVisible();
    await expect(branch(cards.nth(1))).toHaveText('1/2');
    await cards.nth(1).getByRole('button', {name: 'Next response branch'}).click();
    await expect(cards.nth(1).getByText('Answer to Second reply', {exact: true})).toBeVisible();
    await expect(branch(cards.nth(1))).toHaveText('2/2');

    // Editing the question and asking again adds a branch, like chat edits.
    await cards.first().getByRole('button', {name: 'Edit this question'}).click();
    const editor = cards.first().getByRole('textbox', {name: 'Edit question about highlighted text'});
    await editor.fill('Explain it differently');
    await editor.press('Enter');
    await expect(cards.first().getByText('Answer to Explain it differently', {exact: true})).toBeVisible();
    await expect(branch(cards.first())).toHaveText('2/2');
    await cards.first().getByRole('button', {name: 'Previous response branch'}).click();
    await expect(cards.first().getByText('Parent answer.', {exact: true})).toBeVisible();
    await expect(branch(cards.first())).toHaveText('1/2');
    assert.deepEqual(errors, []);
  });
}
