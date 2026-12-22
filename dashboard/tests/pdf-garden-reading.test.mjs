import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { PDFDocument } from '@cantoo/pdf-lib';
import { convertedGardenDocument, gardenPdfReference, gardenPdfPageReadings, readGardenPdfPages, readGardenPdfSource, uploadedGardenPdfSource } from '../src/lib/pdf-garden-reading.ts';
import { readPdfAttachment, readPdfWithConversion } from '../src/lib/pdf-attachment-reader.ts';
import { pagedGardenReading, unpagedGardenReading } from '../src/lib/reader-markdown.ts';

test('PDF source references stay same-origin and reject escaped paths', () => {
  const request = new Request('http://localhost/api/chat-attachments/documents', {headers:{referer:'http://localhost/gardens/circuits/pdf/circuits'}});
  assert.deepEqual(gardenPdfReference(request), {clusterSlug:'circuits',documentSlug:'circuits'});
  assert.deepEqual(gardenPdfReference(request, '/api/documents/circuits/source-pdf?clusterSlug=circuits'), {clusterSlug:'circuits',documentSlug:'circuits'});
  for (const url of ['https://elsewhere/gardens/circuits/pdf/circuits','/api/documents/%252e%252e/source-pdf?clusterSlug=circuits','/api/documents/circuits/source-pdf?clusterSlug=..','/gardens/a%2fb/pdf/circuits']) assert.equal(gardenPdfReference(request,url),null);
  const desktop = new Request('http://localhost:56469/api/chat-attachments/documents', {headers:{host:'127.0.0.1:56469',referer:'http://127.0.0.1:56469/gardens/circuits/pdf/circuits'}});
  assert.deepEqual(gardenPdfReference(desktop), {clusterSlug:'circuits',documentSlug:'circuits'});
  assert.equal(gardenPdfReference(desktop,'http://elsewhere/gardens/circuits/pdf/circuits'),null);
  assert.deepEqual(gardenPdfReference(desktop,'/garden/course?note=sources%2Fnotes'),{clusterSlug:'course',documentSlug:'notes'});
  assert.equal(gardenPdfReference(desktop,'/garden/course?note=sources%2F..%2Fnotes'),null);
  const forwarded = new Request('http://localhost:3000/api/upload', {headers:{'x-forwarded-host':'breadboard.test','x-forwarded-proto':'https'}});
  assert.deepEqual(gardenPdfReference(forwarded,'https://breadboard.test/gardens/circuits/pdf/circuits'), {clusterSlug:'circuits',documentSlug:'circuits'});
});

test('a renamed upload can use one owner-linked conversion, never a guess by name or size', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pdf-links-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'renamed.pdf');
  for (const slug of ['a','b','c']) {
    fs.mkdirSync(path.join(root,slug,'sources'),{recursive:true});
    fs.mkdirSync(path.join(root,slug,'assets'));
    const name=slug==='b'?'notes-source-2.pdf':'notes-source.pdf';
    fs.writeFileSync(path.join(root,slug,'assets',name),slug==='c'?'DOC_B':'DOC_A');
    fs.writeFileSync(path.join(root,slug,'sources/notes.md'),`---\nsource_pdf: "/${slug}/assets/${name}"\n---\n## Source material\n## Page 1\nFile ${slug}`);
  }
  fs.writeFileSync(file,'DOC_A');
  const read=(...ownedSlugs)=>uploadedGardenPdfSource({filePath:file,contentPath:root,ownedSlugs});
  assert.equal(await read('c','missing','../a'),null);
  assert.equal((await read('a','c')).pages[1],'File a');
  assert.equal((await read('b')).pages[1],'File b');
  assert.equal(await read('a','b'),null,'conflicting conversions');
  fs.writeFileSync(file,'DOC_C');
  assert.equal(await read('a','b','c'),null);
});

test('ordinary uploads follow the declared asset under renamed and nested source notes',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pdf-source-ids-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'own/sources/nested'),{recursive:true});
  fs.mkdirSync(path.join(root,'own/assets'));
  const file=path.join(root,'upload.pdf');
  const asset=path.join(root,'own/assets/old-name-source.pdf');
  fs.writeFileSync(file,'FIRST'); fs.writeFileSync(asset,'FIRST');
  fs.writeFileSync(path.join(root,'own/assets/other.pdf'),'OTHER');
  const note=(link,body)=>`---\nsource_pdf: /own/assets/other.pdf\nsearchable_pdf: "/own/assets/${link}"\n---\n## Source material\n## Page 1\n${body}`;
  fs.writeFileSync(path.join(root,'own/sources/old-name.md'),note('other.pdf','Wrong file'));
  fs.writeFileSync(path.join(root,'own/sources/nested/new-title.md'),note('old-name-source.pdf','Correct file'));
  const read=()=>uploadedGardenPdfSource({filePath:file,contentPath:root,ownedSlugs:['own']});
  assert.equal((await read()).pages[1],'Correct file');
  fs.writeFileSync(path.join(root,'own/sources/duplicate.md'),note('old-name-source.pdf','Second note'));
  assert.equal(await read(),null,'do not choose between notes for one asset');
});

