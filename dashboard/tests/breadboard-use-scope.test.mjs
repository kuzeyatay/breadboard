import assert from 'node:assert/strict';
import test from 'node:test';
import { breadboardUseCommandText } from '../src/lib/hermes/breadboard-use-intent.ts';

const ask = (text,surface,priorMessages) =>
  breadboardUseCommandText({text,surface,authenticated:true,priorMessages});
const surfaces = ['dashboard_terminal','garden_chat'];

const knowledge = [
  'Build the circuit on a breadboard. Fill in the questions of the worksheet.',
  'Check the minus sign in the formula using https://sample.example.org/force',
  'Read this page and explain the force diagram.',
  'Open the local file lab.md',
  'The garden gate is open. Why does this turn the lights on?',
  'Which books are worth reading? Use Breadboard tools and my course, verify chapter numbers, and suggest a first simulation.',
  'Please use your Breadboard tools where useful. Give me a short reading order.',
  'Use Breadboard to find the right chapter in the Garden and explain the proof.',
  'Use the Garden notes to show what happens when we open the switch.',
  'Select three topics from this Garden in the order I should learn them.',
  'Which type from the Garden is a good fit for an open loop?',
  'Use the displayed passage in “Chemistry — Breadboard” to explain the experiment.',
  'Is there a lighter open source browser?',
  'Summarize public browser documentation. Use links from the official site.',
  'From this page, is the word like acting as a verb?',
  'A channel can open in this diagram. Based on this page explain which way the charges go.',
  'Look at the figure on this website. If we open both valves at once what happens?',
  'Does this statement on the website make sense? The gates open slowly.',
  'Only explain the selected lines.\n\n(Asked about this highlighted passage: Open the browser and switch tabs.)',
  'Rewrite my notes in this Garden. Use an example and keep the headings.',
  'Find the notes in the Garden and select one example per topic.',
  'Use x for distance and y for cost. Derive the graph.',
  'Use X as the random variable. Is that different from x?',
  'Check whether the graph is increasing in x.',
  'From the plot, read the velocity profile at t = 4.',
  'Check the accuracy of this post https://x.com/example/status/1',
  'Verify what the page says about open access at https://example.org/about',
  'Summarize the post on Reddit about growing flowers.',
  'Use the local file lesson.md and select a paragraph.',
  'Outline a function called open in browser.ts.',
  'How do I open a new tab in Breadboard?',
  'Write to Jo about browser support. Do not open the browser.',
  'Do not use the browser. Look through the Garden instead.',
  'Tell me whether "open Garden" is a clear title.',
  'Please check my spelling. “Use my inbox on the website.”',
  'This explanation mentions how to use the browser. Give me a better title.',
  'The question says: open the tube. Use the garden examples to solve it.',
  'Which order would you teach plotting? Use your tools and never change my settings.',
  'Use the reading list, including [the PDF](/garden/dynamics?note=sources/graph). What kind of system is this?',
];
const controls = [
  'In my Garden, click the last entry in the sidebar',
  'In the browser, type this word into the search bar',
  'In my browser, select the temperature control',
  'Use the website from my last answer. Fill in the order details.',
  'Select the first result in Garden',
  'Open the account page and press subscribe', 'Turn on the voice assistant',
  'Open Garden', 'Use the browser to search for a train',
  'Use Breadboard to open the note in a new tab',
  'Close the current Breadboard tab',
  'Open a new tab in the browser and go to the library',
  'Use Breadboard to click the assistant button', 'Navigate to my Garden',
  'Please switch to the other browser tab', 'Go to the Garden tab',
  'I want you to search the browser for hotel rooms',
  'Can you open my course Garden?', 'In Breadboard, click the first note',
  'Could you turn off the startup chime?', 'Check my profile settings',
  'Show my profile page', 'Check my inbox on this website',
  'Fill in the address field on this page', 'Click the blue link on this page',
  'Read the first message in my inbox', 'Open my account on that website',
  'Click the second result at https://example.org',
  'Use the website I am signed in to and submit the draft',
  'Tell me the first post in my X feed', 'Open X', 'Post this on X',
  'Browse my Instagram profile', 'Bookmark this on Reddit',
  'Open the course website in Breadboard', 'Check my Outlook inbox',
  'Use the HLS downloader plugin in Breadboard',
  'Pick a chapter and then open the book in a new tab',
  'Please open [Garden](/garden/example)',
  'Open the browser, then read my Garden notes',
];

