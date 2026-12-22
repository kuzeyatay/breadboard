import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { applyGardenRevision } from "../src/lib/garden-revision.ts";
import { markPageEdit } from "../src/lib/quartz-document-metadata.ts";
import sharp from "sharp";
import { PDFDocument, rgb } from '@cantoo/pdf-lib';

test("authorized Garden tools search, read returned paths, and paginate without the graph pipeline", async (t) => {
  // Exercise the real authoring imports using Next's extensionless TS resolution.
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    // This round trip verifies authorization, validation and durable writes;
    // derived renderer jobs have their own integration tests and outlive this DB.
    if (specifier === "./quartz-publish.ts" && /\/garden-(documents|filesystem)\.ts$/.test(context.parentURL ?? "")) {
      return { url: "data:text/javascript,export async function publishQuartzAfterMutation() {}", shortCircuit: true };
    }
    if (specifier === "../office/quartz-mirror.ts") {
      return { url: "data:text/javascript,export function scheduleOfficeMirrors() {}", shortCircuit: true };
    }
    if (specifier === "../spaces/local-file-links.ts") {
      return { url: "data:text/javascript,export function mirrorSpacesFileToLocal() {}", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const candidate = new URL(`../src/${specifier.slice(2)}${path.extname(specifier) ? "" : ".ts"}`, import.meta.url);
      if (fs.existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
    }
    if (/^\.{1,2}\//.test(specifier) && !path.extname(specifier) && context.parentURL?.startsWith("file:")) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (fs.existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-tool-roundtrip-"));
  process.env.BREADBOARD_DATA_DIR = root;
  process.env.QUARTZ_CONTENT_PATH = path.join(root, "content");
  process.env.BREADBOARD_EMBEDDINGS = "off";
  const { default: db } = await import("../src/lib/db.ts");
  const { executeGardenTool } = await import("../src/lib/hermes/garden-tools.ts");
  const { issueCapabilityToken } = await import("../src/lib/hermes/capability-token.ts");
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const userId = Number(db.prepare("INSERT INTO users (username,email,password_hash) VALUES (?,?,?)").run("reader", "reader@example.test", "unused").lastInsertRowid);
  const clusterId = Number(db.prepare("INSERT INTO clusters (user_id,name,slug) VALUES (?,?,?)").run(userId, "Course", "course").lastInsertRowid);
  const garden = path.join(root, "content/course");
  fs.mkdirSync(path.join(garden, "sources"), { recursive: true });
  fs.mkdirSync(path.join(garden, "empty-destination"));
  fs.writeFileSync(path.join(garden, "sources/guide.md"), `---\ntitle: "Study guide"\nknowledge_type: "source-document"\nsource_type: "pdf"\nsource_file: "guide.pdf"\ntopics: ${JSON.stringify(Array(500).fill("ignored metadata"))}\n---\n# Assessment\nAttendance is compulsory for four MAC laboratory exercises.\n`);
  const rawToken = issueCapabilityToken({ userId, gardenId: "course", surface: "garden_chat", hermesSessionId: "read-test", allowedTools: ["garden_search", "garden_get_page", "garden_list_files", "garden_get_source_figure"] });
  const search = await executeGardenTool({ rawToken, tool: "garden_search", args: { query: "compulsory MAC laboratory" } });
  const reads = t.mock.method(fs.promises, "readFile");
  try {
    const repeat = await executeGardenTool({ rawToken, tool: "garden_search", args: { query: "compulsory MAC laboratory" } });
    assert.equal(repeat.ok, true, repeat.error);
    assert.deepEqual(repeat.data.chunks, search.data.chunks);
    assert.equal(reads.mock.calls.filter(({ arguments: [file] }) => String(file).endsWith("guide.md")).length, 0,
      "Searching an unchanged Garden should use its index without reading the whole source page again");
  } finally { reads.mock.restore(); }
  assert.equal(search.ok, true, JSON.stringify(search));
  assert.equal(search.data.chunks[0].relPath, "sources/guide.md");
  const read = await executeGardenTool({ rawToken, tool: "garden_get_page", args: { slug: `course/${search.data.chunks[0].pageSlug}`, query: "attendance" } });
  assert.equal(read.ok, true);
  assert.match(read.data.content, /Attendance is compulsory/);
  assert.doesNotMatch(read.data.content, /ignored metadata/);
  assert.equal(read.data.nextOffset, null);
  assert.equal(read.data.gardenId, 'course');
  assert.equal(read.data.next, undefined);
  const missing = await executeGardenTool({ rawToken, tool: "garden_get_page", args: { slug: "guide-old" } });
  assert.equal(missing.ok, false);
  assert.equal(missing.data.gardenId, 'course');
  assert.equal(missing.data.availableMatches[0].relPath, "sources/guide.md");
  const list = await executeGardenTool({ rawToken, tool: "garden_list_files", args: {} });
  assert.equal(list.ok, true);
  assert.ok(list.data.folders.some((folder) => folder.folder === "empty-destination" && folder.noteCount === 0));
  const denied = await executeGardenTool({ rawToken, tool: "garden_get_page", args: { gardenId: "private", slug: "guide" } });
  assert.equal(denied.ok, false);

  const mathBody = 'a'.repeat(11999) + '𝑉' + ' and current';
  fs.writeFileSync(path.join(garden, 'sources/math.md'), mathBody);
  let mathOffset = 0, reconstructed = '';
  do {
    const chunk = await executeGardenTool({ rawToken, tool: 'garden_get_page', args: { slug:'sources/math.md', offset:mathOffset, limit:12000 } });
    assert.equal(chunk.ok,true);
    assert.doesNotThrow(() => encodeURIComponent(chunk.data.content), 'Read results must be valid UTF-8 for the runtime event stream');
    reconstructed += chunk.data.content;
    mathOffset = chunk.data.nextOffset;
  } while (mathOffset !== null);
  assert.equal(reconstructed,mathBody);
  fs.mkdirSync(path.join(garden, 'Lectures/1. phases'), { recursive:true });
  fs.writeFileSync(path.join(garden, 'Lectures/1. phases/sign.md'), mathBody);
  const start = await executeGardenTool({ rawToken, tool:'garden_get_page',args:{slug:'1.%20phases%2Fsign',limit:12000} });
  assert.equal(start.ok,true,start.error);
  const linked = await executeGardenTool({ rawToken,tool:'garden_get_page',args:{slug:start.data.href,limit:12000} });
  assert.deepEqual(linked.data,start.data);
  // A broken link must not become a local file called garden/course.md.
  fs.mkdirSync(path.join(garden, 'garden'), { recursive:true });
  fs.writeFileSync(path.join(garden, 'garden/course.md'), 'Different page');
  for (const args of [
    {slug:'/garden/course?note='},
    {slug:'/garden/course?note=%ZZ'},
    {slug:'/garden/course?note=guide'}, // only sources/guide.md exists
    {slug:'/garden/course?note=sources%252Fguide'}, // no second decoding
    {slug:start.data.href.replace('/course?', '/private?')},
    {slug:start.data.href.replace('/course?', '/private?'), gardenId:'course'},
    {slug:start.data.href,gardenId:'private'},
    {slug:'/garden/course?note=..%2Fprivate%2Ffile'},
  ]) {
    const deniedLink = await executeGardenTool({rawToken,tool:'garden_get_page',args});
    assert.equal(deniedLink.ok,false);
    assert.equal(deniedLink.data?.content,undefined);
  }
  assert.deepEqual(start.data.next,{gardenId:'course',slug:'Lectures/1. phases/sign.md',offset:11999});
  const end = await executeGardenTool({ rawToken,tool:'garden_get_page',args:start.data.next });
  assert.equal(end.ok,true,end.error);
  assert.equal(start.data.content+end.data.content,mathBody);
  assert.equal(end.data.next,undefined);
  const wrong = await executeGardenTool({ rawToken,tool:'garden_get_page',args:{...start.data.next,gardenId:'private'} });
  assert.equal(wrong.ok,false);

  const rangeToken = issueCapabilityToken({ userId, gardenId:"course", surface:"garden_chat",
    hermesSessionId:"range-test", allowedTools:["garden_get_source_excerpt"] });
  const range = args => executeGardenTool({ rawToken:rangeToken,tool:"garden_get_source_excerpt",args });
  fs.mkdirSync(path.join(garden, "course"), {recursive:true});
  fs.writeFileSync(path.join(garden, "book.md"), "A different book");
  fs.writeFileSync(path.join(garden, "course/book.md"), [
    "---","knowledge_type: source-document","source_pdf: /course/assets/book.pdf","---","## Source material",
    "## Page 1","Out of range","## Page 2","The second page with 𝑉 and units.",
    "## Page 3","Last selected page.","## Page 4","Outside the selection.",
  ].join("\n"));
  for (const view of ["markdown","page_index"]) {
    const args = { slug:"/garden/course?note=course%2Fbook",view,pdfPage:2,throughPage:3 };
    const complete = await range(args);
    assert.equal(complete.ok,true,complete.error);
    let chunk = await range({...args,limit:19});
    assert.ok(chunk.data.next,JSON.stringify(chunk));
    let collected = "";
    for (let i=0; i<10; i++) {
      assert.equal(chunk.ok,true,chunk.error);
      assert.equal(chunk.data.offset,collected.length);
      assert.ok(chunk.data.content.isWellFormed());
      collected += chunk.data.content;
      if (!chunk.data.next) break;
      assert.deepEqual(chunk.data.next,{...args,gardenId:"course",offset:collected.length,limit:19});
      chunk = await range(chunk.data.next);
    }
    assert.equal(collected,complete.data.content);
    assert.match(collected,/second page[\s\S]*Last selected/);
    assert.doesNotMatch(collected,/different book|Out of range|Outside the selection/);
  }

  fs.mkdirSync(path.join(garden, "assets"));
  fs.writeFileSync(path.join(garden, "assets/diagram.png"), "image-bytes");
  fs.appendFileSync(path.join(garden, "sources/guide.md"), "\n![Diagram](/course/assets/diagram.png)\n");
  const figures = await executeGardenTool({ rawToken, tool: "garden_get_source_figure", args: { slug: "course/sources/guide.md" } });
  assert.equal(figures.ok, true, JSON.stringify(figures));
  assert.equal(figures.data.figures[0].markdown, "![Diagram](</course/assets/diagram.png>)");
  const deniedFigure = await executeGardenTool({ rawToken, tool: "garden_get_source_figure", args: { gardenId: "private", slug: "guide" } });
  assert.equal(deniedFigure.ok, false);

  // The real tool boundary returns exact pixels without scheduling a teaching review.
  const sessionId=Number(db.prepare("INSERT INTO hermes_runtime_sessions (user_id,garden_id,surface,agent_name,workspace_key) VALUES (?,?,'garden_chat','fixture','fixture')")
    .run(userId,'course').lastInsertRowid);
  const {beginRuntimeRun,finishRuntimeRun,getRuntimeRun,parseRuntimeRunDispatch}=await import('../src/lib/hermes/run-store.ts');
  const run=beginRuntimeRun({runtimeSessionId:sessionId,instruction:'Explain this source diagram',dispatch:{}});
  const imageToken=issueCapabilityToken({userId,gardenId:'course',breadboardSessionId:String(sessionId),surface:'garden_chat',hermesSessionId:'read-test',allowedTools:['garden_get_source_figure']});
  await sharp({create:{width:80,height:40,channels:3,background:'blue'}}).png().toFile(path.join(garden,'assets/diagram.png'));
  const imageArgs={slug:'course/sources/guide.md',imagePath:'/course/assets/diagram.png',crop:{x:0.5,y:0,width:0.5,height:1}};
  const inspected=await executeGardenTool({rawToken:imageToken,tool:'garden_get_source_figure',args:imageArgs});
  assert.equal(inspected.ok,true,JSON.stringify(inspected));
  const inspectedPixels=Buffer.from(inspected.data.screenshot.dataUrl.split(',')[1],'base64');
  assert.equal((await sharp(inspectedPixels).metadata()).width,40);
  assert.ok((await sharp(inspectedPixels).stats()).channels[2].mean>240);
  assert.equal(parseRuntimeRunDispatch(getRuntimeRun(run.id)).teachingEvidence,undefined);
  const pdf=await PDFDocument.create();
  pdf.addPage([200,100]).drawRectangle({x:0,y:0,width:200,height:100,color:rgb(0,0,1)});
  fs.writeFileSync(path.join(garden,'assets/guide.pdf'),await pdf.save());
  const guidePath=path.join(garden,'sources/guide.md');
  fs.writeFileSync(guidePath,fs.readFileSync(guidePath,'utf8').replace('source_file: "guide.pdf"','source_file: "guide.pdf"\nsource_pdf: "/course/assets/guide.pdf"'));
  const pdfArgs={slug:'course/sources/guide.md',pdfPage:1};
  for(const args of [{pdfPage:1},{...pdfArgs,scope:'all'},{...pdfArgs,gardenId:'private'}]) {
    assert.equal((await executeGardenTool({rawToken:imageToken,tool:'garden_get_source_figure',args})).ok,false);
  }
  const pdfInspection=await executeGardenTool({rawToken:imageToken,tool:'garden_get_source_figure',args:pdfArgs});
  assert.equal(pdfInspection.ok,true,JSON.stringify(pdfInspection));
  const pdfPixels=Buffer.from(pdfInspection.data.screenshot.dataUrl.split(',')[1],'base64');
  assert.ok((await sharp(pdfPixels).stats()).channels[2].mean>240);
  assert.equal(parseRuntimeRunDispatch(getRuntimeRun(run.id)).teachingEvidence,undefined);
  finishRuntimeRun(run.id,'cancelled');

  // Old dispatch metadata cannot re-enable review; saves keep their exact text.
  const saveRun=beginRuntimeRun({runtimeSessionId:sessionId,instruction:'Write a full lesson',
    dispatch:{teachingPreparation:{plan:{applicable:true}},model:'selected-model'}});
  const activeToken=issueCapabilityToken({userId,gardenId:'course',breadboardSessionId:String(sessionId),
    surface:'garden_chat',hermesSessionId:'save-test',allowedTools:['garden_save_note','garden_propose_page_revision']});
  const noModel=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Unexpected model call during a save');});
  const authored='This is the exact lesson text supplied to the save tool.';
  const unreviewedSave=await executeGardenTool({rawToken:activeToken,tool:'garden_save_note',
    args:{title:'Unreviewed lesson',content:authored,folder:'notes'}});
  assert.equal(unreviewedSave.ok,true,JSON.stringify(unreviewedSave));
  const savedFiles=fs.readdirSync(path.join(garden,'notes'));
  assert.ok(savedFiles.some(file=>fs.readFileSync(path.join(garden,'notes',file),'utf8').includes(authored)));
  const directProposal=await executeGardenTool({rawToken:activeToken,tool:'garden_propose_page_revision',
    args:{pageSlug:'sources/guide',rationale:'Clarify',originalText:'Attendance is compulsory for four MAC laboratory exercises.',patchOrReplacement:authored}});
  assert.equal(directProposal.ok,true,JSON.stringify(directProposal));
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM hermes_proposals WHERE id=?').get(directProposal.proposalId).payload).patchOrReplacement,authored);
  assert.equal(noModel.mock.callCount(),0,'No reviewer or repair model runs on save or proposal');
  finishRuntimeRun(saveRun.id,'cancelled');
  const stoppedSave=await executeGardenTool({rawToken:activeToken,tool:'garden_save_note',
    args:{title:'Cancelled save',content:authored,folder:'notes'}});
  assert.equal(stoppedSave.ok,false);
  assert.match(stoppedSave.error,/stopped/);
  noModel.mock.restore();

  const revisionToken = issueCapabilityToken({ userId, gardenId: "course", surface: "garden_chat", hermesSessionId: "revision-test", allowedTools: ["garden_propose_page_revision"] });
  const propose = args => executeGardenTool({ rawToken: revisionToken, tool: "garden_propose_page_revision", args: { pageSlug: 'sources/guide', rationale: 'Clarify attendance.', ...args } });
  const originalText = 'Attendance is compulsory for four MAC laboratory exercises.';
  const patchOrReplacement = 'Attendance is compulsory for all four MAC laboratory exercises.';
  const original = fs.readFileSync(path.join(garden, 'sources/guide.md'), 'utf8');
  const pendingCount = () => db.prepare('SELECT COUNT(*) AS n FROM hermes_proposals').get().n;
  await t.test("YOLO applies a precise Markdown edit in the owner's chat without creating a proposal", async () => {
    const { setRunApprovalBypass } = await import("../src/lib/hermes/run-store.ts");
    const tool = "garden_propose_page_revision";
    const tools = { [tool]: true };
    const pageSlug = "course/sources/guide.md";
    const edit = (rawToken, args = {}, signal) => executeGardenTool({
      rawToken, tool, args: { pageSlug, originalText, patchOrReplacement, ...args }, signal,
    });
    const tokenFor = (id, surface, ownerId = userId) => issueCapabilityToken({
      userId: ownerId, gardenId: "course", breadboardSessionId: String(id),
      surface, hermesSessionId: "revision-test", allowedTools: [tool, "garden_get_page"],
    });
    for (const surface of ["garden_chat", "dashboard_terminal"]) {
      const id = Number(db.prepare("INSERT INTO hermes_runtime_sessions (user_id,garden_id,surface,agent_name,workspace_key) VALUES (?,?,?,'fixture',?)")
        .run(userId, "course", surface, surface).lastInsertRowid);
      const rawToken = tokenFor(id, surface);
      const run = beginRuntimeRun({ runtimeSessionId: id, instruction: "Clarify the attendance requirement on this page.",
        dispatch: { tools, gardenEditApproval: true, teamApproval: surface === "garden_chat" } });
      const before = pendingCount();
      const result = await edit(rawToken);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.data.status, "applied");
      assert.equal(result.data.saved, true);
      assert.equal(result.data.gardenId, "course");
      assert.equal(result.data.slug, "sources/guide");
      assert.equal(result.data.relPath, "sources/guide.md");
      assert.equal(result.proposalId, undefined);
      assert.equal(result.data.content, undefined, "Do not echo the whole page to the agent");
      const updated = markPageEdit(original, original.replace(originalText, patchOrReplacement), "ai");
      assert.equal(fs.readFileSync(guidePath, "utf8"), updated);
      const history = path.join(garden, ".breadboard/markdown-edit-history");
      assert.ok(fs.readdirSync(history, { recursive: true }).some(entry =>
        entry.endsWith(".md") && fs.readFileSync(path.join(history, entry), "utf8") === original),
        "The exact original Markdown is recoverable");
      const readBack = await executeGardenTool({ rawToken, tool: "garden_get_page", args: { slug: pageSlug } });
      assert.ok(readBack.data.content.includes(patchOrReplacement));
      assert.equal((await edit(rawToken)).ok, false, "Retrying a stale target cannot overwrite a change");
      assert.equal((await edit(rawToken, { originalText: patchOrReplacement, patchOrReplacement: "Aborted" }, AbortSignal.abort())).ok, false);
      assert.equal(fs.readFileSync(guidePath, "utf8"), updated);
      const diff = await edit(rawToken, { originalText: undefined, patchOrReplacement: "@@\n-# Assessment\n+# Coursework" });
      assert.equal(diff.data?.status, "applied", JSON.stringify(diff));
      const final = markPageEdit(updated, updated.replace("# Assessment", "# Coursework"), "ai");
      assert.equal(fs.readFileSync(guidePath, "utf8"), final);
      assert.equal(pendingCount(), before, "No review card or orphaned proposal, even on failure");
      assert.equal((await edit(rawToken, { originalText: patchOrReplacement, reviewOnly: "yes" })).ok, false);
      const requestedReview = await edit(rawToken, { originalText: patchOrReplacement, patchOrReplacement: "Preview", reviewOnly: true });
      assert.equal(requestedReview.data?.status, "pending");
      setRunApprovalBypass(run.id, false);
      const manual = await edit(rawToken, { originalText: patchOrReplacement, patchOrReplacement: "Pending", yoloMode: true, teamApproval: true, gardenEditApproval: true });
      assert.equal(manual.data?.status, "pending", "Tool arguments cannot turn on YOLO");
      assert.equal(pendingCount(), before + 2);
      setRunApprovalBypass(run.id, true);
      // Revoke approval during the writer's synchronous read of the leased file.
      const readFileSync = fs.readFileSync;
      const revoke = t.mock.method(fs, "readFileSync", (file, ...args) => {
        const content = readFileSync(file, ...args);
        if (file === guidePath) setRunApprovalBypass(run.id, false);
        return content;
      });
      try {
        const revoked = await edit(rawToken, { originalText: patchOrReplacement, patchOrReplacement: "Revoked" });
        assert.equal(revoked.ok, false);
        assert.match(revoked.error, /approval changed/i);
      } finally { revoke.mock.restore(); }
      assert.equal(fs.readFileSync(guidePath, "utf8"), final);
      setRunApprovalBypass(run.id, true);
      finishRuntimeRun(run.id, "cancelled");
      const stopped = await edit(rawToken, { originalText: patchOrReplacement });
      assert.equal(stopped.ok, false);
      assert.match(stopped.error, /stopped/);
      assert.equal(fs.readFileSync(guidePath, "utf8"), final);
      fs.writeFileSync(guidePath, original);
      const plan = beginRuntimeRun({ runtimeSessionId: id, instruction: "Plan the changes.", dispatch: { tools } });
      setRunApprovalBypass(plan.id, true);
      assert.equal((await edit(rawToken)).data?.status, "pending", "A live switch cannot promote a planning turn");
      assert.equal(fs.readFileSync(guidePath, "utf8"), original);
      const superseded = edit(rawToken);
      finishRuntimeRun(plan.id, "completed");
      const next = beginRuntimeRun({ runtimeSessionId: id, instruction: "New turn", dispatch: { tools, gardenEditApproval: true } });
      assert.match((await superseded).error, /superseded/);
      assert.equal(fs.readFileSync(guidePath, "utf8"), original);
      finishRuntimeRun(next.id, "completed");
      // The guide has more frontmatter than prose. Only its actual body
      // should affect a decision about cutting the text down to an abstract.
      const body = "How to take a measurement and interpret the uncertainty in a reading.\n".repeat(90).trim();
      const source = original + body + "\n";
      fs.writeFileSync(guidePath, source);
      const full = {originalText: body, patchOrReplacement:"Read the scale.", rationale:"Summarize this page."};
      const rewrite = beginRuntimeRun({runtimeSessionId:id, instruction:"Improve the flow of the explanation.", dispatch:{tools, gardenEditApproval:true}});
      try {
        const loss = await edit(rawToken, full);
        assert.equal(loss.ok, false, JSON.stringify(loss));
        assert.match(loss.error, /Nothing was saved.*targeted edits/i);
        assert.equal(fs.readFileSync(guidePath,"utf8"),source);
        assert.equal((await edit(rawToken, {...full,reviewOnly:true})).data?.status,"pending");
        assert.equal(fs.readFileSync(guidePath,"utf8"),source);
        finishRuntimeRun(rewrite.id,"completed");
        const trim = beginRuntimeRun({runtimeSessionId:id,instruction:"Shorten this page to one sentence.",dispatch:{tools,gardenEditApproval:true}});
        const result = await edit(rawToken,full);
        assert.equal(result.data?.status,"applied",JSON.stringify(result));
        assert.equal(fs.readFileSync(guidePath,"utf8"),markPageEdit(source,source.replace(body,full.patchOrReplacement),"ai"));
        finishRuntimeRun(trim.id,"completed");
      } finally {
        fs.writeFileSync(guidePath,original);
      }
    }

    const visitor = Number(db.prepare("INSERT INTO users (username,email,password_hash) VALUES (?,?,?)")
      .run("visitor", "visitor@example.test", "unused").lastInsertRowid);
    for (const [surface, ownerId] of [["garden_chat", visitor], ["quartz_ai", userId]]) {
      const id = Number(db.prepare("INSERT INTO hermes_runtime_sessions (user_id,garden_id,surface,agent_name,workspace_key) VALUES (?,?,?,'fixture',?)")
        .run(ownerId, "course", surface, "restricted-" + surface).lastInsertRowid);
      const run = beginRuntimeRun({ runtimeSessionId: id, instruction: "Edit this page.", dispatch: { tools, gardenEditApproval: true } });
      const result = await edit(tokenFor(id, surface, ownerId));
      assert.equal(result.data?.status, "pending", JSON.stringify(result));
      assert.equal(fs.readFileSync(guidePath, "utf8"), original);
      finishRuntimeRun(run.id, "completed");
    }
  });
  const count = pendingCount();
  for (const args of [
    { patchOrReplacement: 'Replace the opening paragraph with:\n\n' + patchOrReplacement },
    { originalText: 'A passage that is no longer here', patchOrReplacement },
    { originalText: '', patchOrReplacement },
    { patchOrReplacement: '@@\n-compulsory for four MAC laboratory exercises.\n+compulsory for all four MAC laboratory exercises.' },
    { originalText, patchOrReplacement: 'x'.repeat(100001) },
  ]) {
    const invalid = await propose(args);
    assert.equal(invalid.ok, false, JSON.stringify(invalid));
    assert.equal(pendingCount(), count, 'Invalid edits never create an applicable proposal');
    assert.equal(fs.readFileSync(path.join(garden, 'sources/guide.md'), 'utf8'), original);
  }
  const valid = await propose({ originalText, patchOrReplacement, pageSlug: 'course/sources/guide.md' });
  assert.equal(valid.ok, true, JSON.stringify(valid));
  const stored = db.prepare('SELECT payload, page_slug FROM hermes_proposals WHERE id=?').get(valid.proposalId);
  assert.equal(stored.page_slug, 'sources/guide');
  const payload = JSON.parse(stored.payload);
  assert.equal(payload.originalText, originalText);
  assert.equal(payload.patchOrReplacement, patchOrReplacement);
  assert.equal(applyGardenRevision(original, payload.patchOrReplacement, payload.originalText), original.replace(originalText, patchOrReplacement));
  assert.equal(fs.readFileSync(path.join(garden, 'sources/guide.md'), 'utf8'), original, 'Proposing never writes');

  // Numbered diffs count frontmatter lines, so proposal validation must use
  // canonical Markdown rather than the trimmed reader excerpt.
  const line = original.split('\n').indexOf(originalText) + 1;
  const diff = await propose({ patchOrReplacement: `@@ -${line} +${line} @@\n-${originalText}\n+${patchOrReplacement}` });
  assert.equal(diff.ok, true, JSON.stringify(diff));

  fs.appendFileSync(path.join(garden, 'sources/guide.md'), originalText);
  const ambiguous = await propose({ originalText, patchOrReplacement });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /exactly once/);

  const saveToken = issueCapabilityToken({ userId, gardenId: "course", surface: "garden_chat", hermesSessionId: "depth-test", allowedTools: ["garden_save_note"] });
  const before = fs.readdirSync(garden, { recursive: true });
  const short = await executeGardenTool({ rawToken: saveToken, tool: "garden_save_note", args: {
    title: "Incomplete lesson", content: "A short explanation.", folder: "notes", minimumProseWords: 1400,
  } });
  assert.equal(short.ok, false);
  assert.match(short.error, /3 explanatory prose words/);
  assert.deepEqual(fs.readdirSync(garden, { recursive: true }), before, "A rejected lesson must not create a note or folder");
  const saved = await executeGardenTool({ rawToken: saveToken, tool: "garden_save_note", args: {
    title: "Validated lesson", content: "A complete explanation.", folder: "notes", minimumProseWords: 3,
  } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.data.proseWords, 3);
  assert.equal(saved.data.minimumProseWords, 3);
  assert.match(fs.readFileSync(path.join(garden, saved.data.relPath), "utf8"), /A complete explanation\./);

  // An approval in chat reaches the same real writer as the review button.
  fs.writeFileSync(path.join(garden, 'sources/guide.md'), original);
  const conversationId = Number(db.prepare("INSERT INTO conversations(public_id,user_id,title,surface,default_garden_id) VALUES ('conv-proposal-approval',?,'Review','garden_chat',?)").run(userId, clusterId).lastInsertRowid);
  const messageId = Number(db.prepare("INSERT INTO conversation_messages(conversation_id,client_message_id,role,surface,content,status,order_index) VALUES (?,'proposed','assistant','garden_chat','Review this revision','complete',0)").run(conversationId).lastInsertRowid);
  db.prepare("UPDATE hermes_proposals SET assistant_message_id=? WHERE id=?").run(messageId, valid.proposalId);
  const approvalToken = issueCapabilityToken({ userId, conversationId, gardenId: "course", surface: "garden_chat", hermesSessionId: "approve-test", allowedTools: ["garden_get_recent_events", "garden_decide_proposals"] });
  const events = await executeGardenTool({ rawToken: approvalToken, tool: "garden_get_recent_events", args: {} });
  assert.deepEqual(events.data.events.map(event => event.id), [valid.proposalId], "only proposals from this chat can be decided");
  const approval = await executeGardenTool({ rawToken: approvalToken, tool: "garden_decide_proposals", args: { proposalIds: [valid.proposalId], decision: "apply" } });
  assert.equal(approval.ok, true, JSON.stringify(approval));
  assert.equal(approval.data.complete, true, JSON.stringify(approval));
  assert.equal(fs.readFileSync(path.join(garden, 'sources/guide.md'), 'utf8'),
    markPageEdit(original, original.replace(originalText, patchOrReplacement), "ai"));
  assert.equal(db.prepare("SELECT status FROM hermes_proposals WHERE id=?").get(valid.proposalId).status, "applied");

  const { GARDEN_TOOLS } = await import("../src/lib/hermes/tool-scopes.ts");
  const owner = issueCapabilityToken({ userId, conversationId, gardenId: "course", surface: "garden_chat", hermesSessionId: "owner-test", allowedTools: GARDEN_TOOLS });
  async function call(tool, args = {}) {
    const result = await executeGardenTool({ rawToken: owner, tool, args });
    assert.equal(result.ok, true, `${tool}: ${result.error}`);
    return result.data;
  }

  await t.test("the Learning Spine lists current and legacy lessons in reading order and its paths work in other tools", async () => {
    for (const [file, type, extra] of [
      ["learning/10-practice", "learning-page", ""], ["learning/2-theory", "textbook-page", ""],
      ["learning/hidden", "learning-page", "internal: true"], ["learning/unfinished", "learning-page", "draft: true"],
      ["Concepts/source-derived", "learning-page", ""],
    ]) {
      fs.mkdirSync(path.join(garden, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(garden, `${file}.md`), `---\nknowledge_type: "${type}"\n${extra}\n---\nSee [[guide]].\n`);
    }
    const { spine } = await call("garden_get_learning_spine");
    assert.deepEqual(spine.map(page => page.relPath), ["learning/2-theory.md", "learning/10-practice.md"]);
    const slug = `course/${spine[0].relPath}`;
    const inventory = await call("garden_get_content_inventory");
    assert.ok(inventory.documents.some(doc => doc.source === "Study guide"));
    const context = await call("garden_get_page_context", { slug });
    assert.ok(context.neighbors.some(n => n.related === "guide"));
    const graph = await call("garden_get_graph_neighbors", { slug });
    assert.deepEqual(graph.neighbors, context.neighbors);
    for (const pageSlug of [slug, "learning/2-theory", "2-theory"]) {
      const validation = await call("garden_run_proposal_validation", { pageSlug });
      assert.equal(validation.pageExists, true, pageSlug);
      assert.equal(validation.relPath, spine[0].relPath);
    }
    const missing = await call("garden_run_proposal_validation", { pageSlug: "missing" });
    assert.equal(missing.pageExists, false);
  });

  await t.test("create, move, rename and delete work on a saved note in the fixture Garden", async () => {
    const { folder } = await call("garden_create_folder", { folder: "practice" });
    const moved = await call("garden_move_page", { slug: saved.data.relPath, toFolder: folder });
    assert.equal(moved.previousRelPath, saved.data.relPath);
    assert.equal(moved.folder, folder);
    const { newFolder } = await call("garden_rename_folder", { folder, name: "practice-renamed" });
    const note = await call("garden_get_page", { slug: `${newFolder}/${moved.slug}` });
    assert.match(note.content, /A complete explanation/);
    const removed = await call("garden_delete_folder", { folder: newFolder });
    assert.ok(removed.deletedSlugs.includes(moved.slug));
    assert.ok(!fs.existsSync(path.join(garden, newFolder)));
  });

  await t.test("artifacts save to the file library and replacement creates a new version", async () => {
    const { createArtifact } = await import("../src/lib/hermes/artifact-store.ts");
    const { gardenFiles } = await import("../src/lib/garden-files/repository.ts");
    const save = async (content, fileId) => {
      const artifact = createArtifact({ userId, conversationId, clusterId, surface: "garden_chat", runtimeSessionId: sessionId,
        hermesSessionId: "owner-test", runId: run.id, assistantMessageId: messageId,
        kind: "text", rendererId: "text", title: "Solution", filename: "solution.txt", content });
      return call("garden_save_file", { artifactId: artifact.id, fileId });
    };
    const file = await save("First version");
    assert.equal(file.replaced, false);
    const updated = await save("Second version", file.fileId);
    assert.equal(updated.replaced, true);
    assert.equal(updated.version, 2);
    const scope = { userId, ownerId: userId, clusterId, gardenId: "course" };
    for (const [version, text] of [[1, "First version"], [2, "Second version"]]) {
      assert.equal(fs.readFileSync(gardenFiles().content(scope, file.fileId, version).path, "utf8"), text);
    }
  });

  await t.test("discovery returns a provider result and proposals stay pending until reviewed", async t => {
    t.mock.method(globalThis, "fetch", async () => new Response('<a class="result__a" href="https://example.test/guide">Assessment guide</a>'));
    const { results } = await call("garden_discover_sources", { query: "assessment", kinds: ["link"] });
    assert.equal(results[0].importUrl, "https://example.test/guide");
    for (const [tool, kind, args] of [
      ["garden_create_note_proposal", "note", { title: "Review", content: "Proposed content." }],
      ["garden_propose_visualization", "visualization", { pageSlug: "sources/guide", description: "Diagram", spec: { type: "chart" } }],
    ]) {
      const { proposalId } = await call(tool, args);
      assert.deepEqual(db.prepare("SELECT kind, status FROM hermes_proposals WHERE id=?").get(proposalId), { kind, status: "pending" });
    }
  });
});
