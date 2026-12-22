import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import test from 'node:test';
import {build} from 'esbuild';
import {acquireGardenMutationLease} from '../src/lib/garden-mutation-lease-core.ts';
import {requestGardenDocumentWrite} from '../src/lib/garden-document-request.ts';
import {waitForGardenWrite} from '../src/lib/garden-write-wait.ts';

test('legacy saves and deletes retry only explicit busy responses and preserve revisions', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls.push({method: init.method, version: init.headers.get('If-Match'), body: init.body});
    if (calls.length % 2) return Response.json({code:'GARDEN_MUTATION_BUSY', retryable:true, retryAfterMs:5},
      {status:409, headers:{ETag:'"original"'}});
    return init.method === 'DELETE' ? new Response(null, {status:412}) :
      Response.json({revision:'changed',body:'Their version'}, {status:409});
  });
  const {signal} = new AbortController();
  const body = JSON.stringify({baseRevision:'original', body:'My version'});
  const save = await requestGardenDocumentWrite('/note', {method:'PATCH', body, signal});
  assert.equal((await save.json()).revision, 'changed');
  assert.equal(calls[1].body, body);
  const deletion = await requestGardenDocumentWrite('/note', {method:'DELETE', signal});
  assert.equal(deletion.status, 412);
  assert.equal(calls[3].version, '"original"');
  assert.equal(calls.length, 4);
});

test('cancelled admission stops waiting without acquiring a later write', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const waiting = waitForGardenWrite(() => {
    attempts++;
    throw Object.assign(new Error('occupied'), {code:'GARDEN_MUTATION_BUSY'});
  }, controller.signal);
  controller.abort();
  await assert.rejects(waiting, {name:'AbortError'});
  assert.equal(attempts, 1);
});