test('a saved PDF can upgrade to converted Markdown and add one OCR page without losing the conversion',async()=>{
  const pdf=await PDFDocument.create(); pdf.addPage();pdf.addPage().drawRectangle({width:120,height:100});
  const data=await pdf.save();
  const first=await readPdfWithConversion(data.slice(),{
    saved:'[[Page 1]]\nold embedded text',converted:{pages:{1:'$x_0$ is fixed.'},unpaged:''},
    currentPage:1,ocrPages:[],transcribe:async()=>assert.fail('unrequested OCR'),
  });
  assert.ok(pagedGardenReading(first.text));
  assert.match(first.text,/\$x_0\$ is fixed/);
  assert.doesNotMatch(first.text,/old embedded text/);
  const calls=[];
  const second=await readPdfWithConversion(data.slice(),{saved:first.text,ocrPages:[2],currentPage:2,
    transcribe:async(_,page)=>{calls.push(page);return 'Diagram of x.';}});
  assert.deepEqual(calls,[2]);
  assert.ok(pagedGardenReading(second.text));
  assert.match(second.text,/\$x_0\$ is fixed\.\n\n\[\[Page 2\]\]\nDiagram of x\./);
  assert.equal((await readPdfWithConversion(new Uint8Array(),{saved:second.text})).text,second.text);
  const plain=await readPdfWithConversion(new Uint8Array(),{converted:{pages:{},unpaged:'Unnumbered chapter.'}});
  assert.ok(unpagedGardenReading(plain.text));
});

test('saved page OCR excludes generated summaries and ignores headings inside code fences', () => {
  assert.deepEqual(gardenPdfPageReadings('---\ntitle: scan\n---\n## Summary\nNot source OCR.\n## Page 1\nVoltage.\n```\n## Page 9\n```\n## Page 2\nCurrent.\n## Concepts\nNot source OCR.'), {1:'Voltage.\n```\n## Page 9\n```',2:'Current.'});
});

test('converted pages retain slide titles, math and captions, and exclude site-generated prose', () => {
  const converted = convertedGardenDocument([
    '## Summary','Summary to exclude.','## Page 8','NOT AN ORIGINAL','## Source material',
    '## Page 1','# A slide title','## A section','q = Cv','## Page 2','### A caption','v = 2',
    '## Page 3','![No actual text](image.png)','## Source','[link](book.pdf)',
  ].join('\r\n'));
  assert.deepEqual(converted.pages,{1:'# A slide title\n## A section\nq = Cv',2:'### A caption\nv = 2'});
  assert.equal(converted.unpaged,'');
  assert.deepEqual(gardenPdfPageReadings('# Page 1\nOriginal\n# Page 2\nMore'),{1:'Original',2:'More'});
  const primary='## Source material\n## Page 1\n# Result\nV=4V\n';
  for(const extra of ['## AnyDoc cross-check\n## Page 1\nV=44V','## Source snapshots\n![Page 1](page.png)\n## AnyDoc cross-check\nMore']){
    assert.deepEqual(gardenPdfPageReadings(primary+extra),{1:'# Result\nV=4V'});
  }
  assert.deepEqual(gardenPdfPageReadings('# Page 1\nA\n# Page 1\nB'),{},'ambiguous labels cannot ground a page');
  assert.equal(convertedGardenDocument('## Summary\n'+ 'Generated. '.repeat(24)).unpaged,'');
  assert.equal(convertedGardenDocument('## Source material\nThis PDF did not contain text. There was not enough embedded text to build a Learning Map automatically.').unpaged,'');
});

test('import review findings cannot become the chapter or mask a failed conversion', () => {
  const notice = '## Source material\n> [!note] Document content to review\n> Inspect the reported page.\n' +
    '> - **Check** — hidden content. '.repeat(120);
  assert.equal(convertedGardenDocument(notice).unpaged, '');
  assert.equal(convertedGardenDocument(notice + '\n\nThere was not enough embedded text.').unpaged, '');
  const chapter = '> Ordinary quoted prose.\n\n' + 'Energy is measured in joules. '.repeat(8);
  const result = convertedGardenDocument(notice + '\n\n' + chapter);
  assert.ok(result.unpaged.endsWith(chapter.trim()));
  assert.match(result.unpaged, /flagged content for review/);
  assert.doesNotMatch(result.unpaged, /hidden content/);
});