for (const [description,examples,automatic] of [
  ['knowledge, transformation or public reference', knowledge, false],
  ['app or account interaction', controls, true],
]) {
  test('Browser guidance follows the requested action for '+description,()=>{
    const misses = [];
    for (const text of examples) for (const surface of surfaces) {
      const selected=ask(text,surface);
      if (selected.automatic!==automatic || selected.text!==(automatic?'/breadboard-use '+text:text)) misses.push(text);
    }
    assert.deepEqual([...new Set(misses)],[]);
  });
}

test('a document name or quoted account action is not a request to operate a site', () => {
  const sources = [
    'Open chapter-two.pdf.', 'Open "notes.md"', 'Open report.v2.ipynb', 'Save the table as lab.csv',
    'Open the file C:\\notes\\demo.html', 'Read the book about how to open x.com',
    'Select an example from https://example.org for the essay.',
    'Translate “Check my Outlook messages” into Dutch.', 'Summarize this book about Outlook.',
    'Does Outlook let you check mail offline?',
  ];
  const sites = [
    'Go to https://example.org/chapter-two.pdf', 'Open portal.example.edu/report.md',
    'Browse the website notes.md', 'Visit example.org', 'Open the file in my browser',
    'Find the spreadsheet in my Outlook inbox.',
  ];
  for (const surface of surfaces) {
    for (const q of sources) assert.equal(ask(q,surface).automatic,false,q);
    for (const q of sites) assert.equal(ask(q,surface).automatic,true,q);
  }
});

test('continuing a control sequence requires both an adjacent interaction and an interface action', () => {
  for (const surface of surfaces) {
    const opening = {role:'user', content:'Open the browser and visit the course site.'};
    const history = [opening, {role:'assistant', content:'The course site is open.'}];
    for (const q of [
      'Switch tabs.', 'Select the second result.', 'Type "field".', 'Type physics in the text box',
      'Please select the blue one.', 'Set it to 3.', 'Scroll down.', 'Close the popup.',
    ]) assert.equal(ask(q,surface,history).automatic,true,q);
    for (const q of [
      'Select a textbook to read.', 'Now select an example from the Garden.',
      'Now turn this into an essay.', 'Select the key ideas and explain them.',
      'Please set a practice problem.', 'Set x to 2.', 'Reply in Dutch.',
      'Please switch to my sign convention.', 'Save the explanation in my notes.',
    ]) assert.equal(ask(q,surface,history).automatic,false,q);
    const continued = [...history,{role:'user',content:'Click the first entry.'}];
    const changed = [...history,{role:'user',content:'Explain the two competing models.'}];
    assert.equal(ask('Now select the second one',surface,continued).automatic,true);
    assert.equal(ask('Now select the second one',surface,changed).automatic,false);
    assert.equal(ask('Now select the second one',surface,[{role:'user',content:'Open the site in Firefox'}]).automatic,false);
  }
});

test('a recent study request is not a browser-control session',()=>{
  for (const surface of surfaces) {
    const followUp='Now select one.';
    for (const text of knowledge) {
      assert.equal(ask(followUp,surface,[{role:'user',content:text}]).automatic,false,text);
    }
    for (const text of ['/breadboard-use open the web app','Open Garden','Use the site I am logged in to and save the first post','Open a new tab']) {
      assert.equal(ask('Now click the first entry',surface,[{role:'user',content:text}]).automatic,true,text);
    }
  }
});