test('document revisions, no-op saves, ownership and frontmatter use the real mutation lease', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'quartz-editor-api-')), garden=path.join(root,'demo'); fs.mkdirSync(garden);
  const file=path.join(garden,'note.md'), original='---\r\ntitle: Original\r\n# hidden\r\ncustom:\r\n  title: Keep me\r\nsemanticHints: [one]\r\n---\r\n\r\n    Code\r\n'; fs.writeFileSync(file,original);
  const previous=process.env.QUARTZ_CONTENT_PATH; process.env.QUARTZ_CONTENT_PATH=root;
  let owner=true, publications=0;
  globalThis.__editorApiAuth=async(write)=>{if(write&&!owner)throw Object.assign(new Error('Read only'),{status:403});return {userId:owner?1:2,cluster:{id:1,slug:'demo',user_id:1}};};
  globalThis.__editorPublish=()=>{publications++;};
  t.after(()=>{fs.rmSync(root,{recursive:true,force:true});if(previous===undefined)delete process.env.QUARTZ_CONTENT_PATH;else process.env.QUARTZ_CONTENT_PATH=previous;delete globalThis.__editorApiAuth;delete globalThis.__editorPublish;});
  const lib=path.resolve(import.meta.dirname,'../src/lib');
  const previousDashboard = process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
  process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = path.resolve(lib, "../..");
  t.after(() => {
    if (previousDashboard === undefined) delete process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
    else process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = previousDashboard;
  });
  const oldSourceRoot = process.env.BREADBOARD_LEARN_SOURCE_ROOT;
  process.env.BREADBOARD_LEARN_SOURCE_ROOT=path.dirname(lib);
  await import('../scripts/learn-worker-import-hook.mjs');
  const {refreshClusterIndex}=await import('../src/lib/knowledge.ts');
  globalThis.__editorIndex=refreshClusterIndex;
  t.after(()=>{
    delete globalThis.__editorIndex;
    if (oldSourceRoot === undefined) delete process.env.BREADBOARD_LEARN_SOURCE_ROOT;
    else process.env.BREADBOARD_LEARN_SOURCE_ROOT = oldSourceRoot;
  });
  const stubs={
    'next/server':'export const NextResponse=Response;',
    '@/lib/server-auth':`export const requireOwnedClusterFromSlug=()=>globalThis.__editorApiAuth(true);export const requireReadableClusterFromSlug=()=>globalThis.__editorApiAuth(false);export const routeErrorResponse=e=>Response.json({error:e.message},{status:e.status??500});`,
    '@/lib/db':'export default {prepare:()=>({run:()=>({changes:1})})};',
    '@/lib/quartz-publish':'export async function publishQuartzAfterMutation(){globalThis.__editorPublish();}',
    '@/lib/garden-mutation-lease':`export * from ${JSON.stringify(path.join(lib,'garden-mutation-lease-core.ts'))};`,
    '@/lib/markdown-folder-title.ts':'export const markdownFolderTitle=()=>"Demo";',
    '@/lib/generated/quartz-reader.mjs':'export const renderQuartzDocument=async input=>({html:input.content});',
    '@/lib/knowledge':`import fs from 'node:fs';import path from 'node:path';export const normalizeTopicTags=tags=>tags;export const refreshClusterIndex=globalThis.__editorIndex;
      export const walkClusterMarkdown=root=>{const files=[];const walk=(dir,folder='')=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
        const filePath=path.join(dir,entry.name),relPath=folder?folder+'/'+entry.name:entry.name;
        if(entry.isDirectory()&&!entry.name.startsWith('.'))walk(filePath,relPath);
        else if(entry.isFile()&&entry.name.endsWith('.md'))files.push({entry:entry.name,filePath,relPath,folder});
      }};walk(root);return files;};`,
  };
  const bundle=await build({stdin:{contents:`export * from './app/api/documents/[slug]/route.ts';`,resolveDir:path.resolve(lib,'..'),loader:'ts'},bundle:true,platform:'node',format:'cjs',packages:'external',write:false,plugins:[{name:'api-fixture',setup(builder){
    builder.onResolve({filter:/.*/},args=>stubs[args.path]?{path:args.path,namespace:'fixture'}:args.path.startsWith('@/lib/')?{path:path.join(lib,args.path.slice(6).replace(/\.ts$/,'')+'.ts')}:undefined);
    builder.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path],loader:'ts',resolveDir:lib}));
  }}]});
  const module={exports:{}};new Function('require','module','exports',bundle.outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);
  const app=module.exports, params={params:Promise.resolve({slug:'note'})};
  const request=(method,body)=>new Request('http://localhost/api/documents/note?clusterSlug=demo',{method,...(body?{body:JSON.stringify(body)}:{})});
  const get=()=>app.GET(request('GET'),params).then(r=>r.json());
  // Imported source notes commonly share their garden's name (Circuits.pdf
  // in Circuits). Every accepted address must still identify that note.
  fs.mkdirSync(path.join(garden,'sources'));
  const sameName=path.join(garden,'sources/demo.md');
  fs.writeFileSync(sameName,'---\ntitle: Demo.pdf\n---\n\nThe saved source.');
  for(const slug of ['demo','sources/demo','demo/sources/demo','garden/demo/sources/demo.md',encodeURIComponent('sources/demo')]){
    const target={params:Promise.resolve({slug})};
    const response=await app.GET(new Request('http://localhost/api/documents/'+encodeURIComponent(slug)+'?clusterSlug=demo&render=1'),target);
    assert.equal(response.status,200,await response.clone().text());
    const source=await response.json();assert.equal(source.title,'Demo.pdf');assert.match(source.reader.html,/The saved source/);
    assert.equal((await app.PATCH(request('PATCH',{baseRevision:source.revision,body:source.body}),target)).status,200);
  }
  const first=await get();assert.equal(first.canEdit,true);assert.equal(first.body,'    Code\r\n');assert.ok(first.revision);
  assert.equal((await app.PATCH(request('PATCH',{baseRevision:first.revision,body:first.body}),params)).status,200);assert.equal(publications,0);assert.equal(fs.readFileSync(file,'utf8'),original);
  const writes=await Promise.all(['One','Two'].map(body=>app.PATCH(request('PATCH',{baseRevision:first.revision,body}),params)));
  assert.deepEqual(writes.map(r=>r.status).sort(),[200,409]);assert.equal(publications,1);
  const conflict=await writes.find(r=>r.status===409).json();assert.equal(conflict.body,'One');assert.notEqual(conflict.revision,first.revision);
  const latest=await get();assert.equal(latest.revision,conflict.revision);
  assert.equal((await app.PATCH(request('PATCH',{baseRevision:latest.revision,title:'Changed',tags:['new']}),params)).status,200);
  const final=fs.readFileSync(file,'utf8');assert.match(final,/# hidden\r\ncustom:\r\n  title: Keep me/);assert.ok(final.endsWith('\r\n\r\nOne'));

  // Hold a real async disk write open. The original remains readable and
  // another page in the same Garden can commit without waiting for it.
  const firstWrite = Promise.withResolvers(), resume = Promise.withResolvers();
  const write = fs.promises.writeFile;
  const stage = t.mock.method(fs.promises, 'writeFile', async (target, data, options) => {
    if (typeof data === 'string' && data.endsWith('Held save')) {
      firstWrite.resolve();
      await resume.promise;
    }
    return write(target, data, options);
  });
  const held = app.PATCH(request('PATCH', {body: 'Held save'}), params);
  try {
    await Promise.race([firstWrite.promise, held.then(() => assert.fail('save bypassed concurrent staging'))]);
    assert.equal(fs.readFileSync(file, 'utf8'), final);
    const parallel = await app.PATCH(request('PATCH', {body: 'Independent save'}), {params: Promise.resolve({slug:'sources/demo'})});
    assert.equal(parallel.status, 200);
    assert.ok(fs.readFileSync(sameName, 'utf8').endsWith('Independent save'));
    assert.equal(fs.readFileSync(file, 'utf8'), final);
  } finally {
    resume.resolve();
    stage.mock.restore();
  }
  assert.equal((await held).status, 200);
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('Held save'));
  const burst = Array.from({length: 8}, (_, i) => 'sibling-' + i);
  for (const slug of burst) fs.writeFileSync(path.join(garden, slug + '.md'), 'Before');
  const burstSaves = await Promise.all(burst.map(slug =>
    app.PATCH(request('PATCH', {body: 'Updated ' + slug, title: 'Title ' + slug}), {params: Promise.resolve({slug})})));
  const index = fs.readFileSync(path.join(garden, '_index.md'), 'utf8');
  for (const [i, slug] of burst.entries()) {
    assert.equal(burstSaves[i].status, 200, await burstSaves[i].text());
    assert.ok(fs.readFileSync(path.join(garden, slug + '.md'), 'utf8').endsWith('Updated ' + slug));
    assert.ok(index.includes('Title ' + slug), index);
  }

  const blocker = acquireGardenMutationLease(garden, 'change-folder');
  const queued = app.PATCH(request('PATCH', { body: 'Queued save' }), params);
  setTimeout(() => blocker.release(), 80);
  assert.equal((await queued).status, 200);
  const afterQueue = fs.readFileSync(file, 'utf8');
  assert.ok(afterQueue.endsWith('Queued save'));
  assert.equal(fs.readdirSync(garden).some(name => name.startsWith('.garden-save-')), false);
  owner=false;assert.equal((await get()).canEdit,false);
  assert.equal((await app.PATCH(request('PATCH',{body:'Forbidden'}),params)).status,403);
  assert.equal((await app.POST(request('POST',{fragments:[]}),params)).status,403);assert.equal(fs.readFileSync(file,'utf8'),afterQueue);
  assert.equal((await app.DELETE(request('DELETE'),params)).status,403);
  owner=true;
  assert.equal((await app.DELETE(new Request(request('DELETE'), {headers:{'If-Match':'"stale"'}}), params)).status, 412);
  assert.equal(fs.readFileSync(file, 'utf8'),afterQueue);
  const deleted=await app.DELETE(request('DELETE'),params);
  assert.equal(deleted.status,200);
  assert.deepEqual((await deleted.json()).deletedPaths,['note.md']);
  assert.equal(fs.existsSync(file),false);
  const sameNameDelete=await app.DELETE(request('DELETE'),{params:Promise.resolve({slug:'sources/demo'})});
  assert.equal(sameNameDelete.status,200);
  assert.deepEqual((await sameNameDelete.json()).deletedPaths,['sources/demo.md']);
  assert.equal(fs.existsSync(sameName),false);

  await t.test('new notes render before publication regardless of text or embed size', async () => {
    const render = async body => {
      fs.writeFileSync(file, '---\ntitle: Large note\n---\n\n' + body);
      const url = 'http://localhost/api/documents/note?clusterSlug=demo&render=1';
      const response = await app.GET(new Request(url), params);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.reader.title, 'Large note');
      assert.equal(result.reader.slug, 'demo/note');
      assert.ok(result.reader.html.includes('End of note'));
      return result.reader.html;
    };
    const prose = await render(('A paragraph. '.repeat(200) + '\n\n').repeat(125) + 'End of note');
    assert.ok(prose.includes('quartz-deferred-block'));
    const frame = '<iframe title="Chart" sandbox="allow-scripts" src="data:text/html;base64,' +
      Buffer.from('<p>Plot</p><!--' + 'x'.repeat(130_000) + '-->').toString('base64') + '"></iframe>\n\n';
    const charts = await render(frame.repeat(26) + 'End of note');
    assert.equal(charts.split('<iframe').length - 1, 26);
    assert.equal((await get()).reader, undefined, 'Opening the editor does not request rendering');
  });
});