test('a document without page labels is still readable as source Markdown, only when the file matches', t => {
  const contentPath=fs.mkdtempSync(path.join(os.tmpdir(),'pdf-markdown-'));
  t.after(()=>fs.rmSync(contentPath,{recursive:true,force:true}));
  const bytes=Buffer.from('exact bytes');
  const content='# Amplifier\n'+ 'The gain at DC is five. '.repeat(12);
  fs.mkdirSync(path.join(contentPath,'lab/assets'),{recursive:true});
  fs.mkdirSync(path.join(contentPath,'lab/sources'));
  fs.writeFileSync(path.join(contentPath,'lab/assets/lab.pdf'),bytes);
  fs.writeFileSync(path.join(contentPath,'lab/sources/slides.md'),'---\nsource_pdf: "/lab/assets/lab.pdf"\n---\n## Internal planning\nsummary.\n## Source material\n'+content+'\n## Source\n[link](lab.pdf)');
  const input={contentPath,clusterSlug:'lab',documentSlug:'slides-source-pdf',bytes};
  assert.equal(readGardenPdfSource(input).unpaged,content.trim());
  assert.equal(readGardenPdfSource({...input,bytes:Buffer.from('other bytes')}),null);
  assert.equal(readGardenPdfPages(input),null);
});

test('one broken formula fence cannot swallow the rest of a book or shift physical page labels', () => {
  const labels=[1,2,3,4,5,7,8,9,10,11,12];
  const book=['## Source material', ...labels.flatMap(page =>
    [`## Page ${page}`, `Source ${page}`, page===2 ? '```math' : '']),
    '## Source snapshots','## Page 1','A second transcription'].join('\n');
  const pages=gardenPdfPageReadings(book);
  assert.deepEqual(Object.keys(pages).map(Number),labels);
  assert.equal(pages[2], 'Source 2\n```math');
  assert.equal(pages[12], 'Source 12');
  assert.deepEqual(gardenPdfPageReadings(
    '## Source material\n## Page 1\nA\n```\n## Page 4\nB\n```\n## Page 2\nC\n## Page 3\nD'),
    {1:'A\n```\n## Page 4\nB\n```',2:'C',3:'D'});
});

test('a Garden scan reuses every saved page without calling OCR, only for matching PDF bytes', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pdf-garden-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const pdf=await PDFDocument.create();for(let n=1;n<=65;n++)pdf.addPage();const bytes=await pdf.save();
  fs.mkdirSync(path.join(root,'circuits/assets'),{recursive:true});fs.mkdirSync(path.join(root,'circuits/sources'));
  fs.writeFileSync(path.join(root,'circuits/assets/original.pdf'),bytes);
  const content='---\nsource_pdf: "/circuits/assets/original.pdf"\n---\n## Summary\nGenerated overview\n'+Array.from({length:65},(_,i)=>`## Page ${i+1}\nSaved handwritten circuit notes ${i+1}.`).join('\n');
  fs.writeFileSync(path.join(root,'circuits/sources/notes.md'),content);
  const input={contentPath:root,clusterSlug:'circuits',documentSlug:'notes',bytes};
  const pages=readGardenPdfPages(input);assert.equal(Object.keys(pages).length,65);assert.match(pages[39],/39/);
  assert.equal(readGardenPdfPages({...input,bytes:new Uint8Array([1,2,3])}),null,'same filename must not reuse unrelated OCR');
  assert.equal(readGardenPdfPages({...input,clusterSlug:'other'}),null);
  const upload=path.join(root,'upload.pdf');fs.writeFileSync(upload,bytes);
  assert.equal(Object.keys(readGardenPdfPages({...input,bytes:undefined,filePath:upload})).length,65,'an uploaded file on disk matches without loading it whole');
  const altered=Buffer.from(bytes);altered[altered.length-2]^=1;fs.writeFileSync(upload,altered);
  assert.equal(readGardenPdfPages({...input,bytes:undefined,filePath:upload}),null,'same-size different file must not reuse OCR');
  const fromPath=await readPdfAttachment(path.join(root,'circuits/assets/original.pdf'),{pageReadings:pages,transcribe:async()=>assert.fail('no OCR')});
  assert.equal(fromPath.pages,65);
  const result=await readPdfAttachment(bytes,{pageReadings:pages,transcribe:async()=>assert.fail('Saved Garden OCR must not trigger another OCR job')});
  assert.equal(result.pages,65);assert.deepEqual(result.ocrPages,[]);assert.equal(result.warning,'');
  assert.match(result.text,/\[\[Page 39\]\]\nSaved handwritten circuit notes 39/);
  assert.doesNotMatch(result.text,/Generated overview/);
});
