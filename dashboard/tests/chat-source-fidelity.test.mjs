import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-chat-source-'));
process.env.BREADBOARD_DATA_DIR = root;
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'server-only') return { url: 'data:text/javascript,export {};', shortCircuit: true };
  if (/^\.{1,2}\//.test(specifier) && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (fs.existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
  }
  if (specifier.startsWith('@/')) {
    const candidate = new URL(`../src/${specifier.slice(2)}${path.extname(specifier) ? '' : '.ts'}`, import.meta.url);
    if (fs.existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Document preparation must not call a model or service'); };
const { default: db } = await import('../src/lib/db.ts');
const { ensureDocumentSource, documentSkillContext } = await import('../src/lib/document-skills/service.ts');
const { documentExcerpt, compactSourceIndex } = await import('../src/lib/document-skills/reading.ts');
const { readSkillFile, listSkillFiles, findSkillBySlug } = await import('../src/lib/document-skills/store.ts');
const { prepareDocumentContext } = await import('../src/lib/document-skills/turn.ts');
const { hermesPromptText } = await import('../src/lib/agent-runtime/hermes-prompt.ts');
const { pdfViewContext } = await import('../src/lib/pdf-assistant.ts');
const { markGardenReading } = await import('../src/lib/reader-markdown.ts');
after(() => { globalThis.fetch = originalFetch; db.close(); hooks.deregister(); fs.rmSync(root, { recursive: true, force: true }); });

db.prepare('INSERT INTO users(id,username,email,password_hash) VALUES(1,?,?,?)').run('source-reader', 'reader@example.test', 'unused');

test('a long source is recoverable byte-for-byte, including equations and chunk boundaries, without model calls', () => {
  const text = '# First chapter\n\n' + 'An exact derivation: $Y(s)=X(s)H(s)$. 😀\r\n'.repeat(3000) + '\n# Last chapter\nFinal proof.\n';
  const input = { userId: 1, title: 'Source', text, origin: { kind: 'upload', fileName: 'source.pdf' } };
  const record = ensureDocumentSource(input);
  const chunks = listSkillFiles(record.slug).filter(file => file.path.startsWith('source/')).map(file => readSkillFile(record.slug, file.path));
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every(chunk => chunk.length <= 18_000 && chunk.isWellFormed()));
  assert.equal(record.status, 'ready');
  assert.equal(findSkillBySlug(1, record.slug).chapterCount, chunks.length);
  assert.equal(findSkillBySlug(2, record.slug), null, 'other users cannot read the source');
  assert.equal(ensureDocumentSource(input).slug, record.slug, 'unchanged sources reuse the same exact index');
  assert.notEqual(ensureDocumentSource({ ...input, text: text + 'Updated.' }).slug, record.slug);
  assert.match(documentSkillContext([record]), /index is not the source itself/i);
});

test('a long source index keeps page gaps and middle headings while avoiding repeated file paths',()=>{
  const pages=Array.from({length:360},(_,i)=>'## Page '+(i<180?i+1:i+2)+'\n'+
    (i===199?'## Hidden premise\n':'')+'Page content. '.repeat(24));
  const source=ensureDocumentSource({userId:1,text:pages.join('\n\n'),title:'Lecture notes',
    origin:{kind:'upload',fileName:'Lecture.pdf'}});
  const full=readSkillFile(source.slug,'SKILL.md');
  const compact=compactSourceIndex(full);
  assert.ok(compact && compact.length<full.length/3);
  assert.match(compact,/Hidden premise/);
  assert.match(compact,/180,182|180\n\d+ p182/);
  assert.match(compact,/361/);
  assert.match(compact,/source\/part-0001\.md/);
  const prompt=documentSkillContext([source]);
  assert.ok(prompt.includes(compact));
  assert.doesNotMatch(prompt,/Readable files:|@0: Page 1/);
  assert.equal(compactSourceIndex('# Hand-written index\n'+full),undefined);
  assert.equal(compactSourceIndex(full.replace('part-0001','part-0999')),undefined);
});

test('a range suffices for unlabelled chunks and never hides a sparse heading',()=>{
  const header='# Source index: log\n\nThese files contain the exact extracted source text.';
  const parts=Array.from({length:940},(_,i)=>'- source/part-'+String(i+1).padStart(4,'0')+'.md: characters '+i+'–'+(i+1));
  const project=()=>compactSourceIndex([header,...parts].join('\n\n'));
  const range=project();
  assert.ok(range.length<360);
  assert.match(range,/source\/part-0001\.md through source\/part-0940\.md/);
  assert.match(range,/SKILL\.md/);
  assert.doesNotMatch(range,/0100|0620/);
  parts[619]+='\n  - @619: Page 73\n  - @626: The night shift';
  const sparse=project();
  assert.match(sparse,/0620 p73 The night shift/);
  assert.match(sparse,/Unlisted parts continue/);
  assert.ok(sparse.length<560);
});

test('each compact address reaches its full index entry and continuation without splitting Unicode',()=>{
  const header='# Source index: large\n\nThese files contain the exact extracted source text.';
  const parts=Array.from({length:85},(_,i)=>'- source/part-'+String(i+1).padStart(4,'0')+'.md: characters '+i+'–'+(i+1)+
    '\n  - @'+i+': Page '+(i+1)+'\n  - @'+i+': A real heading with Unicode 🎻. '+('Background '.repeat(28)));
  const full=[header,...parts].join('\n\n');
  const nav=compactSourceIndex(full);
  assert.ok(nav.length<5500);
  const addresses=[...nav.matchAll(/^(\d+) p\d+ @(\d+)$/gm)];
  assert.equal(addresses.length,parts.length);
  for (const [,file,offset] of addresses) {
    const piece=documentExcerpt(full,Number(offset));
    assert.ok(piece.content.startsWith(parts[Number(file)-1]));
  }
  const text='a'.repeat(23999)+'🎻'+full;
  for (const invalid of [-1,24000,NaN,'1',text.length+1,3.8]) assert.equal(documentExcerpt(text,invalid),null);
  let rebuilt='',offset=0;
  do {
    const part=documentExcerpt(text,offset);
    assert.ok(part.content.isWellFormed() && part.content.length<=24000);
    assert.equal(part.truncated,part.nextOffset!==null);
    assert.equal(part.offset,rebuilt.length);
    rebuilt+=part.content;
    offset=part.nextOffset;
  } while (offset!==null);
  assert.equal(rebuilt,text);
});

test('chat preparation keeps a chapter inline and indexes a whole book with no provider dependency', async () => {
  const chapter = { type: 'text', name: 'chapter.pdf', text: 'Source reasoning. '.repeat(2500) };
  const book = { type: 'text', name: 'book.pdf', text: 'Full source. '.repeat(10000) };
  const prepared = await prepareDocumentContext({ userId: 1, attachments: [chapter, book] });
  assert.deepEqual(prepared.inlineAttachments, [chapter]);
  assert.equal(prepared.records.length, 1);
  const record = prepared.records[0];
  assert.equal(listSkillFiles(record.slug).filter(file => file.path.startsWith('source/')).map(file => readSkillFile(record.slug, file.path)).join(''), book.text);
  assert.deepEqual(prepared.warnings, []);
});

test('PDF follow-ups keep the current page and index a textbook without resending its full text', async () => {
  const book = { type: 'document', context: 'pdf', name: 'calculus.pdf', format: 'pdf',
    blobId: 'doc_calculus', byteSize: 10_000_000, figures: [],
    text: Array.from({ length: 1200 }, (_, i) => `[[Page ${i + 1}]]\n${'Exact textbook material. '.repeat(130)}\n`).join('\n') };
  const page = pdfViewContext({ title: book.name, pageCount: 1200, pageNumber: 948,
    pages: [948], text: 'The enclosed charge is the net charge inside the closed surface.' });
  const image = { type: 'image', context: 'pdf', name: 'Current PDF view.png', dataUrl: 'data:image/png;base64,cGFnZQ==' };
  const attachments = [page, book, image];
  const originalText = book.text;
  const first = await prepareDocumentContext({ userId: 1, attachments });
  const followup = await prepareDocumentContext({ userId: 1, attachments });
  assert.equal(first.records.length, 1);
  assert.equal(followup.records[0].slug, first.records[0].slug, 'follow-ups reuse the existing source');
  assert.deepEqual(followup.inlineAttachments.map(item => item.name), attachments.map(item => item.name));
  assert.equal(followup.inlineAttachments[0], page);
  assert.equal(followup.inlineAttachments[2], image);
  assert.equal(followup.inlineAttachments[1].blobId, book.blobId);
  const prompt = hermesPromptText('what is q enclosed here?', followup.inlineAttachments);
  assert.ok(prompt.length + followup.context.length < 100_000, 'a page question must not carry millions of characters');
  assert.match(prompt, /what is q enclosed here/);
  assert.match(prompt, /net charge inside the closed surface/);
  assert.ok(prompt.includes(first.records[0].slug));
  assert.equal(listSkillFiles(first.records[0].slug).filter(file => file.path.startsWith('source/'))
    .map(file => readSkillFile(first.records[0].slug, file.path)).join(''), originalText);
  assert.equal(book.text, originalText, 'preparation must not mutate the stored reading');
});

test('the model gets converted Markdown once while the original PDF, page chip and view are unchanged', async () => {
  const pdf={type:'document', context:'pdf', name:'lecture.pdf', blobId:'doc_original', format:'pdf',
    text:markGardenReading('[[Page 1]]\nSource chapter.\n\n[[Page 2]]\n## Unit response\nF_d(x_0)=x(d).',true)};
  const view=pdfViewContext({title:pdf.name,pageNumber:2,pages:[2],text:'NOISY_PDF_TEXT',capturedAt:'2026-03-01'});
  const pixels={type:'image',context:'pdf',name:'View',dataUrl:'data:image/png;base64,cGFnZQ=='};
  const originals=[view,pdf,pixels];
  const original=structuredClone(originals);
  const prepared=await prepareDocumentContext({userId:1,attachments:originals});
  const wire=hermesPromptText('Which equation?',prepared.inlineAttachments);
  assert.deepEqual(originals,original);
  assert.deepEqual(prepared.inlineAttachments[2],pixels);
  assert.equal(prepared.inlineAttachments[1].blobId,pdf.blobId);
  assert.match(wire,/name="lecture.md"/);
  assert.doesNotMatch(wire,/NOISY_PDF_TEXT|name="lecture.pdf"|breadboard:garden-markdown/);
  assert.equal(wire.split('F_d(x_0)=x(d).').length,2);
  const unmatched=await prepareDocumentContext({userId:1,attachments:[view,{...pdf,text:'Other source'}]});
  assert.deepEqual(unmatched.inlineAttachments,[view,{...pdf,text:'Other source'}]);
  const withoutPages=await prepareDocumentContext({userId:1,attachments:[view,{...pdf,text:markGardenReading('A chapter with no page labels',false)}]});
  assert.match(withoutPages.inlineAttachments[0].text,/NOISY_PDF_TEXT/);
  assert.match(withoutPages.inlineAttachments[1].text,/Page boundaries were not recorded/);
});

test('uploads project only marked readings into Markdown even next to an unrelated PDF view', async()=>{
  const a={type:'document', name:'Renamed.pdf', format:'pdf', blobId:'doc_manual',
    text:markGardenReading('[[Page 1]]\nM=I-O',true)};
  const b={type:'document', name:'Other.pdf', format:'pdf', blobId:'doc_other',text:'Other course'};
  const view=pdfViewContext({title:'Different.pdf',pageNumber:1,pages:[1],text:'Live page in reader.'});
  const prepared=await prepareDocumentContext({userId:1,attachments:[view,a,b]});
  const wire=hermesPromptText('compare them',prepared.inlineAttachments);
  assert.match(wire,/Live page in reader\./);
  assert.match(wire,/name="Renamed.md"[\s\S]+## Page 1\nM=I-O/);
  assert.doesNotMatch(wire,/breadboard:garden-markdown/);
  assert.deepEqual(prepared.inlineAttachments[2],b);
  assert.equal(prepared.inlineAttachments[1].blobId,a.blobId);
  assert.equal(a.name,'Renamed.pdf');
});

test('an embedded Garden page uses only its own converted Markdown and retains a live fallback', async t => {
  const old=process.env.QUARTZ_CONTENT_PATH;
  const content=path.join(root,'books');
  process.env.QUARTZ_CONTENT_PATH=content;
  t.after(()=>{if(old===undefined)delete process.env.QUARTZ_CONTENT_PATH;else process.env.QUARTZ_CONTENT_PATH=old});
  fs.mkdirSync(path.join(content,'signals/assets'),{recursive:true});
  fs.mkdirSync(path.join(content,'signals/sources'));
  fs.writeFileSync(path.join(content,'signals/assets/course.pdf'),'original');
  fs.writeFileSync(path.join(content,'signals/sources/course.md'),'---\nsource_pdf: "/signals/assets/course.pdf"\n---\n## Summary\nOVERCLAIM\n## Source material\n## Page 1\nEarlier.\n## Page 2\n# Circuit\nCurrent j enters terminal P.');
  const view=pdfViewContext({title:'Lecture',documentSlug:'course',pageNumber:2,pages:[2],text:'Plain embedded text',documentAttached:'page-only'});
  const run=async clusterSlug=>(await prepareDocumentContext({userId:1,attachments:[view],garden:{clusterSlug,selectedDocumentSlugs:[]}})).inlineAttachments[0].text;
  const result=await run('signals');
  assert.match(result,/Markdown for PDF page 2/);
  assert.match(result,/Current j enters terminal P/);
  assert.doesNotMatch(result,/OVERCLAIM|Earlier|Plain embedded text/);
  assert.equal(await run('other'),view.text);
});

test('a late Markdown page travels once with its exact part address, even for long, incomplete slide decks', async () => {
  const { directReaderAttachments } = await import('../src/lib/reader-markdown.ts');
  const { prepareReaderAttachments } = await import('../src/lib/pdf-garden-reading.ts');
  const page=pdfViewContext({title:'Deck',pageCount:700,pageNumber:610,pages:[610],text:'NOISY_PDF_TEXT'});
  const deck=Array.from({length:700},(_,i)=>`[[Page ${i+1}]]\n`+
    (i===609 ? '## Receiver\nThe voltage u_i(t) belongs to the receiver.'
      : i===500 ? '[This page has not been transcribed. Read it from the original PDF if needed.]'
      : 'Some unrelated page. '.repeat(30))).join('\n\n');
  const source={type:'document',context:'pdf',name:'Deck.pdf',format:'pdf',blobId:'doc_deck',
    text:markGardenReading(deck+'\n\n[Document reading incomplete: 501 missing]',true)};
  const attachments=[page,source];
  const first=await prepareDocumentContext({userId:1,attachments});
  const wire=hermesPromptText('whose voltage?',first.inlineAttachments)+first.context;
  assert.ok(wire.length<2200,wire.length);
  assert.equal(wire.split('u_i(t)').length,2);
  assert.doesNotMatch(wire,/NOISY_PDF_TEXT|unrelated page/);
  assert.match(wire,/Some pages are missing/);
  const part=wire.match(/Page 610 starts in (source\/part-\d+\.md)/)?.[1];
  assert.match(readSkillFile(first.records[0].slug,part),/## Page 610\n## Receiver\nThe voltage/);
  const direct=directReaderAttachments(await prepareReaderAttachments({attachments}));
  assert.match(direct[0].text,/u_i\(t\)/);
  assert.equal(direct[1].blobId,source.blobId);
  assert.doesNotMatch(direct[1].text,/unrelated page/);
  const whole=await prepareReaderAttachments({attachments:[{...page,pdfPage:{...page.pdfPage,wholeDocument:true}},source]});
  assert.match(directReaderAttachments(whole)[1].text,/## Page 700/);
  const missing=pdfViewContext({title:'Deck',pageNumber:501,pages:[501],text:'Visible diagram'});
  const partial=await prepareDocumentContext({userId:1,attachments:[missing,source]});
  assert.match(partial.inlineAttachments[0].text,/Visible diagram/);
});

test('an unnumbered conversion follows the visible passage without attributing it to a PDF page', async () => {
  const view=pdfViewContext({title:'Unpaged',pageNumber:88,pages:[88],text:'Capacitance versus thickness'});
  const source={type:'document',context:'pdf',name:'Unpaged.pdf',format:'pdf',blobId:'doc_unpaged',
    text:markGardenReading('Introduction only\n'.repeat(800)+'Capacitance versus thickness varies as one over d.',false)};
  const prepared=await prepareDocumentContext({userId:1,attachments:[view,source]});
  assert.match(prepared.inlineAttachments[0].text,/unpaginated[\s\S]+one over d/);
  assert.doesNotMatch(prepared.inlineAttachments[0].text,/Markdown for PDF page/);
});

test('documents and text attachments share the inline budget', async () => {
  const attachments = [
    { type: 'document', name: 'first.docx', format: 'docx', blobId: 'doc_first', text: 'A'.repeat(35_000) },
    { type: 'text', name: 'second.txt', text: 'B'.repeat(35_000) },
    { type: 'document', name: 'third.pdf', format: 'pdf', blobId: 'doc_third', text: 'C'.repeat(35_000) },
  ];
  const prepared = await prepareDocumentContext({ userId: 1, attachments });
  assert.equal(prepared.records.length, 2);
  assert.equal(prepared.inlineAttachments[0], attachments[0]);
  assert.ok(hermesPromptText('Compare these sources', prepared.inlineAttachments).length < 61_000);
});

test('an unavailable source store never falls back to sending an oversized document', async () => {
  const unavailable = path.join(root, 'not-a-directory');
  fs.writeFileSync(unavailable, 'occupied');
  process.env.BREADBOARD_DATA_DIR = unavailable;
  try {
    await assert.rejects(prepareDocumentContext({ userId: 1, attachments: [
      { type: 'document', name: 'unavailable.pdf', format: 'pdf', blobId: 'doc_unavailable', text: 'Unavailable source. '.repeat(10_000) },
    ] }), /unavailable\.pdf.*[Rr]etry/);
  } finally { process.env.BREADBOARD_DATA_DIR = root; }
});

test('the source index exposes middle headings and later applications, preserving exact source chunks', () => {
  const text = '## Page 1\n-> Feedback\n' + 'First application.\n'.repeat(750) +
    '\n## Page 12\n-> Weighted combination\n' + 'Derivation.\n'.repeat(900) +
    '\n## Page 43\n-> Another subject\n' + 'Other material.\n'.repeat(850) +
    '\n## Page 44\nA continued example.\n\n-> Precision application\nA later use of feedback.\n' +
    '\n```md\n## Fake heading inside an example\n```\n';
  const record = ensureDocumentSource({ userId: 1, title: 'Mixed lecture', text, origin: { kind: 'upload', fileName: 'lecture.pdf' } });
  const index = readSkillFile(record.slug, 'SKILL.md');
  for (const heading of ['Weighted combination', 'Another subject', 'Precision application']) assert.ok(index.includes(heading));
  assert.ok(!index.includes('Fake heading'));
  const part = index.split(/\n\n(?=- source\/)/).find(entry => entry.includes('Precision application'));
  const file = part.match(/source\/part-\d+\.md/)[0];
  assert.ok(readSkillFile(record.slug, file).includes('A later use of feedback.'));
  const offset = Number(index.match(/@(\d+): Precision application/)[1]);
  assert.equal(text.slice(offset, offset + 24), '-> Precision application');
  assert.equal(listSkillFiles(record.slug).filter(file => file.path.startsWith('source/')).map(file => readSkillFile(record.slug, file.path)).join(''), text);
});

test('dense source outlines stay bounded in context and retain every heading in a readable outline file', () => {
  const text = Array.from({ length: 2_000 }, (_, i) => `# T${i}\n`).join('');
  const record = ensureDocumentSource({ userId: 1, title: 'Dense', text, origin: { kind: 'upload', fileName: 'dense.md' } });
  const index = readSkillFile(record.slug, 'SKILL.md');
  assert.ok(index.length < 3_000);
  const outlinePages = [...index.matchAll(/outline\/part-\d+-\d+\.md/g)].map(match => readSkillFile(record.slug, match[0]));
  assert.ok(outlinePages.length > 1);
  assert.ok(outlinePages.every(page => page.length <= 24_000), 'every outline page fits in a document_skill_read response');
  const outlines = outlinePages.join('\n');
  for (let i = 0; i < 2_000; i++) assert.match(outlines, new RegExp(`: T${i}(?:\\n|$)`));
  assert.equal(listSkillFiles(record.slug).filter(file => file.path.startsWith('source/')).map(file => readSkillFile(record.slug, file.path)).join(''), text);
});
